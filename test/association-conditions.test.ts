import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool } from "pg";
import { Domain, type Adapter } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  defineRepo,
  effectiveErrorCode,
  httpStatusForError,
  type Cone,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
type Doc = Record<string, any>;
type Rows = Record<string, unknown>[];

const TABLES = `
CREATE TABLE makers (id INTEGER PRIMARY KEY, name TEXT, active INTEGER);
CREATE TABLE orders (id INTEGER PRIMARY KEY, number TEXT, min_qty INTEGER, region TEXT, maker_id INTEGER);
CREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER, kind TEXT, qty INTEGER, region TEXT, sku TEXT, maker_id INTEGER);
CREATE TABLE parts (id INTEGER PRIMARY KEY, item_id INTEGER, state TEXT, name TEXT);
CREATE TABLE picks (order_ref INTEGER, item_ref INTEGER);
INSERT INTO makers VALUES (1, 'Ada', 1), (2, 'Bob', 0);
INSERT INTO orders VALUES (1, 'n1', 2, 'eu', 1), (2, 'n2', 1, 'us', 2);
INSERT INTO items VALUES (1, 1, 'goods', 1, 'eu', 'a', 1), (2, 1, 'goods', 2, 'us', 'b', 2), (3, 1, 'fee', 3, 'eu', 'fee', 1), (4, 1, NULL, 0, NULL, 'none', 1), (5, 2, 'goods', 1, 'us', 'c', 2);
INSERT INTO parts VALUES (1, 1, 'live', 'x'), (2, 1, 'old', 'y'), (3, 3, 'live', 'z');
INSERT INTO picks VALUES (1, 1), (1, 3), (2, 2), (2, 5);`;

function contract(table: string, types: Record<string, string>): Doc {
  return {
    schema_version: 1,
    name: table,
    source: {
      source_table: table,
      primary_key: "id",
      fields: Object.keys(types),
      columns: Object.fromEntries(
        Object.entries(types).map(([name, type]) => [name, { type }]),
      ),
      associations: {},
    },
    schemas: {},
    joins: {},
    writes: {
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      fields: Object.fromEntries(
        Object.keys(types).map((name) => [
          name,
          { insertable: true, ...(name === "id" ? {} : { updatable: true }) },
        ]),
      ),
      relationships: {},
    },
  };
}

function relate(
  parent: Doc,
  name: string,
  child: Doc,
  keys: { owner: string; related: string; cardinality: "one" | "many" },
  extra: Doc = {},
): void {
  parent.source.associations[name] = {
    queryable: child.name,
    owner_key: keys.owner,
    related_key: keys.related,
    cardinality: keys.cardinality,
    ...extra,
  };
  parent.schemas[child.name] = structuredClone(child.source);
  parent.schemas[child.name].associations = {};
  parent.joins[name] = { type: "left" };
  if (keys.cardinality === "one") return;
  parent.writes.relationships[name] = {
    writable: true,
    ownership: "owned",
    cardinality: "many",
    allowed_ops: ["insert", "update", "delete"],
    parent_key: "id",
    child_key: keys.related === "id" ? "order_id" : keys.related,
    domain: child,
  };
}

/** Orders whose association with their items has the properties given. */
function ordersContract(items: Doc, change?: (item: Doc) => void): Doc {
  const makers = contract("makers", {
    id: "integer",
    name: "string",
    active: "integer",
  });
  const maker = [
    { owner: "maker_id", related: "id", cardinality: "one" },
    { where: { active: 1 } },
  ] as const;
  const item = contract("items", {
    id: "integer",
    order_id: "integer",
    kind: "string",
    qty: "integer",
    region: "string",
    sku: "string",
    maker_id: "integer",
  });
  const many = { owner: "id", cardinality: "many" } as const;
  const orders = contract("orders", {
    id: "integer",
    number: "string",
    min_qty: "integer",
    region: "string",
    maker_id: "integer",
  });
  relate(
    orders,
    "items",
    item,
    { ...many, related: items.through ? "id" : "order_id" },
    items,
  );
  if (items.through) {
    // The join table has no tenant column, as the tables that it relates.
    const links = contract(items.through.table, {
      order_ref: "integer",
      item_ref: "integer",
    }).source;
    links.primary_key = "item_ref";
    orders.schemas[items.through.table] = links;
  }
  relate(orders, "maker", makers, ...maker);
  relate(item, "maker", makers, ...maker);
  if (!change) {
    relate(
      item,
      "parts",
      contract("parts", {
        id: "integer",
        item_id: "integer",
        state: "string",
        name: "string",
      }),
      { ...many, related: "item_id" },
      { where: { state: "live" } },
    );
  }
  change?.(item);
  return orders;
}

const GOODS = { where: { kind: "goods" } };
const ENOUGH = {
  conditions: [{ left: "min_qty", op: "lte", right: "qty" }],
};
const repoOf = (domain: Doc) => defineRepo(Domain.parse(domain));
const skus = (row: Record<string, unknown>): string =>
  (row.items as Rows).map((item) => String(item.sku)).join(" ");

interface Backend {
  readonly adapter: Adapter;
  readonly merges: boolean;
  all(sql: string): Promise<Record<string, unknown>[]>;
}

function onEachBackend(
  name: string,
  run: (backend: Backend) => Promise<void>,
): void {
  void test(`${name} (SQLite)`, async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(TABLES);
    await run({
      adapter: new SQLiteAdapter(db),
      merges: false,
      all: async (sql) => db.prepare(sql).all(),
    });
  });
  void test(`${name} (PostgreSQL)`, { skip: !PG_URL }, async () => {
    const schema = `related_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new Pool({
      connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
      max: 2,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(TABLES);
      const version = await pool.query("SHOW server_version_num");
      await run({
        adapter: new PostgreSQLAdapter(pool),
        merges: Number(version.rows[0].server_version_num) >= 170000,
        all: async (sql) => (await pool.query(sql)).rows as Rows,
      });
    } finally {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  });
}

onEachBackend(
  "a child collection holds the rows that its association joins",
  async ({ adapter }) => {
    const session = createSession(adapter, { unscoped: true });
    const without =
      (field: string) =>
      (item: Doc): void => {
        delete item.source.columns[field];
        item.source.fields = item.source.fields.filter(
          (name: string) => name !== field,
        );
        delete item.writes.fields[field];
      };
    for (const [name, items, want, change] of [
      ["no condition", {}, "a b fee none | c"],
      ["fixed value", GOODS, "a b | c"],
      ["fixed null", { where: { kind: null } }, "none | "],
      ["two values", { where: { kind: "goods", region: "eu" } }, "a | "],
      ["unlike field", { where: { kind: ["ne", ["field", "sku"]] } }, "a b | c"],
      ["compared fields", ENOUGH, "b fee | c"],
      ["both", { ...GOODS, ...ENOUGH }, "b | c"],
      [
        "scope keys",
        { source_scope_key: "region", target_scope_key: "region" },
        "a fee | c",
      ],
      [
        "join table",
        {
          through: {
            table: "picks",
            owner_key: "order_ref",
            related_key: "item_ref",
          },
        },
        "a fee | c",
      ],
      ["field the child does not declare", GOODS, "a b | c", without("kind")],
    ] as [string, Doc, string, ((item: Doc) => void)?][]) {
      const document = ordersContract(items);
      const item = document.writes.relationships.items.domain;
      if (change) change(item);
      for (const declared of [true, false]) {
        if (!declared) delete document.joins.items;
        const query = repoOf(document)
          .query(session)
          .select("number", "items.sku")
          .orderBy("id");
        const label = `${name}, join declared ${declared}`;
        assert.equal((await query.rows()).map(skus).join(" | "), want, label);
        const cones = await query.cones();
        assert.equal(
          cones.map((cone) => skus(cone.data())).join(" | "),
          want,
          `${label}, cones`,
        );
      }
    }
  },
);

onEachBackend(
  "conditions hold below a child and for to-one relations",
  async ({ adapter }) => {
    const query = repoOf(ordersContract(GOODS))
      .query(createSession(adapter, { unscoped: true }))
      .select("maker.name", "items.sku", "items.maker.name", "items.parts.name");
    for (const row of [await query.findRow(1), (await query.findCone(1)).data()]) {
      assert.deepEqual(row.maker, { name: "Ada" });
      assert.deepEqual(
        (row.items as Rows).map(({ sku, maker, parts }) => [
          sku,
          maker,
          (parts as Rows).map((part) => part.name),
        ]),
        [
          ["a", { name: "Ada" }, ["x"]],
          ["b", null, []],
        ],
      );
    }
    assert.equal((await query.findRow(2)).maker, null);
    assert.equal((await query.findCone(2)).data().maker, null);
  },
);

for (const [kind, association, inside, outside] of [
  ["fixed values", GOODS, { kind: "goods" }, { kind: "fee" }],
  ["compared fields", ENOUGH, { qty: 2 }, { qty: 1 }],
] as [string, Doc, Doc, Doc][]) {
  const orders = repoOf(ordersContract(association, () => {}));
  const reload = ["number", "items.sku", "items.kind", "items.qty"];

  onEachBackend(
    `writes of children stay within the association: ${kind}`,
    async ({ adapter, merges, all }) => {
      const session = createSession(adapter, { unscoped: true });
      const load = (): Promise<Cone> =>
        orders.query(session).select(...reload).findCone(1);
      const stored = async (): Promise<string> =>
        JSON.stringify([
          await all("SELECT * FROM items ORDER BY id"),
          await all("SELECT * FROM orders ORDER BY id"),
        ]);
      const refused = async (
        write: () => Promise<unknown>,
        code: string,
        status: number,
        label: string,
      ): Promise<void> => {
        const before = await stored();
        await assert.rejects(
          write,
          (error) => {
            assert.equal(effectiveErrorCode(error), code, `${label}: ${String(error)}`);
            assert.equal(httpStatusForError(error), status, label);
            return true;
          },
          label,
        );
        assert.equal(await stored(), before, label);
      };

      const violation = ["query_rule_violation", 422] as const;
      for (const number of [undefined, "changed"]) {
        const root = number ? { number } : {};
        const cone = await load();
        await refused(
          () => cone.update({ ...root, items: { update: [{ id: 2, ...outside }] } }),
          ...violation,
          "update out",
        );
        await refused(
          () =>
            cone.update({
              ...root,
              items: { create: [{ id: 60, sku: "new", ...outside }] },
            }),
          ...violation,
          "insert outside",
        );
        await refused(
          () =>
            cone.update({
              ...root,
              items: {
                create: [
                  { id: 60, sku: "new", ...inside },
                  { id: 61, sku: "out", ...outside },
                ],
              },
            }),
          ...violation,
          "one insert outside",
        );
      }
      await refused(
        () =>
          orders.createCone(
            session,
            {
              id: 9,
              number: "n9",
              min_qty: 2,
              items: [
                { id: 70, sku: "in", ...inside },
                { id: 71, sku: "out", ...outside },
              ],
            },
            reload,
          ),
        ...violation,
        "createCone",
      );

      const created = await orders.createCone(
        session,
        {
          id: 9,
          number: "n9",
          min_qty: 2,
          items: [{ id: 70, sku: "in", ...inside }],
        },
        reload,
      );
      assert.equal(skus(created.data()), "in");

      let cone = await load();
      const changes = {
        items: {
          update: [{ id: 2, sku: "b2" }],
          create: [{ id: 60, sku: "new", ...inside }],
        },
      };
      cone = await cone.update(changes);
      assert.match(skus(cone.data()), /b2.* new$/);

      // Rows matched by a fixed value still go in one MERGE.
      const several = {
        items: { update: [{ id: 2, sku: "b3" }, { id: 60, sku: "newer" }] },
      };
      const plan = cone.prepareUpdate(several);
      assert.equal(
        (await plan.preview()).statements
          .map((statement) => statement.kind)
          .join(),
        merges && association === GOODS
          ? "anchor,merge"
          : "anchor,update,update",
      );
      cone = await plan.execute();
      assert.match(skus(cone.data()), /b3.* newer$/);

      // The rows leave the association after the cone was loaded.
      await all("UPDATE items SET kind = 'fee', qty = 0 WHERE id = 2");
      for (const [label, items] of [
        ["update of a row that left", { update: [{ id: 2, sku: "late" }] }],
        ["delete of a row that left", { delete: [{ id: 2 }] }],
        [
          "several changes, one of a row that left",
          { update: [{ id: 2, sku: "late" }, { id: 60, sku: "good" }] },
        ],
      ] as [string, Doc][]) {
        await refused(
          () => cone.update({ items }),
          "cardinality_mismatch",
          409,
          label,
        );
      }
      cone = await (await load()).update({ items: { delete: [{ id: 60 }] } });
      assert.doesNotMatch(skus(cone.data()), /new|b3/);
    },
  );
}

/** An adapter that sends nothing, to prove that a refusal comes before the first statement. */
function closed(): Adapter {
  const db = new DatabaseSync(":memory:");
  const adapter = new SQLiteAdapter(db);
  db.close();
  return adapter;
}

void test("a new child without a fixed value is refused before the first statement", async () => {
  const session = createSession(closed(), { unscoped: true });
  await assert.rejects(
    repoOf(ordersContract(GOODS)).createCone(session, {
      id: 9,
      items: [{ id: 70, sku: "new" }],
    }),
    (error) => {
      assert.equal(effectiveErrorCode(error), "repo_missing_required_field");
      assert.equal(httpStatusForError(error), 422);
      assert.match(String(error), /items needs kind/);
      return true;
    },
  );
});

void test("children whose conditions need a parent that the session may not read are refused before the first statement", async () => {
  const session = createSession(closed(), { tenant: 7 });
  const document = ordersContract(ENOUGH);
  document.writes.scope = { shared: true };
  document.writes.relationships.items.domain.writes.scope = { shared: true };
  await assert.rejects(
    repoOf(document).createCone(
      session,
      { id: 9, number: "n9", items: [{ id: 70, qty: 5 }] },
      ["number"],
    ),
    (error) => effectiveErrorCode(error) === "missing_tenant_scope",
  );
});

const PICKS = {
  through: { table: "picks", owner_key: "order_ref", related_key: "item_ref" },
};
const UNDECLARED = (item: Doc): void => {
  delete item.source.columns.kind;
  item.source.fields = item.source.fields.filter((name: string) => name !== "kind");
  delete item.writes.fields.kind;
};

/** Two sessions of PostgreSQL in a schema of their own, and what the first one sends. */
async function twoSessions(
  work: (own: Client, other: Client, before: { sent?: ((sql: string) => Promise<unknown>) | undefined }) => Promise<void>,
): Promise<void> {
  const schema = `race_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    own = new Client({ connectionString: PG_URL }),
    other = new Client({ connectionString: PG_URL }),
    before: { sent?: (sql: string) => Promise<unknown> } = {};
  await own.connect();
  await other.connect();
  try {
    await other.query(`CREATE SCHEMA ${schema}`);
    for (const client of [own, other])
      await client.query(`SET search_path TO ${schema}`);
    const query = own.query.bind(own) as (...args: unknown[]) => unknown;
    Reflect.set(own, "query", async (...args: unknown[]) => {
      const [first] = args as [string | { text: string }];
      await before.sent?.(typeof first === "string" ? first : first.text);
      return query(...args);
    });
    await work(own, other, before);
  } finally {
    await own.end();
    await other.query(`DROP SCHEMA ${schema} CASCADE`);
    await other.end();
  }
}

const RESET = `DROP TABLE IF EXISTS makers, orders, items, parts, picks; ${TABLES}`;
const RACES = [
  ["join table", PICKS, undefined, "DELETE FROM picks WHERE item_ref = 1", 3],
  ["undeclared field", GOODS, UNDECLARED, "UPDATE items SET kind = 'fee' WHERE id = 1", 2],
] as const;
const CHANGES = (other: number): Record<string, Doc> => ({
  update: { update: [{ id: 1, sku: "new" }] },
  delete: { delete: [{ id: 1 }] },
  several: { update: [{ id: other, sku: "new" }, { id: 1, sku: "new" }] },
});

void test(
  "a child that another session takes out of its association is not written (PostgreSQL)",
  { skip: !PG_URL },
  () =>
    twoSessions(async (own, other, before) => {
      for (const [name, association, change, leave, second] of RACES) {
        const orders = repoOf(ordersContract(association, change ?? (() => {}))),
          session = createSession(new PostgreSQLAdapter(own), { unscoped: true });
        const items = async (): Promise<unknown[]> =>
          (await other.query("SELECT * FROM items ORDER BY id")).rows;
        for (const [kind, changes] of Object.entries(CHANGES(second)))
          for (const wait of [true, false])
            for (const leaves of wait ? [true, false] : [true]) {
              const label = `${name}, ${kind}, waits ${wait}, leaves ${leaves}`;
              await other.query(RESET);
              const cone = await orders
                .query(session)
                .select("number", "items.sku")
                .findCone(1);
              let stored: unknown[] = [];
              const go = async (): Promise<void> => {
                if (leaves) await other.query(leave);
              };
              let update: Promise<unknown>;
              if (wait) {
                // The write waits for the row that the other session holds.
                await other.query("BEGIN; UPDATE items SET region = 'x' WHERE id = 1");
                update = cone.update({ items: changes });
                update.catch(() => {});
                for (let tries = 0; ; tries += 1) {
                  assert.ok(tries < 500, "the write does not wait");
                  const { rows } = await other.query(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))) AS waits",
                  );
                  if (rows[0].waits) break;
                  await delay(10);
                }
                await go();
                stored = await items();
                await other.query("COMMIT");
              } else {
                // The join row leaves just before the row is locked and written.
                let left = false;
                before.sent = async (sql) => {
                  if (left || !/^SELECT 1 FROM "?items"? WHERE .*FOR UPDATE$/.test(sql)) return;
                  left = true;
                  await go();
                  stored = await items();
                };
                update = cone.update({ items: changes });
              }
              if (leaves) {
                await assert.rejects(
                  update,
                  (error) =>
                    effectiveErrorCode(error) === "cardinality_mismatch" &&
                    httpStatusForError(error) === 409,
                  label,
                );
                assert.ok(stored.length > 0, label);
                assert.deepEqual(await items(), stored, label);
              } else {
                await update;
                const row = (await items()).find((item) => (item as Doc).id === 1) as Doc;
                assert.equal(row?.sku, kind === "delete" ? undefined : "new", label);
              }
              before.sent = undefined;
            }
      }
    }),
);

onEachBackend(
  "one update writes a child and the join row that relates it",
  async ({ adapter, all }) => {
    const document = ordersContract(PICKS, () => {});
    // The join table is a collection of the order too, before or after the items.
    for (const picks of ["apicks", "zpicks"]) {
      const doc = structuredClone(document);
      const pick = contract("picks", { item_ref: "integer", order_ref: "integer" });
      pick.source.primary_key = "item_ref";
      relate(doc, picks, pick, { owner: "id", related: "order_ref", cardinality: "many" });
      const cone = await repoOf(doc)
        .query(createSession(adapter, { unscoped: true }))
        .select("number", "items.sku", `${picks}.item_ref`)
        .findCone(1);
      const id = picks === "apicks" ? 1 : 3;
      const after = await cone.update({
        items: { delete: [{ id }] },
        [picks]: { delete: [{ item_ref: id }] },
      });
      assert.ok(!(after.data().items as Rows).some((item) => item.id === id));
      assert.deepEqual(await all(`SELECT id FROM items WHERE id = ${id}`), []);
    }
  },
);

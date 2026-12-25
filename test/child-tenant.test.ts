import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { Domain, Expr, type Adapter } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  defineRepo,
  effectiveErrorCode,
  httpStatusForError,
  type Repo,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
type Doc = Record<string, any>;
type Rows = Record<string, unknown>[];

const TABLES = `
CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER, number TEXT);
CREATE TABLE items (id INTEGER PRIMARY KEY, tenant_id INTEGER, order_id INTEGER, order_number TEXT, sku TEXT);
CREATE TABLE parts (id INTEGER PRIMARY KEY, tenant_id INTEGER, item_id INTEGER, name TEXT);
INSERT INTO orders VALUES (1, 7, 'n1'), (2, 8, 'n1'), (3, NULL, 'n3');
INSERT INTO items VALUES (1, 7, 1, 'n1', 'own'), (2, 8, 1, 'n1', 'far'), (3, NULL, 1, 'n1', 'none'), (4, 8, 2, 'n1', 'other'), (5, NULL, 3, 'n3', 'null');
INSERT INTO parts VALUES (1, 7, 1, 'x'), (2, 8, 1, 'y');`;

function contract(table: string, types: Record<string, string>): Doc {
  return {
    schema_version: 1,
    name: table,
    source: {
      source_table: table,
      primary_key: "id",
      tenant_field: "tenant_id",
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
  owner: string,
  related: string,
  extra: Doc = {},
): void {
  parent.source.associations[name] = {
    queryable: child.name,
    owner_key: owner,
    related_key: related,
    cardinality: "many",
    ...extra,
  };
  parent.schemas[child.name] = structuredClone(child.source);
  parent.schemas[child.name].associations = {};
  parent.joins[name] = { type: "left" };
  parent.writes.relationships[name] = {
    writable: true,
    ownership: "owned",
    cardinality: "many",
    allowed_ops: ["insert", "update", "delete"],
    parent_key: owner,
    child_key: related,
    domain: child,
  };
}

/** Orders, their items, and the items' parts, all with a tenant column. */
function ordersContract(
  owner = "id",
  related = "order_id",
  extra: Doc = {},
): Doc {
  const orders = contract("orders", {
    id: "integer",
    tenant_id: "integer",
    number: "string",
  });
  const items = contract("items", {
    id: "integer",
    tenant_id: "integer",
    order_id: "integer",
    order_number: "string",
    sku: "string",
  });
  const parts = contract("parts", {
    id: "integer",
    tenant_id: "integer",
    item_id: "integer",
    name: "string",
  });
  relate(items, "parts", parts, "id", "item_id");
  // A new child is written without relationships of its own.
  items.writes.relationships.parts.writable = false;
  relate(orders, "items", items, owner, related, extra);
  return orders;
}

const repoOf = (document: Doc): Repo => defineRepo(Domain.parse(document));
const orders = repoOf(ordersContract());
const skus = (row: Record<string, unknown>): string =>
  (row.items as Rows).map((item) => String(item.sku)).join(" ");

interface Backend {
  readonly adapter: Adapter;
  all(sql: string): Promise<Rows>;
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
      all: async (sql) => db.prepare(sql).all() as Rows,
    });
  });
  void test(`${name} (PostgreSQL)`, { skip: !PG_URL }, async () => {
    const schema = `tenants_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new Pool({
      connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
      max: 2,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(TABLES);
      await run({
        adapter: new PostgreSQLAdapter(pool),
        all: async (sql) => (await pool.query(sql)).rows as Rows,
      });
    } finally {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  });
}

/** Expects a refusal that leaves every row as it was. */
async function refused(
  { all }: Backend,
  write: () => Promise<unknown>,
  code: string,
  status: number,
  label: string,
): Promise<void> {
  const stored = async (): Promise<string> =>
    JSON.stringify([
      await all("SELECT * FROM orders ORDER BY id"),
      await all("SELECT * FROM items ORDER BY id"),
    ]);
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
}

for (const unique of [false, true]) {
  onEachBackend(
    unique ? "a unique number allows tenant writes" : "a shared number refuses child writes",
    async (backend) => {
      const { adapter, all } = backend;
      const document = ordersContract("number", "order_number");
      if (unique) {
        await all("UPDATE orders SET number = 'n2' WHERE id = 2");
        await all("UPDATE items SET order_number = 'n2' WHERE id = 4");
        await all("CREATE UNIQUE INDEX order_numbers ON orders(number)");
        document.writes.operations.upsert = {
          enabled: true,
          conflict_targets: [["number"]],
        };
      }
      const mine = createSession(adapter, { tenant: 7 });
      const repo = repoOf(document);
      const cone = await repo
        .query(mine)
        .select("number", "items.sku")
        .findCone(1);
      assert.equal(skus(cone.data()), "own");
      const edit = (id: number) => () =>
        cone.update({ items: { update: [{ id, sku: "edited" }] } });
      if (!unique) {
        const denied = (write: () => Promise<unknown>) =>
          refused(backend, write, "repo_relationship_not_writable", 403, "shared number");
        await denied(edit(1));
        await denied(edit(2));
        await denied(() => cone.update({ items: { delete: [{ id: 1 }] } }));
        await denied(() => repo.createCone(mine, {
          id: 20, number: "n1", items: [{ id: 20, sku: "new" }],
        }));
        assert.deepEqual(cone.updatableRelationships, []);

        // The pair is unique, but the relationship binds only the number.
        document.writes.operations.upsert = {
          enabled: true,
          conflict_targets: [["tenant_id", "number"]],
        };
        const composite = await repoOf(document)
          .query(mine)
          .select("number", "items.sku")
          .findCone(1);
        await denied(() => composite.update({ items: { create: [{ id: 20, sku: "new" }] } }));
        return;
      }
      await refused(backend, edit(2), "repo_unknown_child_identity", 409, "foreign item");
      assert.equal(skus((await edit(1)()).data()), "edited");
      assert.deepEqual(
        (await all("SELECT sku FROM items WHERE tenant_id = 8 ORDER BY id")).map((row) => row.sku),
        ["far", "other"],
      );
    },
  );
}

const FORBIDDEN = ["repo_scope_change_forbidden", 403] as const;

onEachBackend(
  "a tenant given for a new child is stored or refused",
  async (backend) => {
    const { adapter, all } = backend;
    const mine = createSession(adapter, { tenant: 7 });
    const every = createSession(adapter, { unscoped: true });
    const tenantOf = async (id: number): Promise<unknown> =>
      (await all(`SELECT tenant_id FROM items WHERE id = ${id}`))[0]?.tenant_id;
    // The parent's tenant is known to the cone only when it is selected.
    for (const [i, reload] of [
      ["number", "items.sku"],
      ["number", "tenant_id", "items.sku"],
    ].entries()) {
      const cone = () => orders.query(mine).select(...reload).findCone(1);
      for (const tenant_id of [8, null, "", "7x"]) {
        const create = [{ id: 20, sku: "new", tenant_id }];
        const loaded = await cone();
        await refused(
          backend,
          () => loaded.update({ items: { create } }),
          ...FORBIDDEN,
          `update, tenant ${tenant_id}`,
        );
        await refused(
          backend,
          () => orders.createCone(mine, { id: 20, number: "n", items: create }),
          ...FORBIDDEN,
          `createCone, tenant ${tenant_id}`,
        );
      }
      const id = 20 + i * 10;
      await (await cone()).update({
        items: {
          create: [
            { id, sku: "same", tenant_id: 7 },
            { id: id + 1, sku: "left out" },
          ],
        },
      });
      await orders.createCone(mine, {
        id,
        number: "n",
        items: [{ id: id + 2, sku: "nested", tenant_id: 7 }],
      });
      for (const made of [id, id + 1, id + 2])
        assert.equal(await tenantOf(made), 7);

      // An unscoped session stores the tenant that it was given.
      await (
        await orders.query(every).select(...reload).findCone(1)
      ).update({ items: { create: [{ id: id + 3, sku: "e", tenant_id: 7 }] } });
      assert.equal(await tenantOf(id + 3), 7);
    }
  },
);

const AUTHORED = {
  source_scope_key: "tenant_id",
  target_scope_key: "tenant_id",
};

onEachBackend(
  "a child collection of an unscoped session holds its parent's tenant only",
  async ({ adapter }) => {
    const every = createSession(adapter, { unscoped: true });
    for (const [label, owner, related, extra] of [
      ["paired by the domains", "id", "order_id", {}],
      ["named by the association", "id", "order_id", AUTHORED],
      ["a key that two tenants use", "number", "order_number", {}],
    ] as const) {
      const shared = owner === "number";
      const document = ordersContract(owner, related, extra);
      const want = shared ? ["own", "far other", ""] : ["own", "other", ""];
      for (const joins of [true, false]) {
        if (!joins) delete document.joins.items;
        const query = repoOf(document).query(every).orderBy("id");
        for (const fields of [
          ["items.sku"],
          ["tenant_id", "items.tenant_id", "items.sku"],
        ]) {
          const rows = await query.select(...fields).rows();
          assert.deepEqual(rows.map(skus), want, label);
          const cones = await query.select(...fields).cones();
          assert.deepEqual(cones.map((cone) => skus(cone.data())), want, label);
          // What is read to compare is not returned.
          const chosen = fields.length > 1;
          for (const row of [rows[0]!, cones[0]!.data()]) {
            assert.equal(Object.hasOwn(row, "tenant_id"), chosen, label);
            assert.equal(
              Object.hasOwn((row.items as Rows)[0]!, "tenant_id"),
              chosen,
              label,
            );
          }
        }
      }
    }
    // Every level below is compared with its own parent.
    const deep = await orders
      .query(every)
      .select("items.sku", "items.parts.name")
      .findRow(1);
    assert.deepEqual(
      ((deep.items as Rows)[0]!.parts as Rows).map((part) => part.name),
      ["x"],
    );
    // A session with a tenant reads what it read before.
    const mine = createSession(adapter, { tenant: 7 });
    assert.equal(
      skus(await orders.query(mine).select("items.sku").findRow(1)),
      "own",
    );
  },
);

onEachBackend(
  "grouped rows with children name their tenant in an unscoped session",
  async (backend) => {
    const { adapter } = backend;
    const every = orders.query(createSession(adapter, { unscoped: true }));
    const mine = orders.query(createSession(adapter, { tenant: 7 }));
    const invalid = ["repo_invalid_argument", 400] as const;
    await refused(
      backend,
      () => every.select("id", "items.sku").groupBy("id").rows(),
      ...invalid,
      "grouped",
    );
    await refused(
      backend,
      () => every.select("id", "items.sku").distinct().rows(),
      ...invalid,
      "distinct",
    );
    await refused(
      backend,
      () =>
        every.select("id", "items.sku").selectExpr(Expr.count().as("n")).rows(),
      ...invalid,
      "aggregated",
    );
    const fields = ["id", "tenant_id", "items.sku"];
    for (const query of [
      every.select(...fields).groupBy("id", "tenant_id"),
      every.select(...fields).distinct(),
    ])
      assert.deepEqual((await query.orderBy("id").rows()).map(skus), [
        "own",
        "other",
        "",
      ]);
    assert.deepEqual(
      (await mine.select("id", "items.sku").groupBy("id").rows()).map(skus),
      ["own"],
    );
  },
);

onEachBackend(
  "an unscoped session writes children of the parent's tenant only",
  async (backend) => {
    const { adapter, all } = backend;
    const every = createSession(adapter, { unscoped: true });
    const violation = ["query_rule_violation", 422] as const;
    for (const extra of [{}, AUTHORED]) {
      const repo = repoOf(ordersContract("id", "order_id", extra));
      const cone = (id = 1) =>
        repo.query(every).select("number", "items.sku").findCone(id);
      for (const root of [{}, { number: "changed" }]) {
        const loaded = await cone();
        const update = (items: Doc) => () => loaded.update({ ...root, items });
        for (const tenant_id of [8, null])
          await refused(
            backend,
            update({ create: [{ id: 40, sku: "new", tenant_id }] }),
            ...violation,
            `create with tenant ${tenant_id}`,
          );
        for (const change of [
          { update: [{ id: 2, sku: "taken" }] },
          { delete: [{ id: 2 }] },
        ])
          await refused(
            backend,
            update(change),
            "repo_unknown_child_identity",
            409,
            "a child of another tenant",
          );
      }
      // Two rows of one MERGE are held to it as well.
      await refused(
        backend,
        async () =>
          (await cone()).update({
            items: {
              create: [
                { id: 40, sku: "a", tenant_id: 7 },
                { id: 41, sku: "b", tenant_id: 8 },
              ],
            },
          }),
        ...violation,
        "one of two",
      );
      for (const tenant_id of [7, null])
        await refused(
          backend,
          () =>
            repo.createCone(every, {
              id: 40,
              tenant_id: 8,
              number: "n",
              items: [{ id: 40, sku: "new", tenant_id }],
            }),
          ...violation,
          `createCone with tenant ${tenant_id}`,
        );
      // A parent without a tenant relates no child.
      await refused(
        backend,
        async () =>
          (await cone(3)).update({
            items: { create: [{ id: 40, sku: "new", tenant_id: 7 }] },
          }),
        ...violation,
        "a parent without a tenant",
      );
    }

    const without = [{ id: 40, sku: "new" }];
    const missing = ["repo_missing_required_field", 422] as const;
    const loaded = await orders
      .query(every)
      .select("number", "items.sku")
      .findCone(1);
    await refused(
      backend,
      () => loaded.update({ items: { create: without } }),
      ...missing,
      "update without a tenant",
    );
    await refused(
      backend,
      () =>
        orders.createCone(every, {
          id: 40,
          tenant_id: 8,
          number: "n",
          items: without,
        }),
      ...missing,
      "createCone without a tenant",
    );

    // A child that moved to another tenant after the cone was loaded.
    await all("UPDATE items SET tenant_id = 8 WHERE id = 1");
    for (const change of [
      { update: [{ id: 1, sku: "late" }] },
      { delete: [{ id: 1 }] },
    ])
      await refused(
        backend,
        () => loaded.update({ items: change }),
        "cardinality_mismatch",
        409,
        "a moved child",
      );
    await all("UPDATE items SET tenant_id = 7 WHERE id = 1");

    const changed = await loaded.update({
      items: {
        create: [{ id: 40, sku: "new", tenant_id: 7 }],
        update: [{ id: 1, sku: "mine" }],
      },
    });
    assert.equal(skus(changed.data()), "mine new");
    const made = await orders.createCone(
      every,
      {
        id: 40,
        tenant_id: 8,
        number: "n",
        items: [{ id: 41, sku: "eight", tenant_id: 8 }],
      },
      ["number", "items.sku"],
    );
    assert.equal(skus(made.data()), "eight");
    const plan = made.prepareUpdate({
      items: { create: [{ id: 42, sku: "p", tenant_id: 8 }] },
    });
    assert.equal((await plan.preview()).statements.length, 2);
  },
);

onEachBackend(
  "only owned and composition allow child writes",
  async (backend) => {
    const { adapter, all } = backend;
    const mine = createSession(adapter, { tenant: 7 });
    const every = createSession(adapter, { unscoped: true });
    const create = [{ id: 20, sku: "new", tenant_id: 7 }];
    for (const ownership of [
      undefined, null, "shared_reference", "join_only", "unknown",
    ]) {
      const document = ordersContract();
      const rel = document.writes.relationships.items;
      if (ownership === undefined) delete rel.ownership;
      else rel.ownership = ownership;
      const repo = repoOf(document);
      for (const session of [mine, every]) {
        const cone = await repo.query(session).select("number", "items.sku").findCone(1);
        const denied = (write: () => Promise<unknown>) =>
          refused(backend, write, "repo_relationship_not_writable", 403, String(ownership));
        await denied(() => repo.createCone(session, { id: 20, number: "n", items: create }));
        for (const items of [
          { create },
          { update: [{ id: 1, sku: "changed" }] },
          { delete: [{ id: 1 }] },
          [],
        ]) {
          await denied(() => cone.update({ number: "changed", items }));
        }
        assert.deepEqual(cone.updatableRelationships, []);
      }
    }

    for (const ownership of ["owned", "composition"]) {
      const document = ordersContract();
      document.writes.relationships.items.ownership = ownership;
      const repo = repoOf(document);
      const load = () => repo.query(mine).select("number", "items.sku").findCone(1);
      await (await load()).update({ items: { create } });
      await (await load()).update({ items: { update: [{ id: 20, sku: "changed" }] } });
      assert.equal((await all("SELECT sku FROM items WHERE id = 20 AND tenant_id = 7"))[0]?.sku, "changed");
      await (await load()).update({ items: { delete: [{ id: 20 }] } });
      assert.deepEqual(await all("SELECT id FROM items WHERE id = 20"), []);
      assert.deepEqual(
        (await all("SELECT sku FROM items WHERE tenant_id = 8 ORDER BY id")).map((row) => row.sku),
        ["far", "other"],
      );
    }
  },
);

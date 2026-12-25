// A hidden, internal or redacted mark in the domain's own columns withholds that
// one path from rows and cones, as redact_fields does. Host code may still name the
// field in a read-only selection, filter by it and write it. Other languages run
// the same cases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { Domain, Expr } from "@selecto/typescript";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  REPO_ERROR_CODES as CODES,
  createSession,
  defineRepo,
  type RepoPolicy,
} from "../src/index.js";

type Doc = Record<string, any>;
const cases = JSON.parse(
  readFileSync(
    new URL("../../test/fixtures/column_mark_cases.json", import.meta.url),
    "utf8",
  ),
) as {
  base: Doc;
  rows: Record<string, unknown[][]>;
  domains: Record<string, Doc>;
  cases: {
    id: string;
    domain: string;
    surface: string;
    field: string;
    expected: string;
  }[];
};

const databases: DatabaseSync[] = [];
after(() => databases.forEach((db) => db.close()));

/** A database with one order of two customers and one item, and a session on it. */
function open() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  for (const [table, columns] of Object.entries({
    cm_customers: "id INTEGER, email TEXT, partner_id INTEGER",
    cm_items: "id INTEGER, order_id INTEGER, cost INTEGER, sku TEXT",
    cm_orders:
      "id INTEGER, title TEXT, note TEXT, buyer_id INTEGER, seller_id INTEGER",
  })) {
    db.exec(`CREATE TABLE ${table} (${columns})`);
    for (const row of cases.rows[table]!) {
      if (table !== "cm_customers" && row[0] !== 1) continue;
      db.prepare(
        `INSERT INTO ${table} VALUES (${row.map(() => "?").join()})`,
      ).run(...(row as string[]));
    }
  }
  const session = createSession(new SQLiteAdapter(db), { unscoped: true });
  return { db, session };
}

const writable = { insertable: true, updatable: true };
/** The orders contract with writable items, and `parts` in place of its own members. */
function contract(parts: Doc = {}): Doc {
  const document = structuredClone({ ...cases.base, ...parts });
  document.writes = {
    operations: { update: { enabled: true, require_filter: true } },
    fields: { note: writable, title: writable },
    relationships: {
      items: {
        writable: true,
        ownership: "owned",
        cardinality: "many",
        allowed_ops: ["insert", "update"],
        parent_key: "id",
        child_key: "order_id",
        domain: {
          schema_version: 1,
          name: "Items",
          source: structuredClone(document.schemas.items),
          schemas: {},
          joins: {},
          writes: {
            operations: {
              insert: { enabled: true },
              update: { enabled: true, require_filter: true },
            },
            fields: {
              id: { insertable: true },
              order_id: { insertable: true },
              cost: writable,
              sku: writable,
            },
          },
        },
      },
    },
  };
  return document;
}
const define = (document: Doc, policy?: RepoPolicy) =>
  defineRepo(Domain.parse(document), policy);

/** Data with its integers as numbers. */
const plain = (value: unknown): any =>
  JSON.parse(
    JSON.stringify(value, (_, item) =>
      typeof item === "bigint" ? Number(item) : item,
    ),
  );

/** Whether a row holds the field that a path names. */
function holds(row: Doc, path: string): boolean {
  const steps = path.split(".");
  let value: any = row;
  for (const step of steps) {
    if (Array.isArray(value)) value = value[0];
    if (value === null || !Object.hasOwn(value, step)) return false;
    value = value[step];
  }
  return true;
}

for (const { id, domain, surface, field, expected } of cases.cases) {
  const [kind, use] = surface.split(".");
  // A collection is read only with the names of its fields.
  if (kind !== "repo" || use === "preload") continue;
  test(`column mark ${id}`, async () => {
    const { db, session } = open(),
      query = define(contract(cases.domains[domain])).query(session);
    const reads: Record<string, () => Promise<boolean>> = {
      rows: async () =>
        holds((await query.select("id", field).rows())[0]!, field),
      cone: async () =>
        holds((await query.select("id", field).cones())[0]!.data(), field),
      where: async () => {
        const seen = Expr.not(Expr.eq(field, field === "items.cost" ? 0 : "x"));
        return (await query.select("id").where(seen).rows()).length === 1;
      },
      order: async () =>
        (await query.select("id").orderBy(field).rows()).length === 1,
      default: async () => {
        const listed = holds((await query.rows())[0]!, field);
        assert.equal(holds((await query.findCone(1)).data(), field), listed);
        return listed;
      },
      update: async () => {
        await (await query.findCone(1)).update({ [field]: "changed" });
        const row = db
          .prepare(`SELECT ${field} AS stored FROM cm_orders`)
          .get();
        return (row as Doc).stored === "changed";
      },
    };
    const read = reads[use!]!;
    if (expected === "refused") {
      await assert.rejects(read, {
        code:
          use === "order" ? CODES.INVALID_ARGUMENT : CODES.QUERY_NOT_UPDATABLE,
        message: `field ${field} is not a public field of this domain`,
      });
    } else if (["rows", "cone"].includes(use!) && field.split(".").length > 2) {
      // Rows and cones nest the fields of direct associations only.
      await assert.rejects(read, { code: CODES.UNKNOWN_RELATIONSHIP });
    } else {
      assert.equal(await read(), expected === "open");
    }
  });
}

test("every way to withhold a field counts, and the parent's domain decides for a child", async () => {
  const hidden = { hidden: true };
  const ways: [string, (document: Doc) => void][] = [
    ["note", (d) => (d.source.columns.note.hidden = true)],
    ["note", (d) => (d.source.redact_fields = ["note"])],
    ["note", (d) => (d.redact_fields = ["note"])],
    ["buyer.email", (d) => (d.schemas.customers.columns.email.internal = true)],
    ["items.cost", (d) => (d.schemas.items.redact_fields = ["cost"])],
  ];
  for (const [field, withhold] of ways) {
    const document = contract();
    withhold(document);
    const { session } = open();
    await assert.rejects(
      define(document).query(session).select("title", field).cones(),
      {
        code: CODES.QUERY_NOT_UPDATABLE,
        details: { field, reason: "private_field_selection" },
      },
    );
  }
  const child = contract();
  child.writes.relationships.items.domain.columns = { cost: hidden };
  const { session } = open();
  const [row] = await define(child).query(session).select("items.cost").rows();
  assert.equal(plain(row).items[0].cost, 5);
});

test("a cone compares and copies stored values that it does not show", async () => {
  const document = contract({
    columns: { note: { hidden: true }, buyer_id: { internal: true } },
  });
  const { db, session } = open();
  const cone = await define(document, {
    bindOnCreate: { items: { cost: "buyer_id" } },
  })
    .query(session)
    .select("title", "items.sku")
    .findCone(1);
  assert.deepEqual(plain(cone.data()), {
    id: 1,
    title: "T1",
    items: [{ id: 1, order_id: 1, sku: "a" }],
  });
  // buyer_id is not writable, so only its stored value is accepted.
  assert.throws(() => cone.prepareUpdate({ buyer_id: 9 }), {
    code: CODES.FIELD_NOT_UPDATABLE,
    details: { field: "buyer_id" },
  });
  assert.equal(cone.prepareUpdate({ buyer_id: 1, note: "n1" }).diff.noOp, true);
  const updated = await cone.update({
    buyer_id: 1,
    note: "n2",
    items: { create: [{ id: 2, sku: "b" }] },
  });
  assert.equal(Object.hasOwn(updated.data(), "note"), false);
  assert.equal(updated.prepareUpdate({ note: "n2" }).diff.noOp, true);
  assert.deepEqual(
    { ...db.prepare("SELECT cost, order_id FROM cm_items WHERE id = 2").get() },
    { cost: 1, order_id: 1 },
  );
});

test("a cone still refuses another tenant when its tenant column is withheld", async () => {
  const document = contract({ columns: { seller_id: { hidden: true } } });
  document.source.tenant_field = "seller_id";
  const { session } = open();
  const cone = await define(document).query(session).findCone(1);
  assert.equal(Object.hasOwn(cone.data(), "seller_id"), false);
  assert.equal(cone.prepareUpdate({ seller_id: 2 }).diff.noOp, true);
  assert.throws(() => cone.prepareUpdate({ seller_id: 3 }), {
    code: CODES.SCOPE_CHANGE_FORBIDDEN,
  });
});

test("a withheld field of a child can be written and is not read back", async () => {
  const document = contract({ columns: { "items.cost": { redacted: true } } });
  const { db, session } = open();
  const cone = await define(document)
    .query(session)
    .select("items.sku")
    .findCone(1);
  const updated = await cone.update({ items: [{ id: 1, sku: "a", cost: 8 }] });
  assert.deepEqual(plain(updated.data().items), [
    { id: 1, order_id: 1, sku: "a" },
  ]);
  assert.equal((db.prepare("SELECT cost FROM cm_items").get() as Doc).cost, 8);
});

test("the keys that rows and cones go by must be public", async () => {
  for (const key of ["id", "items.id", "items.order_id"]) {
    const { session } = open();
    const query = define(contract({ columns: { [key]: { hidden: true } } }))
      .query(session)
      .select("title", "items.sku");
    for (const read of [() => query.rows(), () => query.cones()])
      await assert.rejects(read, { code: CODES.INVALID_ARGUMENT }, key);
  }
});

test("a parent key that is withheld attaches children and is not shown", async () => {
  const document = contract({ columns: { buyer_id: { hidden: true } } });
  document.source.associations.items.owner_key = "buyer_id";
  document.writes.relationships.items.parent_key = "buyer_id";
  document.writes.operations.upsert = {
    enabled: true,
    conflict_targets: [["buyer_id"]],
  };
  const { db, session } = open();
  db.exec("CREATE UNIQUE INDEX order_buyer ON cm_orders(buyer_id)");
  const query = define(document).query(session).select("title", "items.sku");
  const expected = {
    id: 1,
    title: "T1",
    items: [{ id: 1, order_id: 1, sku: "a" }],
  };
  assert.deepEqual(plain(await query.rows()), [expected]);
  const [cone] = await query.cones();
  assert.deepEqual(plain(cone!.data()), expected);
  const updated = await cone!.update({
    items: { create: [{ id: 2, sku: "b" }] },
  });
  assert.equal((updated.data().items as Doc[]).length, 2);
});

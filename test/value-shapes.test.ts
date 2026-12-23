import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "pg";
import { Domain, Expr, Mutation, type Adapter } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  defineRepo,
  httpStatusForError,
  isRepoError,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();

const SCALARS: Readonly<Record<string, readonly [string, string]>> = {
  name: ["string", "text"],
  n: ["integer", "integer"],
  price: ["decimal(12,2)", "numeric(12,2)"],
  ratio: ["float", "double precision"],
  open: ["boolean", "boolean"],
  day: ["date", "date"],
  opens: ["time", "time"],
  local: ["naive_datetime", "timestamp"],
  at: ["utc_datetime", "timestamptz"],
  ref: ["uuid", "uuid"],
  raw: ["binary", "bytea"],
};
const COLUMNS: Readonly<Record<string, readonly [string, string]>> = {
  ...SCALARS,
  doc: ["jsonb", "jsonb"],
  tags: ["array", "text[]"],
};
const names = Object.keys(COLUMNS);

function document(table: string, extra: Record<string, unknown> = {}) {
  const fields = ["id", "tenant_id", "item_id", ...names];
  return {
    schema_version: 1,
    name: table,
    source: {
      source_table: table,
      primary_key: "id",
      tenant_field: "tenant_id",
      fields,
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        item_id: { type: "integer" },
        ...Object.fromEntries(
          Object.entries(COLUMNS).map(([name, [type]]) => [
            name,
            name === "tags" ? { type, items: "string" } : { type },
          ]),
        ),
      },
      associations: {},
    },
    schemas: {},
    joins: {},
    writes: {
      operations: {
        insert: { enabled: true },
        update: { enabled: true },
        delete: { enabled: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: Object.fromEntries(
        fields.map((name) => [
          name,
          { insertable: true, updatable: names.includes(name) },
        ]),
      ),
      ...extra,
    },
  };
}

const partDocument = document("shape_parts");
const itemDocument = document("shape_items", {
  relationships: {
    parts: {
      writable: true,
      enabled: true,
      cardinality: "many",
      ownership: "owned",
      allowed_ops: ["insert", "update", "delete"],
      parent_key: "id",
      child_key: "item_id",
      identity_fields: ["id"],
      domain: partDocument,
    },
  },
});
const items = defineRepo(
  Domain.parse({
    ...itemDocument,
    source: {
      ...itemDocument.source,
      associations: {
        parts: {
          queryable: "shape_parts",
          owner_key: "id",
          related_key: "item_id",
          cardinality: "many",
        },
      },
    },
    schemas: { shape_parts: partDocument.source },
  }),
  { childDomains: { parts: Domain.parse(partDocument) } },
);

async function check(
  adapter: Adapter,
  statements: () => number,
): Promise<void> {
  const session = createSession(adapter, { tenant: 7 });
  const load = () =>
    items
      .query(session)
      .select("id", ...names)
      .select("parts.id", ...names.map((name) => `parts.${name}`))
      .findCone(1);
  const refused = async (
    label: string,
    write: () => Promise<unknown>,
  ): Promise<void> => {
    const before = statements();
    await assert.rejects(write(), (error: unknown) => {
      assert.ok(isRepoError(error, "invalid_value"), `${label}: ${error}`);
      assert.equal(httpStatusForError(error), 422);
      return true;
    });
    assert.equal(statements(), before, `${label} sent a statement`);
  };

  let cone = await items.createCone(
    session,
    {
      id: 1,
      name: "one",
      n: 1,
      doc: { sql: "kept" },
      tags: ["a"],
      parts: [
        { id: 10, name: "ten", doc: [{ sql: "kept" }] },
        { id: 11, name: "eleven" },
      ],
    },
    ["id"],
  );
  cone = await load();
  const unchanged = cone.data();
  assert.deepEqual(unchanged.doc, { sql: "kept" });

  const cases: [string, unknown][] = Object.keys(SCALARS).flatMap((field) =>
    [{ sql: "evil" }, {}, ["evil"], [], Expr.field("id")].map(
      (value): [string, unknown] => [field, value],
    ),
  );
  cases.push(["tags", { sql: "evil" }], ["tags", ["a", { sql: "evil" }]]);
  for (const [field, value] of cases) {
    const bad = { [field]: value };
    const label = `${field} ${JSON.stringify(value)}`;
    await refused(`${label} update`, () => cone.update(bad));
    assert.throws(
      () => cone.prepareUpdate(bad),
      (error) => isRepoError(error, "invalid_value"),
    );
    await refused(`${label} insert`, () =>
      items.createCone(session, { id: 2, ...bad }),
    );
    await refused(`${label} child of a new row`, () =>
      items.createCone(session, { id: 2, name: "two", parts: [bad] }),
    );
    // One child alone, and children that go out as one MERGE on PostgreSQL 17.
    for (const others of [[], [{ id: 11, name: "changed" }]]) {
      await refused(`${label} new child`, () =>
        cone.update({
          name: "changed",
          parts: { create: [{ id: 12, ...bad }], update: others },
        }),
      );
      await refused(`${label} changed child`, () =>
        cone.update({
          name: "changed",
          parts: { update: [...others, { id: 10, ...bad }] },
        }),
      );
    }
    await refused(`${label} child in a list`, () =>
      cone.update({
        parts: [
          { id: 10, ...bad },
          { id: 11, name: "changed" },
        ],
      }),
    );
  }
  assert.deepEqual((await load()).data(), unchanged);

  // JSON, arrays and expressions stay values.
  cone = await cone.update({
    n: Mutation.add(Mutation.field("n"), Mutation.literal(1)),
    doc: [{ sql: "kept" }],
    tags: ["b", "c"],
    at: new Date(0),
    parts: { update: [{ id: 10, doc: { a: [1] } }] },
  });
  const data = (await load()).data();
  assert.equal(Number(data.n), 2);
  assert.deepEqual(data.doc, [{ sql: "kept" }]);
  assert.deepEqual(data.tags, ["b", "c"]);
  assert.deepEqual((data.parts as { doc: unknown }[])[0]!.doc, { a: [1] });
}

function tables(type: (name: string) => string): string[] {
  const columns = names.map((name) => `${name} ${type(name)}`).join(", ");
  return ["shape_items", "shape_parts"].map(
    (table) =>
      `${table} (id integer PRIMARY KEY, tenant_id integer, item_id integer, ${columns})`,
  );
}

void test("SQLite: an object or list is no value of a scalar field", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const table of tables((name) =>
      name === "doc" ? "json" : name === "at" ? "text" : "",
    ))
      db.exec(`CREATE TABLE ${table}`);
    let sent = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      sent += 1;
      return prepare(sql);
    };
    await check(new SQLiteAdapter(db), () => sent);
  } finally {
    db.close();
  }
});

void test(
  "PostgreSQL: an object or list is no value of a scalar field",
  { skip: PG_URL ? false : "SELECTO_TS_REPO_POSTGRES_URL is not set" },
  async () => {
    const client = new Client({ connectionString: PG_URL });
    await client.connect();
    try {
      for (const table of tables((name) => COLUMNS[name]![1]))
        await client.query(`CREATE TEMP TABLE ${table}`);
      let sent = 0;
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      client.query = ((...args: unknown[]) => {
        sent += 1;
        return query(...args);
      }) as typeof client.query;
      await check(new PostgreSQLAdapter(client), () => sent);
    } finally {
      await client.end();
    }
  },
);

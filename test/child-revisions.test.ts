import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { Decimal, Domain, Instant, withTelemetry } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  deepClone,
  deepEqualValues,
  defineRepo,
  effectiveErrorCode,
  type Cone,
  type Repo,
  type Session,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();

type Doc = Record<string, unknown>;

const table = (name: string, columns: Record<string, string>): Doc => ({
  source_table: name,
  primary_key: "id",
  tenant_field: "tenant_id",
  fields: Object.keys(columns),
  columns: Object.fromEntries(
    Object.entries(columns).map(([field, type]) => [field, { type }]),
  ),
});
const policy = (fields: readonly string[], revision: Doc): Doc => ({
  row_revision: revision,
  operations: {
    insert: { enabled: true },
    update: { enabled: true, require_filter: true },
    delete: { enabled: true, require_filter: true },
  },
  scope: { tenant: { required: true, field: "tenant_id" } },
  fields: Object.fromEntries(
    fields.map((field) => [field, { insertable: true, updatable: true }]),
  ),
});
const customer = table("customers", {
  id: "integer",
  tenant_id: "integer",
  since: "utc_datetime",
});

function orders(revision: Doc = {}): Repo {
  const line = {
    schema_version: 1,
    name: "lines",
    source: table("lines", {
      id: "integer",
      tenant_id: "integer",
      order_id: "integer",
      qty: "integer",
      note: "string",
    }),
    schemas: {},
    joins: {},
    writes: policy(["id", "qty", "note", "order_id"], {
      columns: ["qty", "note"],
      ...revision,
    }),
  };
  return defineRepo(
    Domain.parse({
      schema_version: 1,
      name: "orders",
      source: {
        ...table("orders", {
          id: "integer",
          tenant_id: "integer",
          customer_id: "integer",
          code: "string",
          total: "decimal",
          at: "utc_datetime",
        }),
        associations: {
          customer: {
            queryable: "customer",
            owner_key: "customer_id",
            related_key: "id",
            cardinality: "one",
          },
        },
      },
      schemas: { customer },
      joins: { customer: { type: "left" } },
      writes: {
        ...policy(["code", "total", "at"], { columns: ["code"] }),
        relationships: {
          lines: {
            writable: true,
            ownership: "owned",
            cardinality: "many",
            allowed_ops: ["insert", "update", "delete"],
            parent_key: "id",
            child_key: "order_id",
            domain: line,
          },
        },
      },
    }),
  );
}

interface Database {
  readonly session: Session;
  readonly run: (sql: string) => unknown;
  readonly rows: () => Promise<unknown>;
}
const TABLES = `
  CREATE TABLE customers (id int PRIMARY KEY, tenant_id int, since TIMESTAMPTZ);
  CREATE TABLE orders (id int PRIMARY KEY, tenant_id int, customer_id int, code text, total NUMERIC, at TIMESTAMPTZ);
  CREATE TABLE lines (id int PRIMARY KEY, tenant_id int, order_id int, qty int, note text);
  INSERT INTO customers VALUES (1, 7, '2026-01-01T00:00:00.123456Z');
  INSERT INTO orders VALUES (1, 7, 1, 'A', 12.5, '2026-01-02T00:00:00.123456Z');
  INSERT INTO lines VALUES (1, 7, 1, 1, 'a'), (2, 7, 1, 2, 'b'), (3, 7, 1, 3, 'c')`;

function databases(
  name: string,
  check: (database: Database) => Promise<void>,
): void {
  void test(`SQLite: ${name}`, async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(TABLES.replaceAll("TIMESTAMPTZ", "TEXT"));
      await check({
        session: createSession(new SQLiteAdapter(db), { tenant: 7 }),
        run: (sql) => db.exec(sql),
        rows: () =>
          Promise.resolve(
            db
              .prepare("SELECT id, qty, note FROM lines ORDER BY id")
              .all()
              .map((row) => Object.values(row)),
          ),
      });
    } finally {
      db.close();
    }
  });
  void test(`PostgreSQL: ${name}`, { skip: !PG_URL }, async () => {
    const schema = `child_revisions_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new Pool({
      connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}; ${TABLES}`);
      await check({
        session: createSession(new PostgreSQLAdapter(pool), { tenant: 7 }),
        run: (sql) => pool.query(sql),
        rows: async () =>
          (await pool.query("SELECT id, qty, note FROM lines ORDER BY id")).rows.map(
            (row) => Object.values(row as object),
          ),
      });
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  });
}
const load = (repo: Repo, session: Session): Promise<Cone> =>
  repo.query(session).select("code", "lines.qty", "lines.note").findCone(1);
const STALE = (error: unknown): boolean =>
  effectiveErrorCode(error) === "stale_revision";

for (const [title, revision] of [
  ["optional", {}],
  ["required", { required: true }],
] as const)
  databases(`a stale child edit is refused (${title} revision)`, async ({ session, run, rows }) => {
    const repo = orders(revision);
    const stale: readonly Doc[] = [
      { update: [{ id: 2, qty: 20 }] },
      { update: [{ id: 1, qty: 10 }, { id: 2, qty: 20 }] },
      { delete: [{ id: 2 }] },
    ];
    for (const lines of stale) {
      const cone = await load(repo, session);
      await run("UPDATE lines SET note = note || '!' WHERE id = 2");
      const before = await rows();
      await assert.rejects(cone.update({ lines }), STALE);
      await assert.rejects(cone.update({ code: "B", lines }), STALE);
      assert.deepEqual(await rows(), before);
    }
    // A change to another child is no conflict, and a new row has no revision.
    const cone = await load(repo, session);
    await run("UPDATE lines SET note = 'z' WHERE id = 3");
    const saved = await cone.update({
      lines: {
        create: [{ id: 4, qty: 4 }],
        update: [{ id: 1, qty: 11 }, { id: 2, qty: 22 }],
      },
    });
    // The answer carries the new revisions.
    await saved.update({ lines: { update: [{ id: 1, qty: 12 }], delete: [{ id: 2 }] } });
    assert.deepEqual(await rows(), [
      [1, 12, "a"],
      [3, 3, "z"],
      [4, 4, null],
    ]);
  });

databases("a refused update in a transaction of the host leaves no part of it", async ({ session, run, rows }) => {
  await run("CREATE UNIQUE INDEX one_note ON lines (note)");
  const before = await rows();
  await session.transaction(async (tx) => {
    const cone = await load(orders(), tx);
    const lines = (note: string): Doc => ({
      update: [{ id: 1, note: "new" }, { id: 2, note }],
    });
    await assert.rejects(cone.update({ code: "B", lines: lines("c") }));
    assert.equal((await load(orders(), tx)).data().code, "A");
    await cone.update({ lines: lines("d") });
  });
  assert.deepEqual(before, [[1, 1, "a"], [2, 2, "b"], [3, 3, "c"]]);
  assert.deepEqual(await rows(), [[1, 1, "new"], [2, 2, "d"], [3, 3, "c"]]);
});

databases("cone data has the values that rows have", async ({ session }) => {
  const repo = orders();
  const query = repo
    .query(session)
    .select("code", "total", "at", "customer.since", "lines.qty");
  const [row] = await query.rows();
  const cone = await query.findCone(1);
  assert.deepEqual(cone.data(), row);
  assert.deepEqual(cone.original, row);
  // Unchanged data is no update.
  assert.equal(cone.prepareUpdate(cone.data()).isNoOp, true);
});

void test("copies keep runtime scalars, dates and bytes", () => {
  const value = {
    price: Decimal.parse("12.50"),
    at: Instant.parse("2026-01-02T00:00:00.123456Z"),
    day: new Date(0),
    bytes: Buffer.from("ab"),
    list: [{ price: Decimal.parse("1") }],
  };
  const copy = deepClone(value);
  assert.ok(copy.price instanceof Decimal);
  assert.ok(copy.at instanceof Instant);
  assert.ok(copy.list[0]!.price instanceof Decimal);
  assert.equal(String(copy.at), String(value.at));
  assert.deepEqual(copy.bytes, value.bytes);
  copy.bytes[0] = 0;
  assert.equal(value.bytes[0], 97);
  assert.ok(!deepEqualValues(copy, value));
  assert.ok(deepEqualValues(deepClone(value), value));
  assert.ok(
    deepEqualValues(Decimal.parse("1.5"), Decimal.parse("1.5")) &&
      !deepEqualValues(Decimal.parse("1.5"), Decimal.parse("1.6")) &&
      !deepEqualValues(value.at, Instant.parse("2026-01-02T00:00:00.123457Z")),
  );
});

databases("every child write is reported to telemetry", async ({ session }) => {
  const repo = orders();
  const writes = async (update: readonly Doc[]): Promise<Doc[]> => {
    const cone = await load(repo, session);
    const seen: Doc[] = [];
    await withTelemetry(
      {
        observer: (record, phase) => {
          const attributes = record.attributes as Doc | undefined;
          if (
            phase === "stop" &&
            record.record_type === "span" &&
            attributes?.["selecto.write.phase"] === "execute"
          )
            seen.push(record);
        },
      },
      () => cone.update({ lines: { update } }),
    );
    return seen;
  };
  const one = await writes([{ id: 1, qty: 5 }]);
  const two = await writes([{ id: 1, qty: 6 }, { id: 2, qty: 7 }]);
  // PostgreSQL 17 and later take both rows in one MERGE.
  const { adapter } = session as unknown as {
    adapter: { serverMajor?: () => Promise<number> };
  };
  const merges = ((await adapter.serverMajor?.()) ?? 0) >= 17;
  const expected = (count: number) =>
    Array.from({ length: count }, () => ["write_execute", "committed"]);
  const stages = (records: readonly Doc[]) =>
    records
      .filter(({ role }) => role === "write_execute")
      .map(({ role, attributes }) => [
        role,
        (attributes as Doc)["selecto.write.result"],
      ]);
  assert.deepEqual(stages(one), expected(1));
  assert.deepEqual(stages(two), expected(merges ? 1 : 2));
  assert.equal(one.length, 2);
});

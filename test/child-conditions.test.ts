import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { Domain, type Adapter } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import { createSession, defineRepo, effectiveErrorCode } from "../src/index.js";

// Writes below a parent through an association with conditions. The cases are
// shared with the other languages.

type Doc = Record<string, any>;
interface Child {
  op: string;
  id?: number;
  set?: Doc;
  children?: Child[];
}
interface Case {
  id: string;
  domain: string;
  write: { relationship: string; parent: Child; children: Child[] };
  expect: string;
  needs?: string;
  defaults?: Record<string, Doc>;
}
const SPEC = JSON.parse(
  readFileSync("test/fixtures/child_condition_cases.json", "utf8"),
) as {
  tenant: number;
  tables: Record<string, string[]>;
  column_types: Record<string, Record<string, string>>;
  rows: Record<string, Doc[]>;
  domains: Record<string, { orders: Doc }>;
  cases: Case[];
};
const TABLES = Object.keys(SPEC.tables);
const value = (given: unknown): string =>
  given === null || given === undefined
    ? "NULL"
    : typeof given === "string"
      ? `'${given}'`
      : String(given);

function setup(item: Case, id: string): string[] {
  return TABLES.flatMap((table) => [
    `DROP TABLE IF EXISTS ${table}`,
    `CREATE TABLE ${table} (${SPEC.tables[table]!.map((column) => {
      if (column === "id") return id;
      const given = item.defaults?.[table]?.[column];
      return `${column} ${SPEC.column_types[table]![column] === "integer" ? "INTEGER" : "VARCHAR(40)"}${given === undefined ? "" : ` DEFAULT ${value(given)}`}`;
    }).join()})`,
    ...SPEC.rows[table]!.map(
      (row) =>
        `INSERT INTO ${table} VALUES (${SPEC.tables[table]!.map((column) => value(row[column])).join()})`,
    ),
  ]);
}

const unbounded = (domain: Doc): void => {
  for (const edge of Object.values<Doc>(domain.writes.relationships ?? {})) {
    delete edge.max_items;
    unbounded(edge.domain);
  }
};

/** Every shared case that a cone can write: rows with ids, one level down. */
async function check(
  adapter: Adapter,
  id: string,
  all: (sql: string) => Promise<unknown[]>,
): Promise<void> {
  const failures: string[] = [];
  let count = 0;
  for (const item of SPEC.cases) {
    const { parent, relationship, children } = item.write;
    if (
      item.needs === "where_list" ||
      // No order of the tenant, so no cone.
      item.id === "insert-order-of-tenant-8" ||
      children.some(
        ({ op, children: below }) => op === "upsert" || below !== undefined,
      )
    )
      continue;
    count += 1;
    for (const sql of setup(item, id)) await all(sql);
    const rows = async (): Promise<string> =>
      JSON.stringify(
        await Promise.all(
          TABLES.map((table) => all(`SELECT * FROM ${table} ORDER BY id`)),
        ),
      );
    const before = await rows();
    const session = createSession(adapter, { tenant: SPEC.tenant });
    const domain = structuredClone(SPEC.domains[item.domain]!.orders);
    unbounded(domain);
    const repo = defineRepo(Domain.parse(domain));
    const of = (op: string): Doc[] =>
      children
        .filter((child) => child.op === op)
        .map(({ id, set }) => ({ ...(id === undefined ? {} : { id }), ...set }));
    let answer = "stored";
    try {
      if (parent.op === "insert")
        await repo.createCone(session, {
          ...parent.set,
          [relationship]: of("insert"),
        });
      else {
        // A child that the cone did not load is refused by its id alone, so
        // that it does not tell which rows exist.
        const fields = [
          "id",
          ...children.flatMap(({ set }) => Object.keys(set ?? {})),
        ].map((field) => `${relationship}.${field}`);
        const cone = await repo
          .query(session)
          .select("id", ...Object.keys(parent.set ?? {}), ...fields)
          .findCone(parent.id!);
        await cone!.update({
          ...parent.set,
          [relationship]: {
            create: of("insert"),
            update: of("update"),
            delete: of("delete"),
          },
        });
      }
    } catch (error) {
      answer = effectiveErrorCode(error) ?? String(error);
    }
    if (answer !== "stored" && (await rows()) !== before)
      failures.push(`${item.id}: a refused write changed rows`);
    // The repository asks for the fixed values of a new child.
    const { where = {} } =
      SPEC.domains[item.domain]!.orders.source.associations[relationship];
    const incomplete = children.some(
      ({ op, set }) =>
        op === "insert" &&
        Object.keys(where).some((field) => !Object.hasOwn(set ?? {}, field)),
    );
    const expected = incomplete
      ? ["repo_missing_required_field"]
      : item.expect === "stored"
        ? ["stored"]
        : children.some(({ op, id }) => op !== "insert" && id !== 10)
          ? ["repo_unknown_child_identity"]
          : ["query_rule_violation"];
    if (!expected.includes(answer))
      failures.push(`${item.id}: ${answer}, expected ${expected.join(" or ")}`);
  }
  assert.ok(count > 40, `only ${count} cases`);
  assert.deepEqual(failures, []);
}

const NAME = "a child outside its association is not written";
void test(`${NAME} (SQLite)`, async () => {
  const db = new DatabaseSync(":memory:");
  await check(new SQLiteAdapter(db), "id INTEGER PRIMARY KEY", async (sql) =>
    db.prepare(sql).all(),
  );
  db.close();
});

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
void test(`${NAME} (PostgreSQL)`, { skip: !PG_URL }, async () => {
  const schema = `child_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new Pool({
    connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
    max: 1,
  });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await check(
      new PostgreSQLAdapter(pool),
      "id INTEGER GENERATED BY DEFAULT AS IDENTITY (START WITH 1001) PRIMARY KEY",
      async (sql) => (await pool.query(sql)).rows,
    );
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool, type PoolClient } from "pg";
import { Domain } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { createSession, defineRepo } from "../src/index.js";

// What a cone update of several children sends, and that each update looks at
// the table again.

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();

type Doc = Record<string, unknown>;

function columns(types: Record<string, string>): Doc {
  return {
    fields: Object.keys(types),
    columns: Object.fromEntries(
      Object.entries(types).map(([name, type]) => [name, { type }]),
    ),
  };
}

function writes(...fields: string[]): Doc {
  return {
    operations: {
      insert: { enabled: true },
      update: { enabled: true },
      delete: { enabled: true },
    },
    scope: { tenant: { required: true, field: "tenant_id" } },
    fields: Object.fromEntries(
      fields.map((field) => [field, { insertable: true, updatable: true }]),
    ),
  };
}

test(
  "a cone update sends one catalog read and one savepoint for its MERGE",
  { skip: PG_URL === "" },
  async () => {
    const schema = `merge_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({
      connectionString: PG_URL,
      max: 1,
      options: `-c search_path=${schema}`,
    });
    const sent: string[] = [];
    const client: PoolClient = await pool.connect();
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    Reflect.set(client, "query", (...args: unknown[]) => {
      const [first] = args as [string | { text?: string }];
      sent.push(typeof first === "string" ? first : String(first.text));
      return query(...args);
    });
    client.release();
    try {
      await pool.query(`
        CREATE SCHEMA ${schema};
        CREATE TABLE orders (id int PRIMARY KEY, tenant_id int, code text);
        CREATE TABLE lines (id int PRIMARY KEY, tenant_id int, order_id int, sku text);
        INSERT INTO orders VALUES (1, 7, 'A');
        INSERT INTO lines SELECT i, 7, 1, 's' || i FROM generate_series(1, 40) i`);
      const repo = defineRepo(
        Domain.parse({
          schema_version: 1,
          name: "orders",
          source: {
            source_table: "orders",
            primary_key: "id",
            tenant_field: "tenant_id",
            ...columns({ id: "integer", tenant_id: "integer", code: "string" }),
          },
          schemas: {},
          joins: {},
          writes: {
            ...writes("code"),
            relationships: {
              lines: {
                writable: true,
                ownership: "owned",
                cardinality: "many",
                allowed_ops: ["insert", "update", "delete"],
                parent_key: "id",
                child_key: "order_id",
                domain: {
                  schema_version: 1,
                  name: "lines",
                  source: {
                    source_table: "lines",
                    primary_key: "id",
                    tenant_field: "tenant_id",
                    ...columns({
                      id: "integer",
                      tenant_id: "integer",
                      order_id: "integer",
                      sku: "string",
                    }),
                  },
                  schemas: {},
                  joins: {},
                  writes: writes("sku"),
                },
              },
            },
          },
        }),
      );
      const session = createSession(new PostgreSQLAdapter(pool), { tenant: 7 });
      let round = 0;
      const update = async (count: number): Promise<string[]> => {
        const cone = (await repo
          .query(session)
          .select("code", "lines.sku")
          .findCone(1))!;
        round += 1;
        sent.length = 0;
        await cone.update({
          lines: {
            update: Array.from({ length: count }, (_, index) => ({
              id: index + 1,
              sku: `r${round}_${index}`,
            })),
          },
        });
        return [...sent];
      };
      const count = (statements: string[], start: string): number =>
        statements.filter((sql) => sql.startsWith(start)).length;
      const major = Number(
        (await pool.query("SHOW server_version_num")).rows[0]
          .server_version_num,
      );
      const merges = major >= 170000 ? 1 : 0;

      // The first update also asks for the server's version.
      await update(2);
      const few = await update(2);
      const many = await update(40);
      if (merges) {
        assert.equal(many.length, few.length);
        assert.equal(many.filter((sql) => sql.includes("pg_attribute")).length, 1);
        assert.equal(count(many, "SAVEPOINT"), 1);
      }
      assert.equal(count(many, "MERGE"), merges);

      // A unique value may pass from one row to another only in their order.
      await pool.query("CREATE UNIQUE INDEX lines_sku ON lines (sku)");
      assert.equal(count(await update(3), "MERGE"), 0);
      await pool.query("DROP INDEX lines_sku");
      assert.equal(count(await update(3), "MERGE"), merges);

      await pool.query(`
        CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
        CREATE TRIGGER touch BEFORE UPDATE ON lines FOR EACH ROW EXECUTE FUNCTION touch()`);
      assert.equal(count(await update(3), "MERGE"), 0);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  },
);

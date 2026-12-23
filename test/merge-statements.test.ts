import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool, type PoolClient } from "pg";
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

const typed = (types: Record<string, string>, table: string): Doc => ({
  source_table: table,
  primary_key: "id",
  tenant_field: "tenant_id",
  ...columns(types),
});

test(
  "a MERGE checks the parent that a changed type chooses",
  { skip: PG_URL === "" },
  async () => {
    const schema = `merge_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString: PG_URL, max: 1, options: `-c search_path=${schema}` });
    const sent: string[] = [];
    const client: PoolClient = await pool.connect();
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    Reflect.set(client, "query", (...args: unknown[]) => {
      const [first] = args as [string | { text?: string }];
      sent.push(typeof first === "string" ? first : String(first.text));
      return query(...args);
    });
    client.release();
    const PARTY = { id: "integer", tenant_id: "integer", kind: "string" },
      NOTE = { id: "integer", tenant_id: "integer", parent_id: "integer", type: "string", body: "string" };
    const orders = (thread: boolean) => {
      const note = {
        ...typed(NOTE, "notes"),
        associations: Object.fromEntries(
          ["customer", "vendor", ...(thread ? ["note"] : [])].map((queryable) => [
            queryable,
            {
              queryable,
              owner_key: "parent_id",
              related_key: "id",
              cardinality: "one",
              conditions: [{ left: "type", op: "eq", right: "kind" }],
            },
          ]),
        ),
      };
      return defineRepo(
        Domain.parse({
          schema_version: 1,
          name: "customers",
          source: typed(PARTY, "customers"),
          schemas: {},
          joins: {},
          writes: {
            ...writes("kind"),
            relationships: {
              notes: {
                writable: true,
                ownership: "owned",
                cardinality: "many",
                allowed_ops: ["insert", "update", "delete"],
                parent_key: "id",
                child_key: "parent_id",
                domain: {
                  schema_version: 1,
                  name: "notes",
                  source: note,
                  schemas: {
                    customer: typed(PARTY, "customers"),
                    vendor: typed(PARTY, "vendors"),
                    ...(thread ? { note: typed(PARTY, "notes") } : {}),
                  },
                  joins: {},
                  writes: writes("type", "body"),
                },
              },
            },
          },
        }),
      );
    };
    try {
      const major = Number((await pool.query("SHOW server_version_num")).rows[0].server_version_num);
      const merges = major >= 170000 ? 1 : 0;
      await pool.query(`CREATE SCHEMA ${schema}`);
      for (const [thread, types, merged, answer] of [
        [false, ["gold", "gold", "gold"], merges, "stored"],
        [false, ["gold", "vendor", "gold"], merges, "stored"],
        [false, ["gold", "silver", "gold"], merges, "cardinality_mismatch"],
        [false, ["gold", null, "gold"], merges, "cardinality_mismatch"],
        // CHAR(n) ignores trailing spaces, so that row has a statement of its own.
        [false, ["gold", "gold ", "gold"], 0, "cardinality_mismatch"],
        // A note may be the parent of another note of the same update.
        [true, ["gold", "gold", "gold"], 0, "stored"],
      ] as const) {
        await pool.query(`
          DROP TABLE IF EXISTS customers, vendors, notes;
          CREATE TABLE customers (id int PRIMARY KEY, tenant_id int, kind text);
          CREATE TABLE vendors (id int PRIMARY KEY, tenant_id int, kind text);
          CREATE TABLE notes (id int PRIMARY KEY, tenant_id int, parent_id int, type text, body text, kind text);
          INSERT INTO customers VALUES (1, 7, 'gold'), (2, 8, 'silver');
          INSERT INTO vendors VALUES (1, 7, 'vendor');
          INSERT INTO notes SELECT i, 7, 1, 'old', 'n' FROM generate_series(1, 5) i`);
        const cone = await orders(thread)
          .query(createSession(new PostgreSQLAdapter(pool), { tenant: 7 }))
          .select("kind", "notes.type", "notes.body")
          .findCone(1);
        const stored = async (): Promise<unknown[]> =>
          (await pool.query("SELECT id, type, body FROM notes ORDER BY id")).rows;
        const before = await stored();
        sent.length = 0;
        const update = cone.update({
          notes: {
            update: [...types.map((type, index) => ({ id: index + 1, type })), { id: 4, body: "new" }],
            delete: [{ id: 5 }],
          },
        });
        const label = JSON.stringify([thread, types]);
        if (answer === "stored") {
          await update;
          assert.deepEqual(
            await stored(),
            [...types.map((type, index) => ({ id: index + 1, type, body: "n" })), { id: 4, type: "old", body: "new" }],
            label,
          );
        } else {
          await assert.rejects(update, { code: answer }, label);
          assert.deepEqual(await stored(), before, label);
        }
        assert.equal(sent.filter((sql) => sql.startsWith("MERGE")).length, merged, label);
      }
      // A MERGE that has to wait for a child sees the parent as it is then.
      for (const [change, answer] of [
        ["UPDATE vendors SET kind = 'gone' WHERE id = 1", "cardinality_mismatch"],
        ["DELETE FROM vendors WHERE id = 1", "cardinality_mismatch"],
        ["UPDATE vendors SET kind = 'gone' WHERE id = 2", "stored"],
      ] as const) {
        await pool.query(`
          TRUNCATE customers, vendors, notes;
          INSERT INTO customers VALUES (1, 7, 'gold');
          INSERT INTO vendors VALUES (1, 7, 'vendor'), (2, 7, 'vendor');
          INSERT INTO notes SELECT i, 7, 1, 'old', 'n' FROM generate_series(1, 3) i`);
        const cone = await orders(false)
          .query(createSession(new PostgreSQLAdapter(pool), { tenant: 7 }))
          .select("kind", "notes.type")
          .findCone(1);
        const other = new Client({ connectionString: PG_URL });
        await other.connect();
        try {
          await other.query(`SET search_path TO ${schema}; BEGIN`);
          await other.query("UPDATE notes SET body = 'held' WHERE id = 2");
          sent.length = 0;
          const update = cone.update({
            notes: { update: [1, 2, 3].map((id) => ({ id, type: "vendor" })) },
          });
          update.catch(() => {});
          for (let tries = 0; ; tries += 1) {
            assert.ok(tries < 500, "the update does not wait");
            const { rows } = await other.query(
              "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))) AS waits",
            );
            if (rows[0].waits) break;
            await delay(10);
          }
          await other.query(change);
          await other.query("COMMIT");
          if (answer === "stored") await update;
          else await assert.rejects(update, { code: answer }, change);
        } finally {
          await other.end();
        }
        assert.deepEqual(
          (await pool.query("SELECT type FROM notes")).rows,
          Array(3).fill({ type: answer === "stored" ? "vendor" : "old" }),
          change,
        );
        assert.equal(sent.filter((sql) => sql.startsWith("MERGE")).length, merges, change);
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  },
);

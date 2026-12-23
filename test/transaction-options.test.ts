import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { Domain } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  defineRepo,
  effectiveErrorCode,
  httpStatusForError,
  type Session,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
const TABLES = `
CREATE TABLE orders (id INTEGER PRIMARY KEY, number TEXT);
CREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER, sku TEXT);
INSERT INTO orders VALUES (1, 'n1');
INSERT INTO items VALUES (1, 1, 'a'), (2, 1, 'b');`;

function contract(table: string, types: Record<string, string>) {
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
          { insertable: true, updatable: name !== "id" },
        ]),
      ),
      relationships: {},
    },
  };
}

const document = contract("orders", { id: "integer", number: "string" });
document.writes.relationships = {
  items: {
    writable: true,
    ownership: "owned",
    cardinality: "many",
    allowed_ops: ["insert", "update", "delete"],
    parent_key: "id",
    child_key: "order_id",
    domain: contract("items", {
      id: "integer",
      order_id: "integer",
      sku: "string",
    }),
  },
};
const orders = defineRepo(Domain.parse(document));

const create = (session: Session, id: number) =>
  orders.createCone(session, {
    id,
    number: `n${id}`,
    items: [{ id: id * 10, sku: "new" }],
  });

function sqlite(options = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(TABLES);
  const count = () =>
    Number(db.prepare("SELECT count(*) AS n FROM orders").get()!.n);
  return { db, count, adapter: new SQLiteAdapter(db, options) };
}

async function onPostgres(
  run: (
    session: Session,
    count: () => Promise<number>,
    pool: Pool,
  ) => Promise<void>,
): Promise<void> {
  const schema = `options_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new Pool({
    connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
    max: 2,
  });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(TABLES);
    await run(
      createSession(new PostgreSQLAdapter(pool), { unscoped: true }),
      async () =>
        Number((await pool.query("SELECT count(*) AS n FROM orders")).rows[0].n),
      pool,
    );
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
}

const refusal = (code: string, status: number, text: RegExp) => (error: unknown) => {
  assert.equal(effectiveErrorCode(error), code, String(error));
  assert.equal(httpStatusForError(error), status);
  assert.match(String(error), text);
  return true;
};

void test("a transaction refuses an option that it does not know, before it begins", async () => {
  const { db, adapter } = sqlite();
  db.close();
  const session = createSession(adapter, { unscoped: true });
  for (const [options, text] of [
    [{ readonly: true }, /not readonly/],
    [{ timeout: 5 }, /not timeout/],
    [{ isolation: undefined }, /not isolation/],
    [{ readOnly: "yes" }, /readOnly must be/],
    [{ timeoutMs: 0 }, /timeoutMs must be/],
    [{ timeoutMs: 60_001 }, /timeoutMs must be/],
    [{ timeoutMs: "5" }, /timeoutMs must be/],
    [[], /must be an object/],
    [5, /must be an object/],
  ] as [object, RegExp][]) {
    await assert.rejects(
      session.transaction(async () => assert.fail("it began"), options),
      refusal("repo_invalid_argument", 400, text),
      JSON.stringify(options),
    );
  }
});

void test("an adapter that cannot enforce readOnly or timeoutMs refuses them, before it begins", async () => {
  const { adapter, count } = sqlite();
  const session = createSession(adapter, { unscoped: true });
  for (const options of [
    { readOnly: true },
    { timeoutMs: 1000 },
    { readOnly: true, timeoutMs: 1000 },
  ]) {
    await assert.rejects(
      session.transaction((tx) => create(tx, 2), options),
      (error) => effectiveErrorCode(error) === "unsupported_feature",
    );
  }
  assert.equal(count(), 1);
  await session.transaction((tx) => create(tx, 2), {
    readOnly: false,
    timeoutMs: undefined,
  } as object);
  assert.equal(count(), 2);
});

void test("a transaction inside another takes no options", async () => {
  const { adapter, count } = sqlite();
  const session = createSession(adapter, { unscoped: true });
  await session.transaction(async (tx) => {
    for (const options of [
      { readOnly: true },
      { timeoutMs: 5 },
      { signal: new AbortController().signal },
      { dbContext: {} },
    ]) {
      await assert.rejects(
        tx.transaction(async () => assert.fail("it began"), options as object),
        refusal("repo_invalid_argument", 400, /already in a transaction/),
      );
    }
    await tx.transaction((inner) => create(inner, 2), {});
  });
  assert.equal(count(), 2);
});

void test("a read-only transaction with a deadline (SQLite snapshots)", async () => {
  const { adapter, count } = sqlite({ snapshotDeadlines: true });
  const session = createSession(adapter, { unscoped: true });
  const settings = { readOnly: true, timeoutMs: 5000 };
  const row = await session.transaction(
    (tx) => orders.query(tx).select("number", "items.sku").findRow(1),
    settings,
  );
  assert.deepEqual(
    (row.items as { sku: string }[]).map(({ sku }) => sku),
    ["a", "b"],
  );
  await assert.rejects(session.transaction((tx) => create(tx, 2), settings));
  await assert.rejects(
    session.transaction(async (tx) => {
      const cone = await orders.query(tx).select("number").findCone(1);
      return cone.update({ number: "changed" });
    }, settings),
  );
  await assert.rejects(
    session.transaction(
      async (tx) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return orders.query(tx).findRow(1);
      },
      { readOnly: true, timeoutMs: 10 },
    ),
    (error) => effectiveErrorCode(error) === "query_timeout",
  );
  assert.equal(count(), 1);
  assert.equal(
    (await orders.query(session).select("number").findRow(1)).number,
    "n1",
  );
});

void test(
  "readOnly and timeoutMs hold for every statement of a transaction (PostgreSQL)",
  { skip: !PG_URL },
  async () => {
    await onPostgres(async (session, count, pool) => {
      const read = (tx: Session) =>
        orders.query(tx).select("number", "items.sku").findCone(1);
      assert.equal(
        (await session.transaction(read, { readOnly: true })).data().number,
        "n1",
      );
      for (const write of [
        (tx: Session) => create(tx, 2),
        async (tx: Session) => (await read(tx)).update({ number: "changed" }),
        async (tx: Session) =>
          (await read(tx)).update({
            items: { update: [{ id: 1, sku: "x" }, { id: 2, sku: "y" }] },
          }),
      ]) {
        await assert.rejects(session.transaction(write, { readOnly: true }));
      }
      assert.equal(await count(), 1);
      assert.deepEqual(
        (await read(session)).data(),
        (await session.transaction(read, { readOnly: true, timeoutMs: 5000 })).data(),
      );

      // A deadline that is long enough changes nothing, several rows in one statement included.
      const cone = await session.transaction(
        async (tx) => {
          await create(tx, 2);
          return (await read(tx)).update({
            number: "n1b",
            items: { update: [{ id: 1, sku: "x" }, { id: 2, sku: "y" }] },
          });
        },
        { timeoutMs: 5000 },
      );
      assert.deepEqual(
        (cone.data().items as { sku: string }[]).map(({ sku }) => sku),
        ["x", "y"],
      );
      assert.equal(await count(), 2);

      // A statement that waits longer than the deadline ends the transaction, while
      // the other connection still holds the row.
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("UPDATE orders SET number = 'held' WHERE id = 1");
        await assert.rejects(
          session.transaction(
            async (tx) => {
              await create(tx, 3);
              return (await read(tx)).update({ number: "late" });
            },
            { timeoutMs: 100 },
          ),
          (error) => {
            assert.equal(effectiveErrorCode(error), "query_timeout");
            assert.equal(httpStatusForError(error), 504);
            return true;
          },
        );
        await holder.query("COMMIT");
      } finally {
        holder.release();
      }
      assert.equal(await count(), 2);
      assert.equal((await read(session)).data().number, "held");
    });
  },
);

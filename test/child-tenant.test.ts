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

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { Domain, Expr, type Adapter } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  REPO_ERROR_CODES,
  createSession,
  defineRepo,
  effectiveErrorCode,
  httpStatusForError,
  isRepoError,
  type Session,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
type Doc = Record<string, any>;
type Rows = Record<string, unknown>[];

const TABLES = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, tenant_id INTEGER, name TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER, number TEXT, status TEXT, customer_id INTEGER);
CREATE TABLE items (id INTEGER PRIMARY KEY, tenant_id INTEGER, order_number TEXT, order_id INTEGER, sku TEXT UNIQUE, customer_id INTEGER);
CREATE TABLE notes (id INTEGER PRIMARY KEY, item_id INTEGER, body TEXT);
CREATE TABLE marks (id INTEGER PRIMARY KEY, tenant_id INTEGER, note_id INTEGER, label TEXT);
CREATE TABLE stamps (id INTEGER PRIMARY KEY, mark_id INTEGER, ink TEXT);
INSERT INTO customers VALUES (1, 7, 'Ada'), (2, 8, 'Far');
INSERT INTO orders VALUES (1, 7, 'n1', 'open', 1), (2, 7, 'n2', 'open', 1), (3, 7, 'n3', 'done', 1), (4, 8, 'n4', 'far', 2);
INSERT INTO items VALUES (1, 7, 'n1', 1, 'a', 1), (2, 7, 'n1', 1, 'b', 2), (3, 7, 'n1', 1, 'fee', 1), (4, 7, 'n2', 2, 'c', 1), (5, 8, 'n4', 4, 'd', 2);
INSERT INTO notes VALUES (1, 1, 'own a'), (2, 2, 'own b'), (3, 4, 'own c'), (4, 5, 'far d');
INSERT INTO marks VALUES (1, 7, 1, 'own'), (2, 8, 1, 'far'), (3, 8, 4, 'far');
INSERT INTO stamps VALUES (1, 1, 'own'), (2, 2, 'far'), (3, 3, 'far');`;

/** A domain of integer keys and text columns; every column but the id is updatable. */
function contract(table: string, integers: string[], texts: string[]): Doc {
  const columns = [
    ...integers.map((name) => [name, { type: "integer" }]),
    ...texts.map((name) => [name, { type: "string" }]),
  ];
  return {
    schema_version: 1,
    name: table,
    source: {
      source_table: table,
      primary_key: "id",
      fields: [...integers, ...texts],
      columns: Object.fromEntries(columns),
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
        [...integers, ...texts].map((name) => [
          name,
          { insertable: true, ...(name === "id" ? {} : { updatable: true }) },
        ]),
      ),
      relationships: {},
    },
  };
}

function withTenant(domain: Doc): Doc {
  domain.source.tenant_field = "tenant_id";
  domain.writes.scope = { tenant: { required: true, field: "tenant_id" } };
  return domain;
}

/** Removes the tenant column, and says that all tenants share the table if `shared` is set. */
function withoutTenant(domain: Doc, shared: boolean): Doc {
  delete domain.source.tenant_field;
  delete domain.writes.scope;
  if (shared) domain.writes.scope = { shared: true };
  return domain;
}

function own(parent: Doc, name: string, childKey: string, child: Doc): Doc {
  return (parent.writes.relationships[name] = {
    writable: true,
    ownership: "owned",
    cardinality: "many",
    allowed_ops: ["insert", "update", "delete"],
    parent_key: "id",
    child_key: childKey,
    domain: child,
  });
}

function customerAssociation(domain: Doc): void {
  domain.source.associations.customer = {
    queryable: "customers",
    owner_key: "customer_id",
    related_key: "id",
    cardinality: "one",
  };
  domain.schemas.customers = {
    source_table: "customers",
    primary_key: "id",
    tenant_field: "tenant_id",
    fields: ["id", "tenant_id", "name"],
    columns: {
      id: { type: "integer" },
      tenant_id: { type: "integer" },
      name: { type: "string" },
    },
  };
  domain.joins.customer = { type: "left" };
}

/** Orders with a tenant column, items and notes without one, marks with one, stamps without one. */
function ordersContract(): Doc {
  const orders = withTenant(
    contract(
      "orders",
      ["id", "tenant_id", "customer_id"],
      ["number", "status"],
    ),
  );
  orders.writes.row_revision = { columns: ["status"] };
  const items = contract(
    "items",
    ["id", "order_id", "customer_id"],
    ["order_number", "sku"],
  );
  items.writes.row_revision = { columns: ["sku"] };
  const notes = contract("notes", ["id", "item_id"], ["body"]);
  const marks = withTenant(
    contract("marks", ["id", "tenant_id", "note_id"], ["label"]),
  );
  own(marks, "stamps", "mark_id", contract("stamps", ["id", "mark_id"], ["ink"]));
  own(notes, "marks", "note_id", marks);
  own(items, "notes", "item_id", notes);
  own(orders, "items", "order_id", items);
  orders.source.associations.items = {
    queryable: "items",
    owner_key: "id",
    related_key: "order_id",
    cardinality: "many",
  };
  orders.schemas.items = structuredClone(items.source);
  orders.joins.items = { type: "left" };
  customerAssociation(orders);
  customerAssociation(items);
  return orders;
}

const relationship = (domain: Doc, name = "items"): Doc =>
  domain.writes.relationships[name];
const child = (domain: Doc, name = "items"): Doc =>
  relationship(domain, name).domain;
const repoOf = (domain: Doc) => defineRepo(Domain.parse(structuredClone(domain)));

/** Every row as number, sku, body, label or ink, with its children in brackets. */
function outline(rows: unknown): string {
  return (rows as Rows)
    .map((row) => {
      const name = ["number", "sku", "body", "label", "ink"].find(
        (field) => row[field] !== undefined,
      );
      const children = ["items", "notes", "marks", "stamps"]
        .filter((relation) => Array.isArray(row[relation]))
        .map((relation) => `[${outline(row[relation])}]`);
      return `${name ? String(row[name]) : ""}${children.join("")}`;
    })
    .join(" ");
}

const missingTenant =
  (relation: string) =>
  (error: unknown): boolean => {
    assert.ok(isRepoError(error, "missing_tenant_scope"), String(error));
    assert.equal(error.details?.relation, relation);
    assert.equal(httpStatusForError(error), 403);
    return true;
  };
const code =
  (expected: string) =>
  (error: unknown): boolean => {
    assert.equal(effectiveErrorCode(error), expected, String(error));
    return true;
  };

/** An adapter that sends nothing, to prove that a refusal comes before the first statement. */
function closed(): Adapter {
  const db = new DatabaseSync(":memory:");
  const adapter = new SQLiteAdapter(db);
  db.close();
  return adapter;
}

interface Backend {
  readonly adapter: Adapter;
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
      all: async (sql) => db.prepare(sql).all(),
    });
  });
  void test(`${name} (PostgreSQL)`, { skip: !PG_URL }, async () => {
    const schema = `tenant_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

void test("a session with a tenant refuses a domain without a tenant column before the first statement", async () => {
  const session = createSession(closed(), { tenant: 7 });
  for (const shared of [false, true]) {
    const orders = repoOf(withoutTenant(ordersContract(), shared));
    const query = () => orders.query(session);
    const reads: Record<string, () => unknown> = {
      rows: () => query().rows(),
      row: () => query().row(),
      findRow: () => query().findRow(1),
      cones: () => query().cones(),
      cone: () => query().cone(),
      findCone: () => query().findCone(1),
      count: () => query().selectExpr(Expr.count().as("n")).rows(),
      grouped: () => query().groupBy("status").rows(),
      distinct: () => query().select("status").distinct().rows(),
      exists: () => query().whereExists("items").rows(),
      "to-one": () => query().select("customer.name").rows(),
      collection: () => query().select("items.sku").rows(),
      engine: async () => session.engine(orders.domain),
      readEngine: async () => session.readEngine(orders.domain),
    };
    for (const [name, read] of Object.entries(reads)) {
      await assert.rejects(
        async () => read(),
        missingTenant("orders"),
        `${name}, shared ${shared}`,
      );
    }
    // Without the mark nothing is written; with it, nothing that cannot be read back.
    for (const fields of shared
      ? [["customer.name"], ["items.sku"]]
      : [["number"]]) {
      await assert.rejects(
        orders.createCone(session, { id: 9, number: "n9" }, fields),
        missingTenant("orders"),
      );
    }
  }
});

onEachBackend(
  "an unscoped session reads and writes a domain without a tenant column",
  async ({ adapter, all }) => {
    const orders = repoOf(withoutTenant(ordersContract(), false));
    for (const [index, options] of [
      { unscoped: true },
      { tenant: 7, unscoped: true },
    ].entries()) {
      const session = createSession(adapter, options);
      assert.equal((await orders.query(session).rows()).length, 4);
      const cone = await orders
        .query(session)
        .select("status", "items.sku")
        .findCone(4);
      await cone.update({
        status: `seen ${index}`,
        items: { create: [{ id: 90 + index, sku: `new ${index}` }] },
      });
    }
    assert.deepEqual(
      (await all("SELECT id FROM items WHERE order_id = 4 ORDER BY id")).map(
        (row) => row.id,
      ),
      [5, 90, 91],
    );
  },
);

const DEEP = [
  "number",
  "items.sku",
  "items.notes.body",
  "items.notes.marks.label",
  "items.notes.marks.stamps.ink",
];

onEachBackend(
  "a session with a tenant reads the children that its own rows hold, at any depth",
  async ({ adapter }) => {
    const orders = repoOf(ordersContract());
    const from = (session: Session) =>
      orders.query(session).select(...DEEP).orderBy("id");
    const mine = createSession(adapter, { tenant: 7 });
    const query = from(mine);
    const first = "n1[a[own a[own[own]]] b[own b[]] fee[]]";
    const second = "n2[c[own c[]]]";
    for (const [name, read, want] of [
      ["all", query, `${first} ${second} n3[]`],
      [
        "other tenant",
        from(createSession(adapter, { tenant: 8 })),
        "n4[d[far d[far[far]]]]",
      ],
      ["first page", query.limit(1), first],
      ["second page", query.limit(1).offset(1), second],
      ["page after the last row", query.limit(5).offset(3), ""],
      ["key of another tenant", query.where(Expr.eq("id", 4)), ""],
      ["filter on the child", query.where(Expr.eq("items.sku", "c")), second],
      [
        "filter on another tenant's child",
        query.where(Expr.eq("items.sku", "d")),
        "",
      ],
      [
        "filter on both tenants' children",
        query.where(Expr.in("items.sku", "c", "d")),
        second,
      ],
      ["child exists", query.whereExists("items", Expr.eq("sku", "c")), second],
      [
        "another tenant's child exists",
        query.whereExists("items", Expr.eq("sku", "d")),
        "",
      ],
    ] as const) {
      assert.equal(outline(await read.rows()), want, name);
    }

    // No other output stands in for the key that finds the children.
    const chosen = await orders
      .query(mine)
      .select("items.sku")
      .selectExpr(Expr.literal(4).as("id"))
      .rows();
    assert.ok(!outline(chosen).includes("d"), outline(chosen));

    // A to-one relation of a held child is limited to the tenant by its own column.
    for (const rows of [
      await orders.query(mine).select("items.customer.name").findRow(1),
      (await orders.query(mine).select("items.customer.name").findCone(1)).data(),
    ]) {
      assert.deepEqual(
        (rows.items as Doc[]).map((item) => item.customer?.name ?? null),
        ["Ada", null, "Ada"],
      );
    }

    for (const [name, domain] of [
      ["items", child(ordersContract())],
      ["stamps", contract("stamps", ["id", "mark_id"], ["ink"])],
    ] as const) {
      await assert.rejects(
        repoOf(domain).query(mine).rows(),
        missingTenant(name),
        `${name} on its own`,
      );
    }
  },
);

onEachBackend(
  "a session with a tenant writes the children that its own rows hold",
  async ({ adapter, all }) => {
    const orders = repoOf(ordersContract());
    const session = createSession(adapter, { tenant: 7 });
    await assert.rejects(
      orders.query(session).select("items.sku").findCone(4),
      code(REPO_ERROR_CODES.RECORD_NOT_FOUND),
    );
    const cone = await orders
      .query(session)
      .select("number", "items.sku", "items.notes.body")
      .findCone(1);
    const plan = cone.prepareUpdate({
      items: {
        create: [
          { id: 60, sku: "x" },
          { id: 61, sku: "y" },
        ],
        update: [{ id: 1, sku: "a2" }],
        delete: [{ id: 3 }],
      },
    });
    assert.deepEqual(
      (await plan.preview()).statements.map(({ kind }) => kind),
      ["anchor", "insert", "insert", "update", "delete"],
    );
    assert.equal(
      outline([(await plan.execute()).data()]),
      "n1[a2[own a] b[own b] x[] y[]]",
    );
    // Held children without collections of their own still go in one MERGE.
    const flat = ordersContract();
    child(flat).writes.relationships = {};
    const several = (
      await repoOf(flat).query(session).select("items.sku").findCone(3)
    ).prepareUpdate({
      items: {
        create: [
          { id: 64, sku: "v" },
          { id: 65, sku: "w" },
        ],
      },
    });
    assert.deepEqual(
      (await several.preview()).statements.map(({ kind }) => kind),
      adapter instanceof PostgreSQLAdapter
        ? ["anchor", "merge"]
        : ["anchor", "insert", "insert"],
    );
    assert.equal(outline([(await several.execute()).data()]), "[v w]");
    // Another tenant's child is not one of the cone's, and a new row cannot take its key.
    await assert.rejects(
      cone.update({ items: { update: [{ id: 5, sku: "taken" }] } }),
      code(REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY),
    );
    await assert.rejects(
      cone.update({ items: { create: [{ id: 62, sku: "z", order_id: 4 }] } }),
      code(REPO_ERROR_CODES.PARENT_REASSIGNMENT_FORBIDDEN),
    );
    const created = await orders.createCone(
      session,
      {
        id: 20,
        number: "n20",
        items: [
          { id: 70, sku: "p", order_id: 4 },
          { id: 71, sku: "q" },
        ],
      },
      ["number", "items.sku"],
    );
    assert.equal(outline([created.data()]), "n20[p q]");
    assert.deepEqual(
      (
        await all(
          "SELECT i.id, i.sku, o.tenant_id FROM items i JOIN orders o ON o.id = i.order_id WHERE i.id >= 5 ORDER BY i.id",
        )
      ).map((row) => Object.values(row).join(" ")),
      ["5 d 8", "60 x 7", "61 y 7", "64 v 7", "65 w 7", "70 p 7", "71 q 7"],
    );
  },
);

onEachBackend(
  "children are not written by a parent key that the parent has lost",
  async ({ adapter, all }) => {
    const domain = ordersContract();
    Object.assign(relationship(domain), {
      parent_key: "number",
      child_key: "order_number",
    });
    Object.assign(domain.source.associations.items, {
      owner_key: "number",
      related_key: "order_number",
    });
    domain.writes.operations.upsert = {
      enabled: true,
      conflict_targets: [["number"]],
    };
    const orders = repoOf(domain);
    const session = createSession(adapter, { tenant: 7 });
    const load = () =>
      orders.query(session).select("number", "status", "items.sku").findCone(2);
    assert.equal(outline([(await load()).data()]), "n2[c]");
    const created = await orders.createCone(
      session,
      { id: 21, number: "n21", items: [{ id: 80, sku: "k" }] },
      ["number", "items.sku"],
    );
    assert.equal(outline([created.data()]), "n21[k]");

    const cone = await load();
    await all("UPDATE orders SET number = 'moved' WHERE id = 2");
    await all("UPDATE orders SET number = 'n2' WHERE id = 4");
    for (const change of [{}, { status: "changed" }]) {
      await assert.rejects(
        cone.update({ ...change, items: { create: [{ id: 81, sku: "late" }] } }),
      );
    }
    assert.deepEqual(await all("SELECT id FROM items WHERE id = 81"), []);
    assert.deepEqual(
      (await all("SELECT status FROM orders WHERE id = 2")).map((r) => r.status),
      ["open"],
    );
  },
);

void test("a session with a tenant refuses children that its rows do not hold before the first statement", async () => {
  const session = createSession(closed(), { tenant: 7 });
  const keyed = (domain: Doc): void => {
    Object.assign(relationship(domain), {
      parent_key: "number",
      child_key: "order_number",
    });
    Object.assign(domain.source.associations.items, {
      owner_key: "number",
      related_key: "order_number",
    });
  };
  const cases: [string, string | undefined, (domain: Doc) => void, string?][] = [
    ["held", undefined, () => {}],
    [
      "held, without an association",
      undefined,
      (domain) => {
        delete domain.source.associations.items;
        delete domain.joins.items;
      },
    ],
    [
      "held by a declared unique key",
      undefined,
      (domain) => {
        keyed(domain);
        domain.writes.operations.upsert = {
          enabled: true,
          conflict_targets: [["number"]],
        };
      },
    ],
    [
      "held and marked",
      undefined,
      (domain) => void withoutTenant(child(domain), true),
    ],
    ["no ownership", "items", (d) => delete relationship(d).ownership],
    [
      "shared reference",
      "items",
      (d) => (relationship(d).ownership = "shared_reference"),
    ],
    ["join only", "items", (d) => (relationship(d).ownership = "join_only")],
    ["no declared child key", "items", (d) => delete relationship(d).child_key],
    [
      "another child key",
      "items",
      (d) => (d.source.associations.items.related_key = "customer_id"),
    ],
    [
      "another parent key",
      "items",
      (d) => (d.source.associations.items.owner_key = "customer_id"),
    ],
    ["parent key of several rows", "items", keyed],
    [
      "below a marked parent",
      "notes",
      (domain) => void withoutTenant(child(domain), true),
      "items.notes.body",
    ],
    [
      "below a child that is not owned",
      "notes",
      (domain) => (relationship(child(domain), "notes").ownership = "join_only"),
      "items.notes.body",
    ],
    [
      "below an unlimited root",
      "orders",
      (domain) => void withoutTenant(domain, false),
    ],
    [
      "below a marked root",
      "orders",
      (domain) => void withoutTenant(domain, true),
    ],
  ];
  for (const [name, relation, change, field = "items.sku"] of cases) {
    const domain = ordersContract();
    change(domain);
    const repo = repoOf(domain);
    for (const read of [
      () => repo.query(session).select("number", field).rows(),
      () => repo.query(session).select("number", field).findCone(1),
      () =>
        repo.createCone(session, { id: 9, number: "n" }, ["number", field]),
    ]) {
      await assert.rejects(
        read,
        relation === undefined
          ? (error: unknown) =>
              effectiveErrorCode(error) !== "missing_tenant_scope"
          : missingTenant(relation),
        name,
      );
    }
    if (relation !== "items") continue;
    await assert.rejects(
      repo.createCone(
        session,
        { id: 9, number: "n", items: [{ id: 99, sku: "s" }] },
        ["number"],
      ),
      missingTenant("items"),
      `${name}, written`,
    );
  }
});

void test("a held child whose table has a tenant column in another part of its domain is not written", async () => {
  const session = createSession(closed(), { tenant: 7 });
  const document = ordersContract();
  child(document).schemas.siblings = {
    ...structuredClone(document.schemas.customers),
    source_table: "items",
  };
  const parent = { id: 9, number: "n" };
  await assert.rejects(
    repoOf(document).createCone(
      session,
      { ...parent, items: [{ id: 99, sku: "s" }] },
      ["number"],
    ),
    (error) => {
      missingTenant("items")(error);
      assert.match(
        String(error),
        /tenant column of items in schemas\.siblings\.tenant_field.*declare source\.tenant_field/,
      );
      return true;
    },
  );
});

onEachBackend(
  "a session with a tenant writes a table that all tenants share",
  async ({ adapter, all }) => {
    const session = createSession(adapter, { tenant: 7 });
    const revised = await repoOf(
      withoutTenant(ordersContract(), true),
    ).createCone(session, { id: 50, number: "n50" }, ["number", "status"]);
    assert.deepEqual(
      { ...revised.data(), id: Number(revised.data().id) },
      { id: 50, number: "n50", status: null },
    );
    assert.equal(revised.rowRevision, "");
    assert.throws(
      () => revised.prepareUpdate({ status: "open" }),
      code(REPO_ERROR_CODES.ROW_REVISION_REQUIRED),
    );

    const plain = withoutTenant(ordersContract(), true);
    delete plain.writes.row_revision;
    const cone = await repoOf(plain).createCone(
      session,
      { id: 51, number: "n51" },
      ["number", "status"],
    );
    assert.equal((await cone.update({ status: "open" })).data().status, "open");
    assert.deepEqual(
      (
        await all("SELECT status FROM orders WHERE id = 51 AND tenant_id IS NULL")
      ).map((row) => row.status),
      ["open"],
    );

    // A child below the shared root still needs its own column or mark.
    const nested = {
      id: 52,
      number: "n52",
      items: [{ id: 95, sku: "nested" }],
    };
    await assert.rejects(
      repoOf(plain).createCone(session, nested, ["number"]),
      missingTenant("items"),
    );
    assert.deepEqual(await all("SELECT id FROM orders WHERE id = 52"), []);
    withoutTenant(child(plain), true);
    await repoOf(plain).createCone(session, nested, ["number"]);
    assert.equal((await all("SELECT id FROM items WHERE id = 95")).length, 1);
  },
);

onEachBackend(
  "held children built in code keep their rules and required conditions",
  async ({ adapter, all }) => {
    // PostgreSQL checks rules on stored rows only in a serializable transaction.
    const ruled = adapter instanceof SQLiteAdapter;
    const rules = {
      schema: "selecto.data_rules.v1",
      definitions: { present: { version: 1, test: { op: "text.nonblank" } } },
      normalizers: {},
      bindings: {
        sku: {
          subject: { scope: "candidate", path: ["sku"] },
          rule: { id: "present", version: 1 },
        },
      },
    };
    const items = new Domain({
      name: "items",
      table: "items",
      primaryKey: "id",
      fields: { id: "integer", order_id: "integer", sku: "string" },
      requiredPredicate: Expr.neq("sku", "hidden"),
      writes: {
        operations: { insert: { enabled: true } },
        fields: {
          id: { insertable: true },
          order_id: { insertable: true },
          sku: { insertable: true },
        },
      },
      ...(ruled ? { rules } : {}),
    });
    const domain = ordersContract();
    const orders = defineRepo(Domain.parse(domain), {
      childDomains: { items },
    });
    const session = createSession(adapter, { tenant: 7 });
    const cone = await orders
      .query(session)
      .select("number", "items.sku")
      .findCone(2);
    assert.equal(
      outline([
        (await cone.update({ items: { create: [{ id: 60, sku: "ok" }] } })).data(),
      ]),
      "n2[c ok]",
    );
    if (ruled) {
      await assert.rejects(
        cone.update({ items: { create: [{ id: 61, sku: " " }] } }),
        code("data_rule_failed"),
      );
    }
    await assert.rejects(
      cone.update({ items: { create: [{ id: 61, sku: "hidden" }] } }),
      code("query_rule_violation"),
    );
    assert.deepEqual(await all("SELECT id FROM items WHERE id = 61"), []);
  },
);

onEachBackend(
  "a created cone updates its root and children in one transaction",
  async ({ adapter, all }) => {
    const cone = await repoOf(ordersContract()).createCone(
      createSession(adapter, { tenant: 7 }),
      { id: 30, number: "n30", status: "new" },
      ["status", "items.sku"],
    );
    assert.equal(cone.session.inTransaction, false);
    await assert.rejects(
      cone.update({ status: "changed", items: { create: [{ id: 63, sku: "d" }] } }),
      code("database_unique_violation"),
    );
    assert.deepEqual(
      (await all("SELECT status FROM orders WHERE id = 30")).map((r) => r.status),
      ["new"],
    );
  },
);

onEachBackend(
  "compared fields limit children below a parent without a tenant column",
  async ({ adapter }) => {
    const document = ordersContract();
    const items = child(document);
    items.source.associations.notes = {
      queryable: "notes",
      owner_key: "id",
      related_key: "item_id",
      cardinality: "many",
      conditions: [{ left: "id", op: "eq", right: "id" }],
    };
    items.schemas.notes = structuredClone(child(items, "notes").source);
    const query = repoOf(document)
      .query(createSession(adapter, { tenant: 7 }))
      .select("number", "items.sku", "items.notes.body")
      .orderBy("id");
    const want = "n1[a[own a] b[own b] fee[]] n2[c[]] n3[]";
    assert.equal(outline(await query.rows()), want);
    assert.equal(
      outline((await query.cones()).map((cone) => cone.data())),
      want,
    );
  },
);

void test("a session's transaction has the session's tenant and no other", async () => {
  const session = createSession(closed(), { tenant: 7 });
  for (const tenant of [7, 8, undefined]) {
    await assert.rejects(
      session.transaction(async () => assert.fail(), { tenant } as object),
      code("repo_invalid_argument"),
    );
  }
});

void test(
  "writes work under a tenant binding with the session's own tenant only (PostgreSQL)",
  { skip: !PG_URL },
  async () => {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const schema = `bound_${suffix}`;
    const role = `linear_ts_bound_${suffix}`;
    const pool = new Pool({
      connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
      max: 2,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(TABLES);
      await pool.query(`CREATE ROLE ${role} NOLOGIN`);
      await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await pool.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      const version = await pool.query("SHOW server_version_num");
      const merges = Number(version.rows[0].server_version_num) >= 170000;
      const adapter = new PostgreSQLAdapter(pool, {
        allowedRoles: [role],
        allowedSettings: ["app.tenant_id"],
        dbContext: "required",
        tenantBinding: { setting: "app.tenant_id" },
      });
      const under = <T>(tenant: string, work: () => Promise<T>): Promise<T> =>
        adapter.withDBContext(
          { role, settings: { "app.tenant_id": tenant } },
          work,
        );
      const document = ordersContract();
      // Items without relationships of their own may go in one MERGE.
      child(document).writes.relationships = {};
      const orders = repoOf(document);
      const mine = createSession(adapter, { tenant: 7 });
      const load = () =>
        orders.query(mine).select("status", "items.sku", "items.order_number").findCone(1);
      const stored = async () =>
        JSON.stringify([
          (await pool.query("SELECT * FROM orders ORDER BY id")).rows,
          (await pool.query("SELECT * FROM items ORDER BY id")).rows,
        ]);
      const root = { status: "paid" };
      const children = {
        items: {
          update: [
            { id: 1, order_number: "x1" },
            { id: 2, order_number: "x2" },
          ],
        },
      };
      const cone = await under("7", load);
      const before = await stored();

      for (const [context, options] of [
        ["7", { tenant: 8 }],
        ["7", { unscoped: true }],
        ["7", { tenant: 7, unscoped: true }],
        ["8", { tenant: 7 }],
      ] as const) {
        const other = createSession(adapter, options);
        const label = `context ${context}, ${JSON.stringify(options)}`;
        for (const write of [
          () => cone.inSession(other).update(root),
          () => cone.inSession(other).update(children),
          () => cone.inSession(other).prepareUpdate(children).preview(),
          () => orders.createCone(other, { id: 9, number: "n9" }),
          () => other.transaction(async () => assert.fail("it began")),
        ] as (() => Promise<unknown>)[]) {
          await assert.rejects(
            under(context, write),
            code("db_context_tenant_mismatch"),
            label,
          );
        }
        assert.equal(await stored(), before, label);
      }
      // Without a context nothing is sent either.
      await assert.rejects(cone.update(root), code("db_context_required"));

      await under("7", async () => {
        assert.equal((await cone.update(root)).data().status, "paid");
        const plan = (await load()).prepareUpdate(children);
        assert.equal(
          (await plan.preview()).statements.map(({ kind }) => kind).join(),
          merges ? "anchor,merge" : "anchor,update,update",
        );
        assert.deepEqual(
          ((await plan.execute()).data().items as Rows).map(
            (item) => item.order_number,
          ),
          ["x1", "x2", "n1"],
        );
        const created = await orders.createCone(
          mine,
          { id: 9, number: "n9", items: [{ id: 90, sku: "new" }] },
          ["number", "items.sku"],
        );
        assert.equal(outline([created.data()]), "n9[new]");
        // A refused child still names its row, and nothing of the update stays.
        const current = await load();
        await assert.rejects(
          current.update({
            status: "late",
            items: {
              update: [
                { id: 1, sku: "a3" },
                { id: 2, sku: "new" },
              ],
            },
          }),
          code("database_unique_violation"),
        );
        await mine.transaction(async (tx) => {
          const again = await orders
            .query(tx)
            .select("status", "items.sku")
            .findCone(1);
          assert.equal(outline([again.data()]), "[a b fee]");
          await again.update({ status: "done" });
        });
        assert.equal((await load()).data().status, "done");
      });
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.query(`DROP ROLE IF EXISTS ${role}`);
      await pool.end();
    }
  },
);

void test("a session refuses a context that it cannot use", () => {
  for (const context of [
    { locale: "de" },
    { tenant: 7 },
    { actor_id: "" },
    { actor_id: " " },
    { user_id: 1.5 },
    { user_id: null },
    { user_id: { id: 1 } },
    [1],
    "actor",
  ] as object[]) {
    assert.throws(
      () => createSession(closed(), { tenant: 7, context }),
      code("repo_invalid_argument"),
      JSON.stringify(context),
    );
  }
  const session = createSession(closed(), {
    tenant: 7,
    context: { actor_id: 5n, user_id: undefined } as object,
  });
  assert.deepEqual(session.context, { actor_id: 5n });
});

onEachBackend(
  "host-bound fields of the root and of children come from the session's context",
  async ({ adapter, all }) => {
    const document = ordersContract();
    document.writes.host_bound_fields = {
      customer_id: { mode: "created_by", source: ["context", "user_id"] },
    };
    const items = child(document);
    items.writes.host_bound_fields = {
      customer_id: { mode: "modified_by", source: ["context", "actor_id"] },
    };
    items.writes.relationships = {};
    // The column holds an actor here, not a customer.
    for (const domain of [document, items]) {
      delete domain.source.associations.customer;
      delete domain.joins.customer;
    }
    const orders = repoOf(document);
    const as = (actor: number | string) =>
      createSession(adapter, {
        tenant: 7,
        context: { user_id: 41, actor_id: actor },
      });
    const actors = async () =>
      (
        await all("SELECT id, customer_id FROM items WHERE order_id = 9 ORDER BY id")
      ).map((row) => `${String(row.id)}:${String(row.customer_id)}`);

    const session = as(42);
    const cone = await orders.createCone(
      session,
      {
        id: 9,
        number: "n9",
        items: [
          { id: 90, order_number: "x" },
          { id: 91, order_number: "x" },
        ],
      },
      ["status", "items.order_number"],
    );
    assert.equal(
      Number((await all("SELECT customer_id FROM orders WHERE id = 9"))[0]!.customer_id),
      41,
    );
    assert.deepEqual(await actors(), ["90:42", "91:42"]);

    const later = as(43);
    await later.transaction((tx) =>
      cone.inSession(tx).update({
        status: "seen",
        items: {
          update: [
            { id: 90, order_number: "y" },
            { id: 91, order_number: "y" },
          ],
        },
      }),
    );
    assert.deepEqual(await actors(), ["90:43", "91:43"]);
    await assert.rejects(
      orders.createCone(session, { id: 10, customer_id: 1 }),
      code("host_bound_field"),
    );
  },
);

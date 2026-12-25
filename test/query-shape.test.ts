import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  Domain,
  Engine,
  Expr,
  type AssociationInput,
  type DomainInput,
} from "@selecto/typescript";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  REPO_ERROR_CODES,
  RepoError,
  createSession,
  defineRepo,
} from "../src/index.js";
import { readOnlyDomain } from "../src/session.js";

const ITEM: Record<string, unknown> = {
  schema_version: 1,
  name: "items",
  source: {
    source_table: "items",
    primary_key: "id",
    fields: ["id", "order_code", "sku"],
    columns: {
      id: { type: "integer" },
      order_code: { type: "string" },
      sku: { type: "string" },
    },
  },
  schemas: {},
  joins: {},
  writes: {
    operations: { insert: { enabled: true }, delete: { enabled: true } },
    fields: {
      order_code: { insertable: true },
      sku: { insertable: true },
    },
  },
};
const CUSTOMER = {
  id: "integer",
  name: "string",
  tier: "string",
  region: "integer",
};
const customer = (extra: Partial<AssociationInput> = {}): AssociationInput => ({
  table: "customers",
  fields: CUSTOMER,
  ownerKey: "customer_id",
  relatedKey: "id",
  ...extra,
});

function ordersInput(extra: Partial<DomainInput> = {}): DomainInput {
  return {
    name: "orders",
    table: "orders",
    fields: {
      id: "integer",
      code: "string",
      status: "string",
      customer_id: "integer",
      region: "integer",
    },
    associations: {
      customer: customer(),
      gold: customer({ where: { tier: "gold" } }),
    },
    writes: {
      row_revision: { column: "status" },
      operations: {
        update: { enabled: true },
        upsert: { enabled: true, conflict_targets: [["code"]] },
      },
      fields: { status: { updatable: true } },
      relationships: {
        items: {
          ownership: "owned",
          writable: true,
          cardinality: "many",
          allowed_ops: ["insert", "delete"],
          parent_key: "code",
          child_key: "order_code",
          domain: ITEM,
        },
      },
    },
    ...extra,
  };
}

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, tier TEXT, region INTEGER);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, code TEXT UNIQUE, status TEXT, customer_id INTEGER, region INTEGER);
    CREATE TABLE items (id INTEGER PRIMARY KEY, order_code TEXT, sku TEXT);
    CREATE TABLE order_tags (order_id INTEGER, customer_id INTEGER, region INTEGER);
    INSERT INTO customers VALUES (1, 'Ada', 'gold', 1), (2, 'Bo', 'basic', 1), (3, 'Cy', 'gold', 2);
    INSERT INTO orders VALUES (1, 'A', 'open', 1, 1), (2, 'B', 'open', 2, 1), (3, 'C', 'done', 3, 1), (4, 'D', 'open', 1, 2);
    INSERT INTO items VALUES (1, 'A', 'a1'), (2, 'A', 'a2'), (3, 'C', 'c1');
    INSERT INTO order_tags VALUES (1, 2, 1), (2, 1, 1);
  `);
  const adapter = new SQLiteAdapter(db);
  const session = createSession(adapter, { unscoped: true });
  const repo = defineRepo(new Domain(ordersInput()));
  return { db, adapter, session, repo, query: () => repo.query(session) };
}

const refused =
  (reason: string, details: Record<string, unknown> = {}) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof RepoError, String(error));
    assert.equal(error.code, REPO_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(error.details.reason, reason);
    for (const [key, value] of Object.entries(details)) {
      assert.equal(error.details[key], value);
      assert.ok(error.message.includes(String(value)));
    }
    return true;
  };

void test("reads keep an association's fixed condition when the domain has a row revision", async () => {
  const { query } = setup();
  const rows = await query().select("id", "gold.name").orderBy("id").rows();
  assert.deepEqual(
    rows.map((row) => row.gold),
    [{ name: "Ada" }, null, { name: "Cy" }, { name: "Ada" }],
  );
  const cone = await query().select("id", "status", "gold.name").findCone(2);
  assert.equal(cone.data().gold, null);
});

// A read-only copy has to read as the original does. Each domain is compiled
// with and without a revision, and the two statements have to agree.
void test("the read-only copy of a domain keeps every part a read depends on", async () => {
  const { adapter } = setup();
  const associations: Record<string, AssociationInput> = {
    where: customer({ where: { tier: "gold" } }),
    inner: customer({ joinType: "inner" }),
    alias: customer({ alias: "buyer" }),
    schemaName: customer({ schemaName: "main" }),
    keys: customer({ primaryKey: "id", cardinality: "one" }),
    scope: customer({ sourceScopeKey: "region", targetScopeKey: "region" }),
    tenant: customer({ targetTenantField: "region" }),
    conditions: customer({
      conditions: [{ left: "region", op: "lte", right: "region", open: true }],
    }),
    through: customer({
      ownerKey: "id",
      through: {
        table: "order_tags",
        ownerKey: "order_id",
        relatedKey: "customer_id",
        sourceScopeKey: "region",
        throughScopeKey: "region",
        targetScopeKey: "region",
      },
    }),
  };
  const contract = {
    ...ITEM,
    required_filters: [["eq", "order_code", "A"]],
    writes: { ...(ITEM.writes as object), row_revision: { column: "sku" } },
  };
  const plain = { ...contract, writes: ITEM.writes };
  const hostFilter = Expr.neq("sku", "hidden");
  const pairs: [string, Domain, Domain, string[], object?][] = [
    ...Object.entries(associations).map(
      ([name, association]): [string, Domain, Domain, string[], object] => {
        const build = (writes?: Record<string, unknown>) =>
          new Domain({
            ...ordersInput({ associations: { linked: association } }),
            tenantField: "region",
            writes,
          });
        return [
          name,
          build(ordersInput().writes),
          build(),
          ["id", "linked.name"],
          { tenant: 1 },
        ];
      },
    ),
    ...(
      [
        [
          "required predicate",
          { requiredPredicate: Expr.eq("status", "open") },
          undefined,
        ],
        [
          "tenant field",
          { tenantField: "region", tenantRequired: true },
          { tenant: 1 },
        ],
      ] as const
    ).map(
      ([name, extra, scope]): [string, Domain, Domain, string[], object?] => [
        name,
        new Domain(ordersInput(extra)),
        new Domain({ ...ordersInput(extra), writes: undefined }),
        ["id"],
        scope,
      ],
    ),
    [
      "write scope",
      new Domain(
        ordersInput({
          tenantField: "region",
          writes: {
            ...ordersInput().writes,
            scope: { tenant: { required: true, field: "region" } },
          },
        }),
      ),
      new Domain(
        ordersInput({
          tenantField: "region",
          writes: { scope: { tenant: { required: true, field: "region" } } },
        }),
      ),
      ["id"],
      { tenant: 1 },
    ],
    ["contract filter", Domain.parse(contract), Domain.parse(plain), ["id"]],
    [
      "contract filter and host filter",
      Domain.parse(contract, true, hostFilter),
      Domain.parse(plain, true, hostFilter),
      ["id"],
    ],
    [
      "host filter added later",
      Domain.parse(contract).withRequiredPredicate(hostFilter),
      Domain.parse(plain).withRequiredPredicate(hostFilter),
      ["id"],
    ],
    [
      "engine tenant",
      new Domain(ordersInput({ tenantField: "region" })).withEngineTenant(2),
      new Domain({
        ...ordersInput({ tenantField: "region" }),
        writes: undefined,
      }).withEngineTenant(2),
      ["id"],
    ],
  ];
  for (const [name, revised, reference, fields, scope] of pairs) {
    const copy = readOnlyDomain(revised);
    assert.notEqual(copy, revised, name);
    assert.equal(copy.writes?.row_revision, undefined, name);
    assert.equal(
      copy.writeTenantScope?.field,
      revised.writeTenantScope?.field,
      name,
    );
    const [actual, expected] = await Promise.all(
      [copy, reference].map((domain) => {
        const engine = new Engine(domain, adapter, scope ?? {});
        return engine.compile(engine.query().select(...fields));
      }),
    );
    assert.equal(actual!.sql, expected!.sql, name);
    assert.deepEqual(actual!.params, expected!.params, name);
  }
});

void test("a host filter added in code bounds rows() and cones()", async () => {
  const { session } = setup();
  const contract = {
    ...ITEM,
    writes: { ...(ITEM.writes as object), row_revision: { column: "sku" } },
  };
  const repo = defineRepo(
    Domain.parse(contract, true, Expr.eq("order_code", "A")),
  );
  assert.equal((await repo.query(session).select("sku").rows()).length, 2);
  assert.equal((await repo.query(session).select("sku").cones()).length, 2);
});

void test("distinct() returns each combination of selected fields once", async () => {
  const { query } = setup();
  assert.deepEqual(
    await query().select("status").distinct().orderBy("status").rows(),
    [{ status: "done" }, { status: "open" }],
  );
  assert.deepEqual(
    await query()
      .selectExpr(Expr.field("status").as("state"))
      .distinct()
      .orderBy("status")
      .rows(),
    [{ state: "done" }, { state: "open" }],
  );
  assert.deepEqual(
    await query()
      .select("status", "customer.tier")
      .distinct()
      .orderBy("status")
      .orderBy("customer.tier")
      .rows(),
    [
      { status: "done", customer: { tier: "gold" } },
      { status: "open", customer: { tier: "basic" } },
      { status: "open", customer: { tier: "gold" } },
    ],
  );
  // The limit counts distinct rows.
  assert.equal(
    (await query().select("status").distinct().limit(2).rows()).length,
    2,
  );
  assert.equal((await query().distinct().rows()).length, 4);
  assert.equal(
    (await query().select("status").distinct().distinct(false).rows()).length,
    4,
  );
  assert.deepEqual(
    (
      await query()
        .select("code", "items.sku")
        .distinct()
        .orderBy("code")
        .rows()
    ).map((row) => [row.code, (row.items as unknown[]).length]),
    [
      ["A", 2],
      ["B", 0],
      ["C", 1],
      ["D", 0],
    ],
  );
});

void test("distinct() refuses what it cannot apply", async () => {
  const { query } = setup();
  await assert.rejects(
    query().selectExpr(Expr.count().as("n")).distinct().rows(),
    refused("distinct_expression"),
  );
  await assert.rejects(
    query().select("status").groupBy("status", "region").distinct().rows(),
    refused("distinct_group_by"),
  );
  await assert.rejects(
    query().select("status").distinct().orderBy("id").rows(),
    refused("distinct_order_by", { field: "id" }),
  );
  await assert.rejects(
    query().select("status", "items.sku").distinct().rows(),
    refused("child_parent_key", { field: "code" }),
  );
  for (const load of [
    () => query().select("status").distinct().cones(),
    () => query().select("status").distinct().findCone(1),
    () => query().select("status").groupBy("status").findCone(1),
  ]) {
    await assert.rejects(
      load,
      (error) =>
        error instanceof RepoError &&
        error.code === REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
    );
  }
});

void test("groupBy() groups by the given fields only", async () => {
  const { query } = setup();
  const expected = [{ status: "done" }, { status: "open" }];
  assert.deepEqual(
    await query().select("status").groupBy("status").orderBy("status").rows(),
    expected,
  );
  assert.deepEqual(
    await query().groupBy("status").orderBy("status").rows(),
    expected,
  );
  assert.deepEqual(
    await query().groupBy("customer.tier").orderBy("customer.tier").rows(),
    [{ customer: { tier: "basic" } }, { customer: { tier: "gold" } }],
  );
  assert.deepEqual(
    await query()
      .select("status")
      .selectExpr(Expr.count().as("n"))
      .groupBy("status")
      .orderBy("status")
      .rows()
      .then((rows) => rows.map((row) => [row.status, Number(row.n)])),
    [
      ["done", 1],
      ["open", 3],
    ],
  );
});

void test("two outputs with one name are refused", async () => {
  const { query } = setup();
  const name = refused("duplicate_output", { output: "name" });
  await assert.rejects(
    query()
      .selectExpr(Expr.field("customer.name"), Expr.field("gold.name"))
      .rows(),
    name,
  );
  await assert.rejects(
    query()
      .selectExpr(Expr.field("customer.name"), Expr.count().as("name"))
      .rows(),
    name,
  );
  await assert.rejects(
    query().select("status").selectExpr(Expr.field("code").as("status")).rows(),
    refused("duplicate_output", { output: "status" }),
  );
  await assert.rejects(
    query()
      .select("customer.name")
      .selectExpr(Expr.field("code").as("customer"))
      .rows(),
    refused("duplicate_output", { output: "customer" }),
  );
  // Names given by the query itself, also when it returns no rows.
  await assert.rejects(
    query()
      .selectExpr(Expr.count(), Expr.count())
      .where(Expr.eq("id", 99))
      .rows(),
    (error) =>
      error instanceof RepoError && error.details.reason === "duplicate_output",
  );
  const [row] = await query()
    .selectExpr(
      Expr.field("customer.name").as("buyer"),
      Expr.field("gold.name"),
    )
    .where(Expr.eq("id", 1))
    .rows();
  assert.deepEqual(row, { buyer: "Ada", name: "Ada" });
});

void test("child collections are attached whatever else is selected", async () => {
  const { query } = setup();
  const skus = (row: Record<string, unknown>) =>
    (row.items as { sku: string }[]).map((item) => item.sku);

  const rows = await query()
    .select("items.sku")
    .selectExpr(Expr.field("status").as("state"))
    .orderBy("id")
    .rows();
  assert.deepEqual(rows.map(skus), [["a1", "a2"], [], ["c1"], []]);
  assert.deepEqual(Object.keys(rows[0]!), ["state", "items"]);

  // The parent key is not the primary key here and need not be selected.
  const plain = await query()
    .select("status", "items.sku")
    .orderBy("id")
    .rows();
  assert.deepEqual(plain.map(skus), [["a1", "a2"], [], ["c1"], []]);

  const grouped = await query()
    .select("items.sku")
    .selectExpr(Expr.count().as("n"))
    .groupBy("code")
    .orderBy("code")
    .rows();
  assert.deepEqual(grouped.map(skus), [["a1", "a2"], [], ["c1"], []]);

  await assert.rejects(
    query().select("items.sku").selectExpr(Expr.count().as("n")).rows(),
    refused("child_parent_key", { field: "code", relationship: "items" }),
  );
  await assert.rejects(
    query()
      .select("items.sku")
      .selectExpr(Expr.count().as("n"))
      .groupBy("status")
      .rows(),
    refused("child_parent_key", { field: "code" }),
  );
});

void test("a cone reads the parent key its children are written with", async () => {
  const { db, query } = setup();
  const cone = await query().select("status", "items.sku").findCone(1);
  assert.equal((cone.data().items as unknown[]).length, 2);
  await cone.update({
    items: { create: [{ sku: "a3" }], delete: [{ id: 1 }] },
  });
  assert.deepEqual(
    db
      .prepare(
        "SELECT order_code, sku FROM items WHERE order_code = 'A' OR order_code IS NULL ORDER BY sku",
      )
      .all()
      .map((row) => ({ ...row })),
    [
      { order_code: "A", sku: "a2" },
      { order_code: "A", sku: "a3" },
    ],
  );
});

void test("row() and cone() respect the caller's limit", async () => {
  const { query } = setup();
  const code = (expected: string) => (error: unknown) =>
    error instanceof RepoError && error.code === expected;

  assert.equal(
    (await query().select("code").orderBy("id").limit(1).row()).code,
    "A",
  );
  assert.equal(
    (await query().select("code").orderBy("id").limit(1).cone()).data().code,
    "A",
  );
  assert.equal(
    (await query().select("code").orderBy("id").offset(2).limit(1).row()).code,
    "C",
  );
  for (const limited of [
    query().select("code"),
    query().select("code").limit(5),
  ]) {
    await assert.rejects(
      limited.row(),
      code(REPO_ERROR_CODES.MULTIPLE_MATCHES),
    );
    await assert.rejects(
      limited.cone(),
      code(REPO_ERROR_CODES.MULTIPLE_MATCHES),
    );
  }
  await assert.rejects(
    query().select("code").limit(0).row(),
    code(REPO_ERROR_CODES.RECORD_NOT_FOUND),
  );
});

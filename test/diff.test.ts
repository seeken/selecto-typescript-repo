import assert from "node:assert/strict";
import test from "node:test";
import { Domain, Expr, type Adapter } from "@selecto/typescript";
import {
  REPO_ERROR_CODES,
  buildSpec,
  createSession,
  deepClone,
  diffCone,
  isRepoError,
  type DiffableCone,
  type RepoPolicy,
} from "../src/index.js";

function buildTestDomains(): { groupDomain: Domain; choiceDomain: Domain } {
  const choiceDoc = {
    schema_version: 1,
    name: "option_choices",
    source: {
      source_table: "option_choices",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: [
        "id",
        "tenant_id",
        "group_id",
        "label",
        "price_cents",
        "event_code",
        "audit_tag",
      ],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        group_id: { type: "integer" },
        label: { type: "string" },
        price_cents: { type: "integer" },
        event_code: { type: "string" },
        audit_tag: { type: "string" },
      },
    },
    schemas: {},
    joins: {},
    writes: {
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      host_bound_fields: {
        audit_tag: { mode: "created_by", source: ["context", "actor_id"] },
      },
      fields: {
        id: { insertable: false, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        group_id: { insertable: true, updatable: false, immutable: true },
        label: { insertable: true, updatable: true },
        price_cents: { insertable: true, updatable: true },
        event_code: { insertable: true, updatable: false, immutable: true },
        audit_tag: { insertable: false, updatable: false },
      },
    },
  };
  const choiceDomain = Domain.parse(choiceDoc);

  const groupDoc = {
    schema_version: 1,
    name: "option_groups",
    source: {
      source_table: "option_groups",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: [
        "id",
        "tenant_id",
        "event_code",
        "title",
        "discount_id",
        "locked_code",
        "host_actor",
      ],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        event_code: { type: "string" },
        title: { type: "string" },
        discount_id: { type: "integer" },
        locked_code: { type: "string" },
        host_actor: { type: "string" },
      },
      associations: {
        discount: {
          queryable: "discounts",
          owner_key: "discount_id",
          related_key: "id",
          cardinality: "one",
        },
        choices: {
          queryable: "option_choices",
          owner_key: "id",
          related_key: "group_id",
          cardinality: "many",
        },
      },
    },
    schemas: {
      discounts: {
        source_table: "discounts",
        primary_key: "id",
        tenant_field: "tenant_id",
        fields: ["id", "tenant_id", "code", "percent_off"],
        columns: {
          id: { type: "integer" },
          tenant_id: { type: "integer" },
          code: { type: "string" },
          percent_off: { type: "integer" },
        },
      },
      option_choices: choiceDoc.source,
    },
    joins: {
      discount: { type: "left" },
    },
    writes: {
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      host_bound_fields: {
        host_actor: { mode: "created_by", source: ["context", "actor_id"] },
      },
      fields: {
        id: { insertable: false, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        event_code: { insertable: true, updatable: false, immutable: true },
        title: { insertable: true, updatable: true },
        discount_id: { insertable: true, updatable: true },
        locked_code: { insertable: true, updatable: false, immutable: true },
        host_actor: { insertable: false, updatable: false },
      },
      relationships: {
        choices: {
          writable: true,
          enabled: true,
          cardinality: "many",
          ownership: "owned",
          allowed_ops: ["insert", "update", "delete"],
          parent_key: "id",
          child_key: "group_id",
          identity_fields: ["id"],
          max_items: 5,
          domain: choiceDoc,
        },
      },
    },
  };
  const groupDomain = Domain.parse(groupDoc);
  return { groupDomain, choiceDomain };
}

function sampleCone(policy: RepoPolicy = {}): DiffableCone {
  const { groupDomain, choiceDomain } = buildTestDomains();
  const mergedPolicy: RepoPolicy = {
    childDomains: { choices: choiceDomain },
    ...policy,
  };
  const spec = buildSpec(
    groupDomain,
    {
      selected: [
        "id",
        "tenant_id",
        "event_code",
        "title",
        "discount_id",
        "locked_code",
        "host_actor",
        "discount.id",
        "discount.code",
        "discount.percent_off",
        "choices.id",
        "choices.tenant_id",
        "choices.group_id",
        "choices.label",
        "choices.price_cents",
      ],
      selectExprs: [],
      predicates: [],
      groupBy: [],
      distinct: false,
    },
    "cone",
    mergedPolicy,
  );
  const original: Record<string, unknown> = {
    id: 10n,
    tenant_id: 7,
    event_code: "ES2026",
    title: "Meals",
    discount_id: 3n,
    locked_code: "LOCK-1",
    host_actor: "sys",
    discount: { id: 3n, code: "EARLY", percent_off: 15 },
    choices: [
      { id: 101n, tenant_id: 7, group_id: 10n, label: "Veg", price_cents: 2500 },
      { id: 102n, tenant_id: 7, group_id: 10n, label: "Meat", price_cents: 3000 },
    ],
  };
  return {
    spec,
    policy: mergedPolicy,
    rowRevision: "sr1_rev_1",
    original,
  };
}

void test("session fails closed without tenant unless unscoped is set", () => {
  const stubAdapter = {} as Adapter;
  assert.throws(
    () => createSession(stubAdapter),
    (err) => isRepoError(err, REPO_ERROR_CODES.MISSING_TENANT),
  );
  const unscoped = createSession(stubAdapter, { unscoped: true });
  assert.equal(unscoped.unscoped, true);
  const scoped = createSession(stubAdapter, { tenant: 42 });
  assert.equal(scoped.tenant, 42);
});

void test("static spec refusals block non-updatable cones while allowing rows", () => {
  const { groupDomain, choiceDomain } = buildTestDomains();
  const reg = { childDomains: { choices: choiceDomain } };
  const cases = [
    {
      name: "groupBy",
      q: {
        selected: ["title"],
        selectExprs: [],
        predicates: [],
        groupBy: ["title"],
        distinct: false,
      },
    },
    {
      name: "distinct",
      q: {
        selected: ["title"],
        selectExprs: [],
        predicates: [],
        groupBy: [],
        distinct: true,
      },
    },
    {
      name: "selectExpr",
      q: {
        selected: ["title"],
        selectExprs: [Expr.count().as("n")],
        predicates: [],
        groupBy: [],
        distinct: false,
      },
    },
    {
      name: "toManyPredicate",
      q: {
        selected: ["id", "title"],
        selectExprs: [],
        predicates: [Expr.eq("choices.label", "Veg")],
        groupBy: [],
        distinct: false,
      },
    },
  ];
  for (const tc of cases) {
    assert.throws(
      () => buildSpec(groupDomain, tc.q, "cone", reg),
      (err) => isRepoError(err, REPO_ERROR_CODES.QUERY_NOT_UPDATABLE),
      tc.name,
    );
    const rowSpec = buildSpec(groupDomain, tc.q, "rows", reg);
    assert.ok(rowSpec);
  }
});

void test("diffCone enforces all shared cone invariants", () => {
  // 1. Clean echo including bigint/number parity is no-op
  const cone = sampleCone();
  const prop = deepClone(cone.original) as Record<string, unknown>;
  prop.id = 10;
  prop.discount_id = 3;
  (prop.discount as Record<string, unknown>).id = 3;
  (prop.choices as Record<string, unknown>[])[0]!.id = 101;
  (prop.choices as Record<string, unknown>[])[0]!.group_id = 10;
  const noop = diffCone(cone, prop);
  assert.equal(noop.noOp, true);

  // 2. Rim mutation refused as rim_read_only
  const propRim = deepClone(cone.original) as Record<string, unknown>;
  (propRim.discount as Record<string, unknown>).code = "HACKED";
  assert.throws(
    () => diffCone(cone, propRim),
    (err) => isRepoError(err, REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE),
  );

  // 3. Unselected relationship refused
  const { groupDomain, choiceDomain } = buildTestDomains();
  const smallSpec = buildSpec(
    groupDomain,
    {
      selected: ["id", "title"],
      selectExprs: [],
      predicates: [],
      groupBy: [],
      distinct: false,
    },
    "cone",
    { childDomains: { choices: choiceDomain } },
  );
  assert.throws(
    () =>
      diffCone(
        {
          spec: smallSpec,
          policy: { childDomains: { choices: choiceDomain } },
          rowRevision: "sr1_1",
          original: { id: 10, title: "Meals" },
        },
        { id: 10, title: "Meals", choices: [{ label: "Sneaky" }] },
      ),
    (err) => isRepoError(err, REPO_ERROR_CODES.RELATIONSHIP_NOT_SELECTED),
  );

  // 4. Immutable, host-bound, identity, and scope mutations refused
  for (const [patch, code] of [
    [{ locked_code: "NEW" }, REPO_ERROR_CODES.FIELD_NOT_UPDATABLE],
    [{ host_actor: "attacker" }, REPO_ERROR_CODES.HOST_BOUND_FIELD],
    [{ id: 999 }, REPO_ERROR_CODES.IDENTITY_CHANGE],
    [{ tenant_id: 8 }, REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN],
  ] as const) {
    const p = { ...deepClone(cone.original), ...patch };
    assert.throws(() => diffCone(cone, p), (err) => isRepoError(err, code));
  }

  // 5. Child omission requires allowDelete or explicit delete
  const omitted = deepClone(cone.original) as Record<string, unknown>;
  omitted.choices = (omitted.choices as unknown[]).slice(0, 1);
  assert.throws(
    () => diffCone(cone, omitted),
    (err) => isRepoError(err, REPO_ERROR_CODES.CHILD_OMITTED),
  );
  const allowed = diffCone(cone, omitted, { allowDelete: true });
  assert.equal(allowed.children.choices?.delete.length, 1);

  // 6. Explicit delta with bindOnCreate
  const boundCone = sampleCone({
    bindOnCreate: { choices: { event_code: "event_code" } },
  });
  const deltaProp = deepClone(boundCone.original) as Record<string, unknown>;
  deltaProp.choices = {
    create: [{ label: "Vegan", price_cents: 2700 }],
    update: [{ id: 101, price_cents: 2600 }],
    delete: [{ id: 102 }],
  };
  const deltaDiff = diffCone(boundCone, deltaProp);
  assert.equal(deltaDiff.children.choices?.create[0]?.event_code, "ES2026");
  assert.equal(deltaDiff.children.choices?.update[0]?.price_cents, 2600);
  assert.equal(deltaDiff.children.choices?.delete.length, 1);

  // 7. Duplicate, unknown, parent-reassignment refusals
  const dup = deepClone(cone.original) as Record<string, unknown>;
  const list = dup.choices as Record<string, unknown>[];
  dup.choices = [list[0]!, list[0]!];
  assert.throws(
    () => diffCone(cone, dup, { allowDelete: true }),
    (err) => isRepoError(err, REPO_ERROR_CODES.DUPLICATE_IDENTITY),
  );

  const unk = deepClone(cone.original) as Record<string, unknown>;
  (unk.choices as Record<string, unknown>[]).push({ id: 9999, label: "Ghost" });
  assert.throws(
    () => diffCone(cone, unk),
    (err) => isRepoError(err, REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY),
  );

  const reass = deepClone(cone.original) as Record<string, unknown>;
  (reass.choices as Record<string, unknown>[])[0]!.group_id = 99;
  assert.throws(
    () => diffCone(cone, reass),
    (err) => isRepoError(err, REPO_ERROR_CODES.PARENT_REASSIGNMENT_FORBIDDEN),
  );

  // 8. append_only mode refuses updates/deletes while allowing creates
  const appendCone = sampleCone({ modes: { choices: ["append_only"] } });
  const appCreate = deepClone(appendCone.original) as Record<string, unknown>;
  (appCreate.choices as Record<string, unknown>[]).push({
    label: "Extra",
    price_cents: 100,
  });
  assert.equal(diffCone(appendCone, appCreate).children.choices?.create.length, 1);

  const appUpdate = deepClone(appendCone.original) as Record<string, unknown>;
  (appUpdate.choices as Record<string, unknown>[])[0]!.label = "Edited";
  assert.throws(
    () => diffCone(appendCone, appUpdate),
    (err) => isRepoError(err, REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE),
  );

  const appDel = deepClone(appendCone.original) as Record<string, unknown>;
  appDel.choices = (appDel.choices as unknown[]).slice(0, 1);
  assert.throws(
    () => diffCone(appendCone, appDel, { allowDelete: true }),
    (err) => isRepoError(err, REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN),
  );

  // 9. maxItems + If-Match preconditions
  const capCone = sampleCone({ maxItems: { choices: 2 } });
  const overflow = deepClone(capCone.original) as Record<string, unknown>;
  (overflow.choices as Record<string, unknown>[]).push({
    label: "TooMany",
    price_cents: 50,
  });
  assert.throws(
    () => diffCone(capCone, overflow),
    (err) => isRepoError(err, REPO_ERROR_CODES.INVALID_ARGUMENT),
  );

  assert.throws(
    () => diffCone(cone, deepClone(cone.original), { requireIfMatch: true }),
    (err) => isRepoError(err, REPO_ERROR_CODES.ROW_REVISION_REQUIRED),
  );
  assert.throws(
    () =>
      diffCone(cone, deepClone(cone.original), {
        ifMatch: "sr1_wrong",
        requireIfMatch: true,
      }),
    (err) => isRepoError(err, REPO_ERROR_CODES.STALE_REVISION),
  );
  assert.equal(
    diffCone(cone, deepClone(cone.original), {
      ifMatch: "sr1_rev_1",
      requireIfMatch: true,
    }).noOp,
    true,
  );
});

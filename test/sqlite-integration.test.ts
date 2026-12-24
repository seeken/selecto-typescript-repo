import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Domain, Expr } from "@selecto/typescript";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  REPO_ERROR_CODES,
  createSession,
  defineRepo,
  httpStatusForError,
  isRepoError,
} from "../src/index.js";
import { coneResponse, errorResponse } from "../src/http.js";

function buildSQLiteDomains() {
  const choiceDoc = {
    schema_version: 1,
    name: "option_choices",
    source: {
      source_table: "option_choices",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: ["id", "tenant_id", "group_id", "event_code", "label", "price_cents"],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        group_id: { type: "integer" },
        event_code: { type: "string" },
        label: { type: "string" },
        price_cents: { type: "integer" },
      },
    },
    schemas: {},
    joins: {},
    writes: {
      row_revision: { columns: ["label", "price_cents"] },
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: {
        id: { insertable: false, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        group_id: { insertable: true, updatable: false, immutable: true },
        event_code: { insertable: true, updatable: false, immutable: true },
        label: { insertable: true, updatable: true },
        price_cents: { insertable: true, updatable: true },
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
      fields: ["id", "tenant_id", "event_code", "title", "discount_id"],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        event_code: { type: "string" },
        title: { type: "string" },
        discount_id: { type: "integer" },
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
      row_revision: { columns: ["title", "discount_id"] },
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: {
        id: { insertable: false, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        event_code: { insertable: true, updatable: false, immutable: true },
        title: { insertable: true, updatable: true },
        discount_id: { insertable: true, updatable: true },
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
          domain: choiceDoc,
        },
      },
    },
  };
  const groupDomain = Domain.parse(groupDoc);

  const areaDoc = {
    schema_version: 1,
    name: "chore_areas",
    source: {
      source_table: "chore_areas",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: ["id", "tenant_id", "area_name"],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        area_name: { type: "string" },
      },
    },
    schemas: {},
    joins: {},
    writes: {
      row_revision: { column: "area_name" },
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: {
        id: { insertable: false, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        area_name: { insertable: true, updatable: true },
      },
    },
  };
  const areaDomain = Domain.parse(areaDoc);

  const groupsRepo = defineRepo(groupDomain, {
    childDomains: { choices: choiceDomain },
    bindOnCreate: { choices: { event_code: "event_code" } },
  });
  const areasRepo = defineRepo(areaDomain);
  return { groupsRepo, areasRepo };
}

void test("SQLite end-to-end: cones, rows, anchor preview/execute, stale 412, cross-tenant, transaction rollback", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE discounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        code TEXT NOT NULL,
        percent_off INTEGER NOT NULL
      );
      CREATE TABLE option_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        event_code TEXT NOT NULL,
        title TEXT NOT NULL,
        discount_id INTEGER REFERENCES discounts(id)
      );
      CREATE TABLE option_choices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        group_id INTEGER NOT NULL REFERENCES option_groups(id) ON DELETE CASCADE,
        event_code TEXT NOT NULL,
        label TEXT NOT NULL,
        price_cents INTEGER NOT NULL
      );
      CREATE TABLE chore_areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        area_name TEXT NOT NULL
      );
      INSERT INTO discounts (tenant_id, code, percent_off) VALUES (101, 'EARLY26', 20);
    `);

    const adapter = new SQLiteAdapter(db);
    const { groupsRepo, areasRepo } = buildSQLiteDomains();
    const sessA = createSession(adapter, { tenant: 101 });
    const sessB = createSession(adapter, { tenant: 202 });

    const sel = [
      "id",
      "tenant_id",
      "event_code",
      "title",
      "discount_id",
      "discount.id",
      "discount.code",
      "discount.percent_off",
      "choices.id",
      "choices.tenant_id",
      "choices.group_id",
      "choices.event_code",
      "choices.label",
      "choices.price_cents",
    ];

    const created = await groupsRepo.createCone(
      sessA,
      {
        event_code: "ES2026",
        title: "Meal Plan",
        discount_id: 1,
        choices: [
          { label: "Vegetarian", price_cents: 2500 },
          { label: "Omnivore", price_cents: 3000 },
        ],
      },
      sel,
    );
    assert.ok(created.rowRevision.length > 0);
    const d = created.data();
    assert.equal((d.discount as Record<string, unknown>).code, "EARLY26");
    const choices = d.choices as Record<string, unknown>[];
    assert.equal(choices.length, 2);
    assert.equal(choices[0]!.event_code, "ES2026");

    // Strong ETag emitted on coneResponse
    const httpRes = coneResponse(created);
    assert.equal(httpRes.headers.get("etag"), `"${created.rowRevision}"`);

    // NULL discount_id collapses rim cleanly to null
    const noDisc = await groupsRepo.createCone(
      sessA,
      { event_code: "ES2026", title: "Parking" },
      ["id", "title", "discount.id", "discount.code"],
    );
    assert.equal(noDisc.data().discount, null);

    // Read-only rows + aggregate groupBy
    const rows = await groupsRepo
      .query(sessA)
      .select("id", "title", "discount.code", "choices.id", "choices.label")
      .orderBy("id", "asc")
      .rows();
    assert.equal(rows.length, 2);
    assert.equal((rows[0]!.discount as Record<string, unknown>).code, "EARLY26");
    assert.equal(rows[1]!.discount, null);

    const agg = await groupsRepo
      .query(sessA)
      .select("event_code")
      .selectExpr(Expr.count().as("group_count"))
      .groupBy("event_code")
      .rows();
    assert.equal(agg.length, 1);
    assert.equal(Number(agg[0]!.group_count), 2);

    // Cross-tenant isolation
    await assert.rejects(
      () => groupsRepo.query(sessB).select("id", "title").findCone(created.id),
      (err) => isRepoError(err, REPO_ERROR_CODES.RECORD_NOT_FOUND),
    );

    // Child-only Anchor preview & execute
    const childOnlyEdit = created.data();
    childOnlyEdit.choices = {
      create: [{ label: "Vegan", price_cents: 2700 }],
      update: [{ id: choices[0]!.id, price_cents: 2600 }],
      delete: [{ id: choices[1]!.id }],
    };
    const plan = created.prepareUpdate(childOnlyEdit, {
      ifMatch: created.rowRevision,
      requireIfMatch: true,
    });
    assert.equal(plan.usesAnchor, true);
    const preview = await plan.preview();
    assert.equal(preview.usesAnchor, true);
    assert.equal(preview.statements[0]!.kind, "anchor");
    assert.equal(preview.statements.length, 4); // 1 anchor + 1 insert + 1 update + 1 delete

    const afterChild = await plan.execute();
    assert.equal((afterChild.data().choices as unknown[]).length, 2);

    // Optimistic concurrency: stale revision on scalar AND child-only anchor -> 412
    const h1 = await groupsRepo.query(sessA).select(...sel).findCone(created.id);
    const h2 = await groupsRepo.query(sessA).select(...sel).findCone(created.id);

    const p1 = h1.data();
    p1.title = "Updated Meal Plan";
    const r1 = await h1.update(p1, { ifMatch: h1.rowRevision, requireIfMatch: true });
    assert.notEqual(r1.rowRevision, h1.rowRevision);

    const p2Scalar = h2.data();
    p2Scalar.title = "Conflicting";
    await assert.rejects(
      () => h2.update(p2Scalar, { ifMatch: h2.rowRevision, requireIfMatch: true }),
      (err) =>
        isRepoError(err, REPO_ERROR_CODES.STALE_REVISION) &&
        httpStatusForError(err) === 412,
    );

    const p2Child = h2.data();
    p2Child.choices = { create: [{ label: "Stale Child", price_cents: 10 }] };
    await assert.rejects(
      () => h2.update(p2Child, { ifMatch: h2.rowRevision, requireIfMatch: true }),
      (err) =>
        isRepoError(err, REPO_ERROR_CODES.STALE_REVISION) &&
        httpStatusForError(err) === 412,
    );

    // Multi-domain atomic transaction rollback
    const sentinel = new Error("intentional rollback");
    await assert.rejects(
      () =>
        sessA.transaction(async (tx) => {
          await areasRepo.createCone(tx, { area_name: "Kitchen" }, ["id", "area_name"]);
          const g = await groupsRepo.query(tx).select("id", "title").findCone(created.id);
          const edit = g.data();
          edit.title = "Should Roll Back";
          await g.update(edit);
          throw sentinel;
        }),
      (err) => err === sentinel,
    );

    assert.equal((await areasRepo.query(sessA).select("id").rows()).length, 0);
    const finalRow = await groupsRepo.query(sessA).select("id", "title").findRow(created.id);
    assert.equal(finalRow.title, "Updated Meal Plan");
  } finally {
    db.close();
  }
});

// Needs no server.
void test("SQLite: a create and an update whose COMMIT is lost answer 500 with an unknown outcome; a refused COMMIT saves nothing", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE chore_areas (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER NOT NULL, area_name TEXT NOT NULL REFERENCES area_names(name) DEFERRABLE INITIALLY DEFERRED); CREATE TABLE area_names (name TEXT PRIMARY KEY); INSERT INTO area_names VALUES ('Kitchen'), ('Hall')",
    );
    let lost = false;
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      exec(sql);
      if (lost && sql === "COMMIT") throw new Error("private driver text");
    };
    const { areasRepo } = buildSQLiteDomains();
    const session = () => createSession(new SQLiteAdapter(db), { tenant: 101 });
    const failure = async (write: Promise<unknown>) => {
      const error: unknown = await write.then(
        () => assert.fail("the write must fail"),
        (reason: unknown) => reason,
      );
      const response = errorResponse(error);
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const names = () =>
      db.prepare("SELECT area_name FROM chore_areas ORDER BY id").all().map((row) => row.area_name);
    const fields = ["id", "area_name"];
    const unknown = {
      status: 500,
      body: {
        error: {
          code: "transaction_outcome_unknown",
          message:
            "The connection was lost while the write was being saved. It may have been saved.",
          details: { transaction_state: "unknown" },
        },
      },
    };

    const refused = await failure(
      areasRepo.createCone(session(), { area_name: "No such name" }, fields),
    );
    assert.equal(refused.status, 422);
    assert.deepEqual(names(), []);

    const created = await areasRepo.createCone(session(), { area_name: "Kitchen" }, fields);
    const edit = created.data();
    edit.area_name = "Hall";
    lost = true;
    assert.deepEqual(await failure(created.update(edit)), unknown);
    assert.deepEqual(names(), ["Hall"]);
    assert.deepEqual(
      await failure(areasRepo.createCone(session(), { area_name: "Kitchen" }, fields)),
      unknown,
    );
    assert.deepEqual(names(), ["Hall", "Kitchen"]);
  } finally {
    db.close();
  }
});

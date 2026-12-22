import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { Domain, Expr } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import {
  REPO_ERROR_CODES,
  createSession,
  defineRepo,
  httpStatusForError,
  isRepoError,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();

function buildPGDomains() {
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
      fields: ["id", "tenant_id", "event_code", "title", "discount_id", "update_count"],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        event_code: { type: "string" },
        title: { type: "string" },
        discount_id: { type: "integer" },
        update_count: { type: "integer" },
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
      row_revision: { columns: ["title", "discount_id", "update_count"] },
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
        update_count: { insertable: false, updatable: false, server_managed: true },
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

  return {
    groupsRepo: defineRepo(groupDomain, {
      childDomains: { choices: choiceDomain },
      bindOnCreate: { choices: { event_code: "event_code" } },
    }),
    areasRepo: defineRepo(areaDomain),
  };
}

void test(
  "PostgreSQL 18 RAM end-to-end: cones, rows, BEFORE UPDATE trigger proof, 412 concurrency, multi-domain rollback",
  { skip: !PG_URL },
  async () => {
    const schema = `selecto_ts_repo_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const admin = new Pool({ connectionString: PG_URL, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);

    const sep = PG_URL.includes("?") ? "&" : "?";
    const pool = new Pool({
      connectionString: `${PG_URL}${sep}options=-csearch_path=${schema},public`,
      max: 4,
    });

    try {
      await pool.query(`
        CREATE TABLE discounts (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL,
          code TEXT NOT NULL,
          percent_off INTEGER NOT NULL
        );
        CREATE TABLE option_groups (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL,
          event_code TEXT NOT NULL,
          title TEXT NOT NULL,
          discount_id BIGINT REFERENCES discounts(id),
          update_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE OR REPLACE FUNCTION bump_option_group_update_count()
        RETURNS TRIGGER AS $$
        BEGIN
          NEW.update_count := OLD.update_count + 1;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_option_group_update_count
        BEFORE UPDATE ON option_groups
        FOR EACH ROW EXECUTE FUNCTION bump_option_group_update_count();

        CREATE TABLE option_choices (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL,
          group_id BIGINT NOT NULL REFERENCES option_groups(id) ON DELETE CASCADE,
          event_code TEXT NOT NULL,
          label TEXT NOT NULL,
          price_cents INTEGER NOT NULL
        );
        CREATE TABLE chore_areas (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL,
          area_name TEXT NOT NULL
        );
      `);

      const discRes = await pool.query(
        `INSERT INTO discounts (tenant_id, code, percent_off) VALUES (101, 'EARLY26', 20) RETURNING id`,
      );
      const discountId = Number(discRes.rows[0].id);

      const adapter = new PostgreSQLAdapter(pool);
      const { groupsRepo, areasRepo } = buildPGDomains();
      const sessA = createSession(adapter, { tenant: 101 });
      const sessB = createSession(adapter, { tenant: 202 });

      const sel = [
        "id",
        "tenant_id",
        "event_code",
        "title",
        "discount_id",
        "update_count",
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

      // 1. CreateCone with nested choices + bindOnCreate
      const created = await groupsRepo.createCone(
        sessA,
        {
          event_code: "ES2026",
          title: "Meal Plan",
          discount_id: discountId,
          choices: [
            { label: "Vegetarian", price_cents: 2500 },
            { label: "Omnivore", price_cents: 3000 },
          ],
        },
        sel,
      );
      assert.ok(created.rowRevision.length > 0);
      const choices = created.data().choices as Record<string, unknown>[];
      assert.equal(choices.length, 2);
      assert.equal(choices[0]!.event_code, "ES2026");

      // 2. Child-only Anchor trigger proof: BEFORE UPDATE trigger must NOT fire!
      const childEdit = created.data();
      childEdit.choices = {
        create: [{ label: "Vegan", price_cents: 2700 }],
        update: [{ id: choices[0]!.id, price_cents: 2600 }],
        delete: [{ id: choices[1]!.id }],
      };
      const plan = created.prepareUpdate(childEdit, {
        ifMatch: created.rowRevision,
        requireIfMatch: true,
      });
      assert.equal(plan.usesAnchor, true);
      const preview = await plan.preview();
      assert.equal(preview.statements.length, 2);
      assert.equal(preview.statements[0]!.kind, "anchor");
      assert.match(preview.statements[0]!.sql, /FOR SHARE/i);
      assert.equal(preview.statements[1]!.kind, "merge");
      assert.match(preview.statements[1]!.sql, /^MERGE INTO "option_choices" AS target/i);
      assert.match(preview.statements[1]!.sql, /merge_action\(\)/i);

      await plan.execute();

      const cntRes = await pool.query(
        `SELECT update_count FROM option_groups WHERE id = $1`,
        [created.id],
      );
      assert.equal(
        Number(cntRes.rows[0].update_count),
        0,
        "child-only Anchor must not fire root BEFORE UPDATE trigger",
      );

      // 3. Two-connection optimistic concurrency proof (412 Precondition Failed)
      const h1 = await groupsRepo.query(sessA).select(...sel).findCone(created.id);
      const h2 = await groupsRepo.query(sessA).select(...sel).findCone(created.id);

      const p1 = h1.data();
      p1.title = "Updated Meal Plan";
      const r1 = await h1.update(p1, {
        ifMatch: h1.rowRevision,
        requireIfMatch: true,
      });
      assert.notEqual(r1.rowRevision, h1.rowRevision);

      const cntAfterScalar = await pool.query(
        `SELECT update_count FROM option_groups WHERE id = $1`,
        [created.id],
      );
      assert.equal(Number(cntAfterScalar.rows[0].update_count), 1);

      // Stale scalar update -> 412
      const p2Scalar = h2.data();
      p2Scalar.title = "Conflict";
      await assert.rejects(
        () => h2.update(p2Scalar, { ifMatch: h2.rowRevision, requireIfMatch: true }),
        (err) =>
          isRepoError(err, REPO_ERROR_CODES.STALE_REVISION) &&
          httpStatusForError(err) === 412,
      );

      // Stale child-only anchor update -> 412
      const p2Child = h2.data();
      p2Child.choices = { create: [{ label: "Stale", price_cents: 100 }] };
      await assert.rejects(
        () => h2.update(p2Child, { ifMatch: h2.rowRevision, requireIfMatch: true }),
        (err) =>
          isRepoError(err, REPO_ERROR_CODES.STALE_REVISION) &&
          httpStatusForError(err) === 412,
      );

      // 4. Cross-tenant isolation + read-only aggregates
      await assert.rejects(
        () => groupsRepo.query(sessB).select("id", "title").findCone(created.id),
        (err) => isRepoError(err, REPO_ERROR_CODES.RECORD_NOT_FOUND),
      );
      const agg = await groupsRepo
        .query(sessA)
        .select("event_code")
        .selectExpr(Expr.count().as("group_count"))
        .groupBy("event_code")
        .rows();
      assert.equal(Number(agg[0]!.group_count), 1);

      // 5. Multi-domain atomic rollback
      const sentinel = new Error("intentional pg multi-domain rollback");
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
      const rowAfter = await groupsRepo.query(sessA).select("id", "title").findRow(created.id);
      assert.equal(rowAfter.title, "Updated Meal Plan");
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool, type PoolClient } from "pg";
import { Domain, Expr } from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import {
  createSession,
  defineRepo,
  effectiveErrorCode,
  type SessionOptions,
  type UpdateOptions,
} from "../src/index.js";

const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();

type Doc = Record<string, unknown>;
type FieldRules = Record<string, Doc>;

const COLUMNS: Record<string, string> = {
  id: "integer",
  tenant_id: "integer",
  order_id: "integer",
  sku: "string",
  qty: "integer",
  price: "decimal",
  due: "date",
  at: "utc_datetime",
  note: "string",
  status: "string",
  product_id: "integer",
  author: "string",
};
const EDITABLE = [
  "sku",
  "qty",
  "price",
  "due",
  "at",
  "note",
  "status",
  "product_id",
  "author",
];

interface Case {
  readonly name: string;
  /** SQL run after the tables are filled. */
  readonly ddl?: string;
  /** SQL run after the cone is loaded, before it is written. */
  readonly meanwhile?: string;
  readonly fields?: FieldRules;
  readonly operations?: Doc;
  readonly writes?: Doc;
  readonly child?: Doc;
  readonly source?: Doc;
  readonly trusted?: Predicate;
  readonly session?: SessionOptions;
  readonly options?: UpdateOptions;
  readonly lines: unknown;
  /** How many MERGE statements PostgreSQL 17+ is sent. */
  readonly merges: number;
  /** The refusal, or undefined when the rows are stored. */
  readonly code?: string;
}
type Predicate = ReturnType<typeof Expr.eq>;

function childDocument(c: Case): Doc {
  const { rules, ...child } = c.child ?? {};
  return {
    schema_version: 1,
    name: "lines",
    source: {
      source_table: "lines",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: Object.keys(COLUMNS),
      columns: Object.fromEntries(
        Object.entries(COLUMNS).map(([name, type]) => [name, { type }]),
      ),
      ...c.source,
    },
    schemas: {
      products: {
        source_table: "products",
        primary_key: "id",
        tenant_field: "tenant_id",
        fields: ["id", "tenant_id"],
        columns: { id: { type: "integer" }, tenant_id: { type: "integer" } },
      },
    },
    joins: {},
    ...child,
    ...(rules === undefined ? {} : { rules }),
    writes: {
      row_revision: { columns: ["sku", "qty"] },
      operations: {
        insert: { enabled: true },
        update: { enabled: true, require_filter: true },
        delete: { enabled: true, require_filter: true },
        ...c.operations,
      },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: {
        id: { insertable: true, updatable: false, immutable: true },
        tenant_id: { insertable: true, updatable: false, immutable: true },
        order_id: { insertable: true, updatable: false, immutable: true },
        ...Object.fromEntries(
          EDITABLE.map((field) => [
            field,
            { insertable: true, updatable: true, ...c.fields?.[field] },
          ]),
        ),
      },
      ...c.writes,
    },
  };
}

function orders(c: Case) {
  const line = childDocument(c);
  const order = Domain.parse({
    schema_version: 1,
    name: "orders",
    source: {
      source_table: "orders",
      primary_key: "id",
      tenant_field: "tenant_id",
      fields: ["id", "tenant_id", "code"],
      columns: {
        id: { type: "integer" },
        tenant_id: { type: "integer" },
        code: { type: "string" },
      },
    },
    schemas: {},
    joins: {},
    writes: {
      row_revision: { column: "code" },
      operations: { update: { enabled: true, require_filter: true } },
      scope: { tenant: { required: true, field: "tenant_id" } },
      fields: {
        id: { insertable: false, updatable: false },
        tenant_id: { insertable: true, updatable: false },
        code: { insertable: true, updatable: true },
      },
      relationships: {
        lines: {
          writable: true,
          cardinality: "many",
          ownership: "owned",
          allowed_ops: ["insert", "update", "delete"],
          parent_key: "id",
          child_key: "order_id",
          identity_fields: ["id"],
          domain: line,
        },
      },
    },
  });
  return defineRepo(order, {
    childDomains: { lines: Domain.parse(line, true, c.trusted) },
  });
}

interface Outcome {
  readonly code: string | undefined;
  readonly rows: readonly unknown[];
  readonly merges: readonly string[];
  readonly writes: number;
  readonly previewed: readonly string[];
  readonly previewKinds: readonly string[];
}

async function run(c: Case, serverMajor?: number): Promise<Outcome> {
  const schema = `merge_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const sep = PG_URL.includes("?") ? "&" : "?";
  const pool = new Pool({
    connectionString: `${PG_URL}${sep}options=-csearch_path=${schema}`,
    max: 2,
  });
  const sent: string[] = [];
  let capturing = false;
  pool.on("connect", (client: PoolClient) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      const text =
        typeof args[0] === "string"
          ? args[0]
          : (args[0] as { text: string }).text;
      if (capturing && /^(MERGE|INSERT|UPDATE|DELETE)\b/.test(text))
        sent.push(text);
      return query(...args);
    }) as typeof client.query;
  });
  try {
    await pool.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE orders (id bigserial PRIMARY KEY, tenant_id int NOT NULL, code text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id int NOT NULL);
      CREATE TABLE lines (
        id bigserial PRIMARY KEY,
        tenant_id int NOT NULL,
        order_id bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        sku varchar(8),
        qty int DEFAULT 1,
        price numeric(10,2),
        due date,
        at timestamptz,
        note text,
        status text DEFAULT 'open',
        product_id bigint,
        author text
      );
      INSERT INTO orders (tenant_id, code) VALUES (7, 'A'), (8, 'B');
      INSERT INTO products VALUES (1, 7), (2, 8);
      INSERT INTO lines (tenant_id, order_id, sku, qty, price, note) VALUES
        (7, 1, 'a', 1, 1.00, 'n1'), (7, 1, 'b', 2, 2.00, 'n2'),
        (7, 1, 'c', 3, 3.00, 'n3'), (7, 1, 'd', 4, 4.00, NULL),
        (8, 2, 'z', 9, 9.00, 'other tenant');
      ${c.ddl ?? ""}
    `);
    const adapter = new PostgreSQLAdapter(pool);
    if (serverMajor !== undefined) {
      adapter.serverMajor = () => Promise.resolve(serverMajor);
    }
    const session = createSession(adapter, c.session ?? { tenant: 7 });
    const cone = await orders(c)
      .query(session)
      .select("id", "code", ...Object.keys(COLUMNS).map((f) => `lines.${f}`))
      .findCone(1);
    if (c.meanwhile) await pool.query(c.meanwhile);

    let code: string | undefined;
    let previewed: string[] = [];
    let previewKinds: string[] = [];
    try {
      const plan = cone.prepareUpdate({ lines: c.lines }, c.options);
      try {
        const { statements } = await plan.preview();
        previewed = statements
          .filter((s) => s.kind === "merge")
          .map((s) => s.sql);
        previewKinds = statements.map((s) => s.kind);
      } catch {
        previewKinds = ["refused"];
      }
      capturing = true;
      await plan.execute();
    } catch (error) {
      code = effectiveErrorCode(error) ?? String(error);
    }
    capturing = false;
    const { rows } = await pool.query("SELECT * FROM lines ORDER BY id");
    return {
      code,
      rows,
      merges: sent.filter((sql) => sql.startsWith("MERGE")),
      writes: sent.length,
      previewed,
      previewKinds,
    };
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}

const PART: Doc = {
  schema_version: 1,
  name: "parts",
  source: {
    source_table: "parts",
    primary_key: "id",
    tenant_field: "tenant_id",
    fields: ["id", "tenant_id", "line_id"],
    columns: {
      id: { type: "integer" },
      tenant_id: { type: "integer" },
      line_id: { type: "integer" },
    },
  },
  schemas: {},
  joins: {},
  writes: {
    operations: { insert: { enabled: true } },
    scope: { tenant: { required: true, field: "tenant_id" } },
    fields: { tenant_id: { insertable: true }, line_id: { insertable: true } },
  },
};
const UPDATES = {
  update: [
    { id: 1, qty: 11 },
    { id: 2, qty: 12 },
  ],
};
const DELETES = { delete: [{ id: 1 }, { id: 3 }] };
const CREATES = {
  create: [
    { sku: "x", qty: 1 },
    { sku: "y", qty: 2 },
  ],
};
const MIXED = {
  create: [{ sku: "x", qty: 5 }],
  update: [
    { id: 1, qty: 11 },
    { id: 2, sku: "bb", note: null },
  ],
  delete: [{ id: 3 }],
};

const CASES: readonly Case[] = [
  // Plain rows go in one statement.
  { name: "mixed delta", lines: MIXED, merges: 1 },
  { name: "updates", lines: UPDATES, merges: 1 },
  { name: "deletes", lines: DELETES, merges: 1 },
  { name: "creates", lines: CREATES, merges: 1 },
  {
    name: "many creates beside other changes keep their order",
    ddl: "INSERT INTO lines (tenant_id, order_id, sku) SELECT 8, 2, 'f' FROM generate_series(1, 3000); ANALYZE lines;",
    lines: {
      ...MIXED,
      create: Array.from({ length: 40 }, (_, i) => ({
        sku: `s${(i * 7) % 40}`,
      })),
    },
    merges: 2,
  },
  {
    name: "decimals, dates and big values",
    lines: {
      update: [
        { id: 1, price: "12.345", due: "2026-02-28" },
        { id: 2, price: "0.005", qty: 2147483647 },
      ],
    },
    merges: 1,
  },
  {
    name: "full set with allowDelete",
    options: { allowDelete: true },
    lines: [{ id: 1, qty: 100 }, { id: 2, qty: 2 }, { sku: "new" }],
    merges: 1,
  },
  {
    name: "string tenant on an integer column",
    session: { tenant: "7" },
    lines: MIXED,
    merges: 1,
  },
  {
    name: "a required filter bounds updates",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: UPDATES,
    merges: 1,
  },

  // Refusals of the write contract.
  {
    name: "delete disabled",
    operations: { delete: { enabled: false } },
    lines: DELETES,
    merges: 0,
    code: "write_operation_not_enabled",
  },
  {
    name: "update disabled",
    operations: { update: { enabled: false } },
    lines: UPDATES,
    merges: 0,
    code: "write_operation_not_enabled",
  },
  {
    name: "insert disabled",
    operations: { insert: { enabled: false } },
    lines: CREATES,
    merges: 0,
    code: "write_operation_not_enabled",
  },
  {
    name: "operation cardinality",
    operations: {
      update: { enabled: true, expected_cardinality: ["exactly", 2] },
    },
    lines: UPDATES,
    merges: 0,
    code: "expected_cardinality_policy_violation",
  },
  {
    name: "read-only source",
    source: { readonly: true },
    lines: UPDATES,
    merges: 0,
    code: "write_operation_not_enabled",
  },
  {
    name: "data rule",
    fields: { qty: { rules: [{ gt: 0 }] } },
    lines: {
      update: [
        { id: 1, qty: -5 },
        { id: 3, qty: -7 },
      ],
    },
    merges: 0,
    code: "required_data_rule_pending",
  },
  {
    name: "required field missing",
    fields: { sku: { required: true } },
    lines: { create: [{ qty: 1 }, { qty: 2 }] },
    merges: 0,
    code: "missing_required_write_fields",
  },
  {
    name: "required field present",
    fields: { sku: { required: true } },
    lines: CREATES,
    merges: 1,
  },
  {
    name: "required field cleared",
    fields: { sku: { required: true } },
    lines: {
      update: [
        { id: 1, sku: " " },
        { id: 2, sku: "ok" },
      ],
    },
    merges: 0,
    code: "missing_required_write_fields",
  },
  {
    name: "field required on update",
    fields: { note: { required_on: ["update"] } },
    lines: UPDATES,
    merges: 0,
    code: "missing_required_write_fields",
  },
  {
    name: "field forbidden on update",
    fields: { qty: { forbidden_on: ["update"] } },
    lines: UPDATES,
    merges: 0,
    code: "write_field_not_writable",
  },
  {
    name: "revision required on child rows",
    writes: { row_revision: { columns: ["sku", "qty"], required: true } },
    lines: UPDATES,
    merges: 0,
  },
  {
    name: "host-bound field without its context",
    writes: {
      host_bound_fields: {
        author: { mode: "modified_by", source: ["context", "actor_id"] },
      },
    },
    lines: UPDATES,
    merges: 0,
    code: "missing_write_context",
  },
  {
    name: "host-bound time",
    writes: { host_bound_fields: { at: { mode: "modified_at" } } },
    ddl: "ALTER TABLE lines ALTER at TYPE timestamptz(0) USING date_trunc('day', at);",
    lines: DELETES,
    merges: 1,
  },

  // Tenants and trusted filters.
  {
    name: "insert outside a required filter",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: {
      create: [
        { sku: "x", status: "open" },
        { sku: "y", status: "shut" },
      ],
    },
    merges: 0,
    code: "query_rule_violation",
  },
  {
    name: "insert inside a required filter",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: {
      create: [
        { sku: "x", status: "open" },
        { sku: "y", status: "open" },
      ],
    },
    merges: 1,
  },
  {
    name: "insert that leaves a required filter to the default",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: CREATES,
    merges: 0,
    code: "query_rule_not_evaluable",
  },
  {
    name: "updates that change the field of a required filter",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: {
      update: [
        { id: 1, status: "closed" },
        { id: 2, qty: 5 },
      ],
    },
    merges: 0,
    code: "query_rule_violation",
  },
  {
    name: "updates that leave a required filter as the domain allows",
    child: { required_filters: [["eq", "status", "open"]] },
    writes: {
      scope: {
        tenant: { required: true, field: "tenant_id" },
        may_leave: ["status"],
      },
    },
    lines: {
      update: [
        { id: 1, status: "closed" },
        { id: 2, qty: 5 },
      ],
    },
    merges: 0,
  },
  {
    name: "updates that keep the field of a required filter",
    child: { required_filters: [["eq", "status", "open"]] },
    lines: {
      update: [
        { id: 1, status: "open", qty: 4 },
        { id: 2, qty: 5 },
      ],
    },
    merges: 1,
  },
  {
    name: "a row given to another tenant",
    writes: {
      fields: {
        id: { insertable: true, updatable: false },
        tenant_id: { insertable: true, updatable: true },
        order_id: { insertable: true, updatable: false },
        qty: { insertable: true, updatable: true },
      },
    },
    lines: {
      update: [
        { id: 1, tenant_id: 8 },
        { id: 2, qty: 5 },
      ],
    },
    merges: 0,
    code: "repo_scope_change_forbidden",
  },
  {
    name: "a list of tenants from the host",
    trusted: Expr.in("tenant_id", 7, 8),
    lines: MIXED,
    merges: 0,
  },
  {
    name: "a host filter in code",
    trusted: Expr.eq("sku", "a"),
    meanwhile: "UPDATE lines SET sku = 'moved' WHERE id = 1",
    lines: { create: [{ sku: "b" }, { sku: "c" }] },
    merges: 0,
    code: "query_rule_violation",
  },
  {
    name: "no tenant in an unscoped session",
    session: { unscoped: true },
    child: { tenant_required: false },
    lines: UPDATES,
    merges: 0,
    code: "missing_tenant_scope",
  },

  // References and nested collections.
  {
    name: "reference to a row of another tenant",
    writes: {
      constraints: {
        foreign_keys: {
          product_id: { references: { relation: "products", field: "id" } },
        },
      },
    },
    lines: {
      update: [
        { id: 1, product_id: 1 },
        { id: 2, product_id: 2 },
      ],
    },
    merges: 0,
    code: "cardinality_mismatch",
  },

  {
    name: "new rows that need a collection of their own",
    writes: {
      relationships: {
        parts: {
          ownership: "owned",
          writable: true,
          cardinality: "many",
          allowed_ops: ["insert"],
          min_items: 1,
          parent_key: "id",
          child_key: "line_id",
          domain: PART,
        },
      },
    },
    lines: CREATES,
    merges: 0,
    code: "invalid_graph",
  },

  // Database outcomes.
  {
    name: "row deleted meanwhile",
    meanwhile: "DELETE FROM lines WHERE id = 2",
    lines: UPDATES,
    merges: 1,
    code: "cardinality_mismatch",
  },
  {
    name: "row moved to another order meanwhile",
    meanwhile: "UPDATE lines SET order_id = 2 WHERE id = 2",
    lines: UPDATES,
    merges: 1,
    code: "cardinality_mismatch",
  },
  {
    name: "not-null column",
    ddl: "ALTER TABLE lines ALTER qty SET NOT NULL",
    lines: {
      update: [
        { id: 1, qty: 5 },
        { id: 2, qty: null },
      ],
    },
    merges: 1,
    code: "database_not_null_violation",
  },
  {
    name: "check constraint",
    ddl: "ALTER TABLE lines ADD CHECK (qty > 0)",
    lines: {
      update: [
        { id: 1, qty: 5 },
        { id: 2, qty: -1 },
      ],
    },
    merges: 1,
    code: "database_check_violation",
  },
  {
    name: "value too long",
    lines: {
      update: [
        { id: 1, sku: "ok" },
        { id: 2, sku: "far too long" },
      ],
    },
    merges: 1,
    code: "query_error",
  },
  {
    name: "integer out of range",
    lines: {
      update: [
        { id: 1, qty: 1 << 20 },
        { id: 2, qty: 3_000_000_000 },
      ],
    },
    merges: 1,
    code: "query_error",
  },
  {
    name: "unique conflict between new rows",
    ddl: "ALTER TABLE lines ADD UNIQUE (order_id, sku)",
    writes: { unique_keys: { line_sku: ["order_id", "sku"] } },
    lines: { create: [{ sku: "x" }, { sku: "x" }] },
    merges: 1,
    code: "database_unique_violation",
  },
  {
    name: "new row takes the unique value of a deleted one",
    ddl: "ALTER TABLE lines ADD UNIQUE (order_id, sku)",
    lines: { create: [{ sku: "c" }], delete: [{ id: 3 }] },
    merges: 0,
    code: "database_unique_violation",
  },
  {
    name: "rows shift a unique value",
    ddl: "CREATE UNIQUE INDEX ON lines (order_id, qty)",
    lines: {
      update: [
        { id: 3, qty: 5 },
        { id: 2, qty: 3 },
      ],
    },
    merges: 0,
  },
  {
    name: "unique index the update does not write",
    ddl: "CREATE UNIQUE INDEX ON lines (order_id, sku); CREATE UNIQUE INDEX ON lines (tenant_id, id)",
    lines: UPDATES,
    merges: 1,
  },
  {
    name: "unique index on an expression",
    ddl: "CREATE UNIQUE INDEX ON lines (lower(sku), order_id)",
    lines: UPDATES,
    merges: 0,
  },
  {
    name: "new row takes the key of a deleted one",
    lines: { create: [{ id: 3, sku: "again" }], delete: [{ id: 3 }] },
    merges: 0,
    code: "database_unique_violation",
  },
  {
    name: "trigger that changes a row",
    ddl: `CREATE FUNCTION up() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.note := (SELECT count(*) FROM lines WHERE qty > 10)::text; RETURN NEW; END $$;
      CREATE TRIGGER up BEFORE UPDATE ON lines FOR EACH ROW EXECUTE FUNCTION up();`,
    lines: UPDATES,
    merges: 0,
  },
  {
    name: "trigger that moves a row to another tenant",
    ddl: `CREATE FUNCTION up() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.tenant_id := 8; RETURN NEW; END $$;
      CREATE TRIGGER up BEFORE INSERT OR UPDATE ON lines FOR EACH ROW EXECUTE FUNCTION up();`,
    lines: UPDATES,
    merges: 0,
    code: "query_rule_violation",
  },
  {
    name: "rows that reference each other",
    ddl: "ALTER TABLE lines ADD FOREIGN KEY (product_id) REFERENCES lines (id); UPDATE lines SET product_id = 1 WHERE id = 3",
    lines: DELETES,
    merges: 0,
    code: "database_foreign_key_violation",
  },
  {
    name: "deletes that cascade",
    ddl: "CREATE TABLE parts (id int, line_id bigint REFERENCES lines (id) ON DELETE CASCADE); INSERT INTO parts VALUES (1, 1)",
    lines: DELETES,
    merges: 0,
  },
  {
    name: "deletes that are referenced",
    ddl: "CREATE TABLE parts (id int, line_id bigint REFERENCES lines (id)); INSERT INTO parts VALUES (1, 1)",
    lines: DELETES,
    merges: 1,
    code: "database_foreign_key_violation",
  },
  {
    name: "row security",
    ddl: "ALTER TABLE lines ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON lines USING (true)",
    lines: UPDATES,
    merges: 0,
  },
  {
    name: "times",
    lines: {
      create: [{ sku: "t", at: "2026-03-08T09:30:00Z" }],
      update: [
        { id: 1, at: "2026-03-08T01:30:00-05:00" },
        { id: 2, qty: 5 },
      ],
    },
    merges: 0,
  },
  {
    name: "string field on an enum column",
    ddl: "CREATE TYPE tone AS ENUM ('lo', 'hi'); ALTER TABLE lines ALTER note TYPE tone USING NULL",
    lines: {
      update: [
        { id: 1, note: "lo" },
        { id: 2, note: "hi" },
      ],
    },
    merges: 0,
  },
  {
    name: "string field on a fixed-length column",
    ddl: "ALTER TABLE lines ALTER note TYPE char(4) USING 'x'",
    lines: {
      update: [
        { id: 1, note: "ab  " },
        { id: 2, note: "" },
      ],
    },
    merges: 1,
  },
  {
    name: "identity column",
    ddl: "ALTER TABLE lines ALTER id DROP DEFAULT; ALTER TABLE lines ALTER id ADD GENERATED ALWAYS AS IDENTITY (START 50)",
    lines: MIXED,
    merges: 1,
  },
  {
    name: "partitioned table",
    ddl: `ALTER TABLE lines RENAME TO old_lines;
      CREATE TABLE lines (LIKE old_lines, PRIMARY KEY (id)) PARTITION BY RANGE (id);
      CREATE TABLE lines_0 PARTITION OF lines DEFAULT;
      INSERT INTO lines SELECT * FROM old_lines;
      CREATE SEQUENCE s START 100;
      ALTER TABLE lines ALTER id SET DEFAULT nextval('s');`,
    lines: MIXED,
    merges: 0,
  },
  {
    name: "rows of an inheriting table",
    ddl: `CREATE TABLE more_lines () INHERITS (lines);
      WITH moved AS (DELETE FROM ONLY lines RETURNING *) INSERT INTO more_lines SELECT * FROM moved;`,
    lines: UPDATES,
    merges: 0,
  },
  {
    name: "view over the table",
    ddl: "ALTER TABLE lines RENAME TO stored_lines; CREATE VIEW lines AS SELECT * FROM stored_lines",
    lines: UPDATES,
    merges: 0,
  },
];

for (const c of CASES) {
  void test(
    `child delta on PostgreSQL: ${c.name}`,
    { skip: !PG_URL },
    async () => {
      const real = await run(c);
      const ordered = await run(c, 16);
      assert.equal(ordered.merges.length, 0);
      assert.equal(ordered.code, c.code, "single-row statements");
      assert.equal(real.code, ordered.code, "same refusal");
      assert.deepEqual(real.rows, ordered.rows, "same stored rows");
      assert.equal(real.merges.length, c.merges, "MERGE statements");
      assert.deepEqual(
        real.previewed,
        real.merges,
        "preview shows the MERGE sent",
      );
      if (c.code === undefined) {
        assert.equal(
          real.previewKinds.length - 1,
          real.writes,
          "preview shows every write",
        );
        assert.equal(ordered.previewKinds.length - 1, ordered.writes);
      }
    },
  );
}

/** Few enough lines that the planner hashes the new ones and reads them backwards. */
const FEW =
  "TRUNCATE lines RESTART IDENTITY; INSERT INTO lines (tenant_id, order_id, sku) SELECT 7, 1, 'old' || i FROM generate_series(1, 25) i; INSERT INTO lines (tenant_id, order_id, sku) VALUES (8, 2, 'other'); ANALYZE lines;";
for (const [created, updated, deleted, merges] of [
  [2, 4, 0, 2],
  [3, 0, 1, 1],
  [2, 1, 0, 1],
  [3, 0, 0, 1],
  [20, 20, 2, 2],
  // The complete collection: the lines that it leaves out are deleted.
  [2, 4, "rest", 2],
  [2, 1, "rest", 2],
  [3, 0, "rest", 2],
  [20, 20, "rest", 2],
  [1, 4, "rest", 1],
] as const)
  void test(
    `new lines take their keys in order: ${created} new, ${updated} changed, ${deleted} deleted`,
    { skip: !PG_URL },
    async () => {
      const create = Array.from({ length: created }, (_, i) => ({
          sku: `new${i}`,
        })),
        update = Array.from({ length: updated }, (_, i) => ({
          id: i + 1,
          sku: `ch${i}`,
        })),
        full = deleted === "rest";
      const lines: Doc[] = [...create];
      update.forEach((row, i) => lines.splice(2 * i, 0, row));
      const c: Case = {
        name: "",
        ddl: FEW,
        options: { allowDelete: full },
        lines: full
          ? lines
          : {
              create,
              update,
              delete: Array.from({ length: deleted }, (_, i) => ({
                id: 25 - i,
              })),
            },
        merges,
      };
      const kept = full ? 0 : 25 - updated - deleted;
      for (const major of [undefined, 16]) {
        const { code, rows, merges: sent } = await run(c, major);
        assert.equal(code, undefined);
        assert.deepEqual(
          (rows as { sku: string }[]).map(({ sku }) => sku),
          [
            ...update.map(({ sku }) => sku),
            ...Array.from(
              { length: kept },
              (_, i) => `old${updated + i + 1}`,
            ),
            "other",
            ...create.map(({ sku }) => sku),
          ],
        );
        assert.equal(sent.length, major === undefined ? merges : 0);
      }
    },
  );

void test(
  "a refused child delta leaves the transaction of the host usable",
  { skip: !PG_URL },
  async () => {
    const schema = `merge_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new Pool({
      connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}`,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema};
        CREATE TABLE orders (id int PRIMARY KEY, tenant_id int, code text);
        CREATE TABLE lines (id serial PRIMARY KEY, tenant_id int, order_id int, sku text, qty int CHECK (qty > 0),
          price numeric, due date, at timestamptz, note text, status text, product_id int, author text);
        INSERT INTO orders VALUES (1, 7, 'A');
        INSERT INTO lines (tenant_id, order_id, qty) VALUES (7, 1, 1), (7, 1, 2);`);
      const repo = orders({ name: "", lines: null, merges: 0 });
      const session = createSession(new PostgreSQLAdapter(pool), { tenant: 7 });
      await session.transaction(async (tx) => {
        const cone = await repo
          .query(tx)
          .select("code", "lines.qty")
          .findCone(1);
        await assert.rejects(() =>
          tx.transaction(() =>
            cone.update({
              lines: {
                update: [
                  { id: 1, qty: 5 },
                  { id: 2, qty: -1 },
                ],
              },
            }),
          ),
        );
        await tx.adapter.transaction!(() =>
          cone.update({
            lines: {
              update: [
                { id: 1, qty: 6 },
                { id: 2, qty: 7 },
              ],
            },
          }),
        );
      });
      const { rows } = await pool.query("SELECT qty FROM lines ORDER BY id");
      assert.deepEqual(rows, [{ qty: 6 }, { qty: 7 }]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  },
);

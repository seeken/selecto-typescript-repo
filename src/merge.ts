import {
  Domain,
  Engine,
  Expr,
  Expression,
  SelectoRefusalError,
  type Adapter,
  type TrustedScope,
  type WriteCommand,
} from "@selecto/typescript";
import {
  compileDeltaMerge,
  type CompiledDeltaMerge,
  type DeltaMergeRow,
} from "@selecto/typescript/postgresql";

export interface MergeAdapter extends Adapter {
  serverMajor(): Promise<number>;
  executeCompiledDeltaMergeUnsafe(compiled: CompiledDeltaMerge): Promise<unknown>;
  /** The reference guards of a governed row, unless they need its own statement. */
  mergeCondition(
    command: WriteCommand,
  ): Pick<DeltaMergeRow, "condition"> | undefined;
}

/** The adapter when it can send `MERGE ... RETURNING merge_action()` (PostgreSQL 17+). */
export async function mergeAdapter(
  adapter: Adapter,
): Promise<MergeAdapter | undefined> {
  const candidate = adapter as Partial<MergeAdapter>;
  return typeof candidate.serverMajor === "function" &&
    typeof candidate.executeCompiledDeltaMergeUnsafe === "function" &&
    (await candidate.serverMajor()) >= 17
    ? (candidate as MergeAdapter)
    : undefined;
}

/** The tenant of an engine, which a tenant binding compares in every operation. */
export function engineTenant(engine: Engine): Pick<TrustedScope, "tenant"> {
  const { tenant } = engine.scope;
  return tenant === undefined ? {} : { tenant };
}

// Field types a MERGE stores and compares exactly as a single-row statement
// does, with the column types that hold them. Every other type, timestamps
// included, is left to single-row statements and their value conversion.
const COLUMN_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
  ["integer", ["int2", "int4", "int8"]],
  ["decimal", ["numeric"]],
  ["boolean", ["bool"]],
  ["string", ["text", "varchar", "bpchar"]],
  ["date", ["date"]],
]);

const MAX_PARAMETERS = 60_000;

/** A MERGE for the child rows of one group, to send where `tableAllowsMerge`. */
export interface MergePlan {
  readonly compiled: CompiledDeltaMerge;
  readonly rows: readonly DeltaMergeRow[];
}

/**
 * One MERGE for `commands`, or `undefined` when they have to run one by one.
 *
 * The rows are read from the commands as the child Engine governs them, so
 * they hold its tenant, required filters and host-bound values. A command the
 * Engine refuses, or one that needs more than plain values and equalities
 * (data rules, a required revision, the reference check of a key, nested
 * collections, an expression), yields `undefined`. The caller then sends single-row
 * statements, which report every refusal.
 */
export async function planMerge(
  adapter: MergeAdapter,
  engine: Engine,
  commands: readonly WriteCommand[],
): Promise<MergePlan | undefined> {
  const { domain } = engine;
  if (commands.length < 2 || !plainDomain(domain)) return undefined;
  const rows: DeltaMergeRow[] = [];
  for (const [index, command] of commands.entries()) {
    let governed: WriteCommand;
    try {
      governed = await engine.governedWrite(command);
    } catch (error) {
      if (error instanceof SelectoRefusalError) return undefined;
      throw error;
    }
    const row = mergeRow(domain, governed, `row_${index}`);
    const guarded = adapter.mergeCondition(governed);
    if (!row || !guarded) return undefined;
    rows.push({ ...row, ...guarded });
  }
  const compiled = compileDeltaMerge({
    relation: domain.table,
    fieldTypes: Object.fromEntries(domain.fields),
    rows,
    returning: [domain.primaryKey],
  });
  if (!compiled || compiled.params.length > MAX_PARAMETERS) return undefined;
  return { compiled, rows };
}

/**
 * Runs `write` where the table allows the MERGE, both under one savepoint of
 * the caller's transaction, and says whether it ran. Otherwise nothing has been
 * written and the rows are to be sent one by one. The table is looked at anew
 * for each MERGE, so nothing about it is kept that a later change could make
 * wrong. The look also locks it until the transaction ends, against a change of
 * its columns or name.
 */
export async function withMerge(
  adapter: MergeAdapter,
  engine: Engine,
  plan: MergePlan,
  write: () => Promise<unknown>,
): Promise<boolean> {
  const tenant = engineTenant(engine);
  try {
    // A view has no row identity to look up, which fails the query. The
    // savepoint keeps that failure out of the caller's transaction.
    return await adapter.transaction!(async () => {
      if (!(await tableAllowsMerge(adapter, tenant, engine.domain, plan.rows)))
        return false;
      await write();
      return true;
    }, tenant);
  } catch (error) {
    if (mergeRetryable(error)) return false;
    throw error;
  }
}

/**
 * Whether single-row statements should run after a failure that was rolled
 * back: they name the row and constraint at fault. A lost connection, a
 * timeout, a deadlock or a serialization failure is reported as it is.
 */
function mergeRetryable(error: unknown): boolean {
  return (
    error instanceof SelectoRefusalError &&
    (error.code === "cardinality_mismatch" ||
      error.code === "query_error" ||
      /^database_\w+_violation$/.test(error.code))
  );
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function plainDomain(domain: Domain): boolean {
  const writes = record(domain.writes);
  return (
    domain.rules === undefined &&
    record(writes.row_revision).required !== true &&
    Object.keys(record(writes.relationships)).length === 0
  );
}

function mergeRow(
  domain: Domain,
  command: WriteCommand,
  rowId: string,
): DeltaMergeRow | undefined {
  const { operation, metadata } = command;
  if (
    operation === "upsert" ||
    command.expectedCount !== 1 ||
    command.queryEnforcement !== undefined ||
    metadata.row_revision !== undefined
  )
    return undefined;

  const assignments: Record<string, unknown> = {};
  for (const [field, value] of command.assignments) {
    if (value !== null && !plainValue(domain, field, value)) return undefined;
    assignments[field] = value;
  }
  if (operation === "insert") {
    // A new row is inside its scope only through the values it assigns.
    const scope = equalities(command.predicate, command.scopePredicate);
    if (
      !scope ||
      [...scope].some(([field, value]) => !sameValue(assignments[field], value))
    )
      return undefined;
    return { rowId, op: "insert", assignments };
  }

  const match = equalities(command.predicate, command.scopePredicate);
  const bound = metadata.storage_post_image_scope;
  const kept = equalities(bound instanceof Expression ? bound : undefined);
  if (
    !match?.has(domain.primaryKey) ||
    !kept ||
    [...match].some(
      ([field, value]) =>
        Object.hasOwn(assignments, field) ||
        !plainValue(domain, field, value) ||
        // CHAR(n) ignores trailing spaces, TEXT does not.
        (typeof value === "string" && value.endsWith(" ")),
    ) ||
    // An updated row stays inside its scope because it keeps what it matched.
    [...kept].some(
      ([field, value]) =>
        !match.has(field) || !sameValue(match.get(field), value),
    )
  )
    return undefined;
  return {
    rowId,
    op: operation,
    match: Object.fromEntries(match),
    ...(operation === "update" ? { assignments } : {}),
  };
}

/** The fields and values of predicates that are only `field = value`, ANDed. */
function equalities(
  ...predicates: readonly (Expression | undefined)[]
): Map<string, unknown> | undefined {
  const values = new Map<string, unknown>();
  const pending = predicates.filter((item) => item !== undefined);
  while (pending.length > 0) {
    const item = pending.pop()!;
    if (item.kind === "and") {
      pending.push(...(item.arguments[0] as readonly Expression[]));
      continue;
    }
    if (item.kind !== "eq") return undefined;
    const [left, right] = item.arguments as readonly Expression[];
    if (left?.kind !== "field" || right?.kind !== "literal") return undefined;
    const field = left.arguments[0] as string;
    const value = right.arguments[0];
    if (values.has(field) && !sameValue(values.get(field), value))
      return undefined;
    values.set(field, value);
  }
  return values;
}

function sameValue(left: unknown, right: unknown): boolean {
  const integral = (value: unknown): boolean =>
    typeof value === "bigint" || Number.isSafeInteger(value);
  return (
    left === right ||
    (integral(left) && integral(right) && String(left) === String(right))
  );
}

function plainValue(domain: Domain, field: string, value: unknown): boolean {
  switch (domain.fields.get(field)) {
    case "integer":
      return (
        typeof value === "bigint" ||
        Number.isSafeInteger(value) ||
        (typeof value === "string" && /^(?:0|-?[1-9]\d{0,17})$/.test(value))
      );
    case "decimal":
      return (
        typeof value === "bigint" ||
        Number.isFinite(value) ||
        (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value))
      );
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "date":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
    default:
      return false;
  }
}

const COLUMNS = new Domain({
  name: "postgresql_columns",
  table: "pg_attribute",
  primaryKey: "attnum",
  fields: {
    attrelid: "integer",
    attname: "string",
    attnum: "integer",
    atttypid: "integer",
    attcollation: "integer",
  },
  associations: {
    type: {
      table: "pg_type",
      fields: { oid: "integer", typname: "string", typnamespace: "integer" },
      ownerKey: "atttypid",
      relatedKey: "oid",
      joinType: "inner",
      cardinality: "one",
    },
    relation: {
      table: "pg_class",
      fields: {
        oid: "integer",
        relkind: "string",
        relhasrules: "boolean",
        relhassubclass: "boolean",
        relrowsecurity: "boolean",
      },
      ownerKey: "attrelid",
      relatedKey: "oid",
      joinType: "inner",
      cardinality: "one",
    },
    triggers: {
      table: "pg_trigger",
      fields: { tgrelid: "integer", tgisinternal: "boolean" },
      ownerKey: "attrelid",
      relatedKey: "tgrelid",
      cardinality: "many",
    },
    parents: {
      table: "pg_inherits",
      fields: { inhrelid: "integer" },
      ownerKey: "attrelid",
      relatedKey: "inhrelid",
      cardinality: "many",
    },
    references: {
      table: "pg_constraint",
      fields: {
        conrelid: "integer",
        confrelid: "integer",
        contype: "string",
        confdeltype: "string",
      },
      ownerKey: "attrelid",
      relatedKey: "confrelid",
      cardinality: "many",
    },
    indexes: {
      table: "pg_index",
      fields: {
        indexrelid: "integer",
        indrelid: "integer",
        indkey: "string",
        indnkeyatts: "integer",
        indpred: "string",
        indisunique: "boolean",
        indisexclusion: "boolean",
      },
      ownerKey: "attrelid",
      relatedKey: "indrelid",
      cardinality: "many",
    },
    self_references: {
      table: "pg_constraint",
      fields: { conrelid: "integer", confrelid: "integer", contype: "string" },
      ownerKey: "attrelid",
      relatedKey: "confrelid",
      cardinality: "many",
      conditions: [{ left: "attrelid", op: "eq", right: "conrelid" }],
    },
  },
});

const PG_CATALOG = 11;
const DEFAULT_COLLATION = 100;

/**
 * Whether one MERGE has the outcome of the same rows written one by one. It
 * may not on a table with triggers, rules, row security, inheritance or a
 * reference to itself, with a column of another type than its field, or when
 * the rows' order could decide a unique conflict or a cascade.
 *
 * The table is found through one of its rows, by the name the MERGE itself
 * uses. An empty table is therefore written one row at a time.
 */
async function tableAllowsMerge(
  adapter: Adapter,
  tenant: Pick<TrustedScope, "tenant">,
  domain: Domain,
  rows: readonly DeltaMergeRow[],
): Promise<boolean> {
  const inserts = rows.some((row) => row.op === "insert");
  const updates = rows.some((row) => row.op === "update");
  const deletes = rows.some((row) => row.op === "delete");
  const matched = new Set(rows.flatMap((row) => Object.keys(row.match ?? {})));
  const assigned = new Set(
    rows.flatMap((row) => Object.keys(row.assignments ?? {})),
  );

  const table = new Domain({
    name: "postgresql_table",
    table: domain.table,
    primaryKey: "tableoid",
    fields: { tableoid: "integer" },
  });
  // Rows that are only inserted go in the order given, and rows that are only
  // deleted cannot conflict. Any other mix may reach a unique index in an
  // order of the planner's choosing, so its indexes come beside each column.
  const ordered = updates || (inserts && deletes);
  const catalog = new Engine(COLUMNS, adapter, tenant);
  let query = catalog
    .query()
    .select(
      "attname",
      "attnum",
      "attcollation",
      "type.typname",
      ...(ordered
        ? [
            "indexes.indexrelid",
            "indexes.indkey",
            "indexes.indnkeyatts",
            "indexes.indpred",
            "indexes.indisunique",
            "indexes.indisexclusion",
          ]
        : []),
    )
    .where(
      Expr.in("attname", ...new Set([...matched, ...assigned, domain.primaryKey])),
    )
    .where(
      Expr.compareAny("eq", "attrelid", table, (source) =>
        source.select("tableoid").limit(1),
      ),
    )
    .where(Expr.eq("type.typnamespace", PG_CATALOG))
    .where(Expr.eq("relation.relkind", "r"))
    .where(Expr.eq("relation.relhasrules", false))
    .where(Expr.eq("relation.relhassubclass", false))
    .where(Expr.eq("relation.relrowsecurity", false))
    .where(Expr.not(Expr.exists("triggers", Expr.eq("tgisinternal", false))))
    .where(Expr.not(Expr.exists("parents")))
    .where(Expr.not(Expr.exists("self_references", Expr.eq("contype", "f"))));
  if (deletes)
    query = query.where(
      Expr.not(
        Expr.exists("references", Expr.in("confdeltype", "c", "n", "d")),
      ),
    );
  const found = await catalog.all(query);
  const columns = new Map(
    found.rows.map(([name, number, collation, type]) => [
      String(name),
      {
        number: String(number),
        collation: Number(collation),
        type: String(type),
      },
    ]),
  );
  for (const field of new Set([...matched, ...assigned])) {
    const column = columns.get(field);
    const kind = domain.fields.get(field)!;
    if (
      !column ||
      !COLUMN_TYPES.get(kind)?.includes(column.type) ||
      (matched.has(field) &&
        kind === "string" &&
        column.collation !== DEFAULT_COLLATION)
    )
      return false;
  }

  if (!ordered) return true;
  const key = columns.get(domain.primaryKey)?.number;
  const written = new Set([...assigned].map((f) => columns.get(f)!.number));
  const indexes = new Map(
    found.rows.map(([, , , , id, ...index]) => [String(id), index]),
  );
  return [...indexes.values()].every((index) => {
    const [attributes, size, predicate, unique, exclusion] = index;
    if (unique !== true && exclusion !== true) return true;
    const keys = String(attributes).split(" ").slice(0, Number(size));
    // Rows with keys of their own never meet in an index that holds the key.
    if (unique === true && key !== undefined && keys.includes(key))
      return !written.has(key);
    return (
      !inserts &&
      predicate === null &&
      !keys.some((number) => number === "0" || written.has(number))
    );
  });
}

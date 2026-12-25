import {
  Domain,
  Expr,
  Expression,
  SelectoRefusalError,
  filterFields,
  type Association,
} from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";

export type QueryMode = "rows" | "cone";

/** Where a relation is read: the domain a query is for, and the path from its root, dot included. */
interface Level {
  readonly root: Domain;
  readonly path: string;
}

/**
 * Whether the root domain hides, internalizes or redacts the field on the path of
 * the level. A name that the root domain does not declare is no withheld field.
 */
function withholds({ root, path }: Level, field: string): boolean {
  try {
    return !root.isPublicField(root.fullPath(path + field));
  } catch (error) {
    if (error instanceof SelectoRefusalError) return false;
    throw error;
  }
}

export interface RimSpec {
  readonly name: string;
  readonly association: Association;
  readonly fields: readonly string[];
  readonly nestedRims: ReadonlyMap<string, RimSpec>;
}

export interface NormalizedWriteRel {
  readonly writable: boolean;
  readonly cardinality: "one" | "many";
  readonly ownership: string;
  /** Each child row belongs to one parent row, by the key the relationship declares. */
  readonly owned: boolean;
  /** Child fields to which the association gives one value; `domain` requires those values. */
  readonly fixed: readonly string[];
  /**
   * The association has conditions that `domain` cannot express: compared
   * fields, scope keys, a join table, or a field it does not declare. Only a
   * query on the parent tells which rows it relates.
   */
  readonly joined: boolean;
  /**
   * The tenant columns of both domains, which are compared although the
   * association names no scope keys. A session's own tenant limits both.
   */
  readonly tenants?: { readonly parent: string; readonly child: string };
  readonly allowedOps: readonly string[];
  readonly parentKey: string;
  readonly childKey: string;
  readonly identityFields: readonly string[];
  readonly maxItems?: number;
  readonly domain: Domain;
}

export interface ChildSpec {
  readonly name: string;
  readonly rel: NormalizedWriteRel;
  readonly writable: boolean;
  readonly parentKey: string;
  readonly childKey: string;
  readonly domain: Domain;
  readonly spec: Spec;
}

export interface Spec {
  readonly domain: Domain;
  readonly primaryKey: string;
  readonly rootFields: readonly string[];
  /** Fields read to attach child collections and left out of the rows. */
  readonly linkFields: readonly string[];
  /**
   * The stored fields that the root domain withholds here. A cone never shows
   * them, and holds those of its root to compare and copy in a write.
   */
  readonly withheldFields: readonly string[];
  readonly selectedRootFields: ReadonlySet<string>;
  readonly rawSelects: readonly Expression[];
  readonly rims: ReadonlyMap<string, RimSpec>;
  readonly children: ReadonlyMap<string, ChildSpec>;
  readonly updatableRelationships: readonly string[];
}

export interface SpecQueryInput {
  readonly selected: readonly string[];
  readonly selectExprs: readonly Expression[];
  readonly predicates: readonly Expression[];
  readonly groupBy: readonly string[];
  readonly distinct: boolean;
  readonly orderBy?: readonly { readonly field: string }[];
}

export interface ChildDomainRegistry {
  readonly childDomains?: Readonly<Record<string, Domain>>;
}

/**
 * Whether a relationship owns its children by a declared key that names one
 * parent row, and the association goes by the same key.
 */
function ownedByKey(
  parent: Domain,
  rel: Record<string, unknown>,
  association: Association | undefined,
): boolean {
  const declared = (...names: string[]): string | undefined =>
    names
      .map((name) => rel[name])
      .find((key): key is string => typeof key === "string" && key !== "");
  const parentKey = declared("parent_key", "parentKey") ?? parent.primaryKey;
  const childKey = declared("child_key", "childKey", "foreign_key");
  if (
    childKey === undefined ||
    (association !== undefined &&
      (association.through !== undefined ||
        association.ownerKey !== parentKey ||
        association.relatedKey !== childKey))
  )
    return false;
  return uniqueParentKey(parent, parentKey);
}

function uniqueParentKey(parent: Domain, parentKey: string): boolean {
  // A key that several parents may have would mix their children.
  const upsert = asRecord(asRecord(parent.writes?.operations)?.upsert);
  const targets = upsert?.conflict_targets;
  return (
    parentKey === parent.primaryKey ||
    (Array.isArray(targets) &&
      targets.some(
        (target) =>
          Array.isArray(target) &&
          target.length === 1 &&
          target[0] === parentKey,
      ))
  );
}

/**
 * The child domain limited by the association's fixed conditions, so that every
 * read, match and stored row of the child satisfies them.
 */
function relatedDomain(
  parent: Domain,
  child: Domain,
  association: Association | undefined,
): Pick<NormalizedWriteRel, "domain" | "fixed" | "joined" | "tenants"> {
  if (!association) {
    return {
      domain: child,
      fixed: [],
      joined: false,
      ...(parent.tenantField && child.tenantField
        ? { tenants: { parent: parent.tenantField, child: child.tenantField } }
        : {}),
    };
  }
  const { sourceScopeKey, targetScopeKey, scopeInferred } = association;
  const conditions = Object.entries(association.where);
  // A list compares the field with another one.
  const fixed = conditions.filter(
    ([field, value]) => child.fields.has(field) && !Array.isArray(value),
  );
  return {
    domain:
      fixed.length === 0
        ? child
        : child.withRequiredPredicate(
            Expr.all(
              ...fixed.map(([field, value]) =>
                value === null ? Expr.isNull(field) : Expr.eq(field, value),
              ),
            ),
          ),
    fixed: fixed.map(([field]) => field),
    joined:
      fixed.length < conditions.length ||
      (association.conditions?.length ?? 0) > 0 ||
      association.through !== undefined ||
      (sourceScopeKey !== undefined && scopeInferred !== true),
    ...(scopeInferred && sourceScopeKey && targetScopeKey
      ? { tenants: { parent: sourceScopeKey, child: targetScopeKey } }
      : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getWriteRelationships(
  domain: Domain,
  registry?: ChildDomainRegistry,
): ReadonlyMap<string, NormalizedWriteRel> {
  const out = new Map<string, NormalizedWriteRel>();
  const writes = asRecord(domain.writes);
  const rels = asRecord(writes?.relationships);
  if (!rels) return out;

  for (const [name, raw] of Object.entries(rels)) {
    const rec = asRecord(raw);
    if (!rec) continue;
    let childDomain: Domain | undefined = registry?.childDomains?.[name];
    if (!childDomain) {
      if (rec.domain instanceof Domain) {
        childDomain = rec.domain;
      } else if (asRecord(rec.domain)) {
        childDomain = Domain.parse(rec.domain);
      }
    }
    if (!childDomain) continue;

    const assoc = domain.associations.get(name);
    const parentKey =
      (typeof rec.parent_key === "string" && rec.parent_key) ||
      (typeof rec.parentKey === "string" && rec.parentKey) ||
      assoc?.ownerKey ||
      domain.primaryKey;
    const childKey =
      (typeof rec.child_key === "string" && rec.child_key) ||
      (typeof rec.childKey === "string" && rec.childKey) ||
      (typeof rec.foreign_key === "string" && rec.foreign_key) ||
      assoc?.relatedKey ||
      "";
    const rawOps = Array.isArray(rec.allowed_ops)
      ? rec.allowed_ops
      : Array.isArray(rec.allowedOps)
        ? rec.allowedOps
        : [];
    const allowedOps = rawOps
      .filter((op): op is string => typeof op === "string")
      .map((op) => op.toLowerCase());
    const rawIds = Array.isArray(rec.identity_fields)
      ? rec.identity_fields
      : Array.isArray(rec.identityFields)
        ? rec.identityFields
        : [childDomain.primaryKey];
    const identityFields = rawIds.filter(
      (id): id is string => typeof id === "string",
    );
    const maxItems =
      typeof rec.max_items === "number"
        ? rec.max_items
        : typeof rec.maxItems === "number"
          ? rec.maxItems
          : undefined;

    const ownership = typeof rec.ownership === "string" ? rec.ownership : "";
    const ownsChildren = ownership === "owned" || ownership === "composition";
    out.set(name, {
      writable:
        ownsChildren &&
        (rec.writable === true || rec.enabled === true) &&
        uniqueParentKey(domain, parentKey),
      cardinality: rec.cardinality === "one" ? "one" : "many",
      ownership,
      owned: ownsChildren && ownedByKey(domain, rec, assoc),
      allowedOps,
      parentKey,
      childKey,
      identityFields,
      ...(maxItems === undefined ? {} : { maxItems }),
      ...relatedDomain(domain, childDomain, assoc),
    });
  }
  return out;
}

export function buildSpec(
  domain: Domain,
  q: SpecQueryInput,
  mode: QueryMode,
  registry?: ChildDomainRegistry,
): Spec {
  if (mode === "cone") {
    if (q.groupBy.length > 0) {
      throw new RepoError(
        REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
        "cones cannot be loaded from GROUP BY queries; use rows() instead",
        { reason: "group_by" },
      );
    }
    if (q.distinct) {
      throw new RepoError(
        REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
        "cones cannot be loaded from DISTINCT queries; use rows() instead",
        { reason: "distinct" },
      );
    }
    if (q.selectExprs.length > 0) {
      throw new RepoError(
        REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
        "computed or aggregate expressions are not allowed on editable cones; use rows() instead",
        { reason: "non_column_selection" },
      );
    }
    if (hasToManyPredicate(domain, q.predicates, registry)) {
      throw new RepoError(
        REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
        "direct to-many WHERE filters are not allowed on editable cones; use rows() or whereExists()",
        { reason: "to_many_filter" },
      );
    }
  }

  const top: Level = { root: domain, path: "" };
  checkPublic(top, q, mode, registry);
  if (q.distinct) checkDistinct(q);

  const fields =
    q.selected.length > 0 || q.selectExprs.length > 0
      ? q.selected
      : q.groupBy.length > 0
        ? q.groupBy
        : [...domain.fields.keys()].filter((field) => !withholds(top, field));

  return buildSpecForDomain(
    top,
    domain,
    fields,
    q.selectExprs,
    mode,
    registry,
    q.groupBy.length > 0
      ? new Set(q.groupBy)
      : q.distinct
        ? new Set(fields)
        : undefined,
  );
}

/**
 * Refuses what a query may not do with a field that the domain withholds. Host
 * code may still name one of the root or of a to-one relation in read-only rows.
 */
function checkPublic(
  top: Level,
  { selected, orderBy }: SpecQueryInput,
  mode: QueryMode,
  registry?: ChildDomainRegistry,
): void {
  const { root } = top;
  if (root.primaryKey && withholds(top, root.primaryKey)) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ARGUMENT,
      "the domain must declare a public primary key",
      { domain: root.name },
    );
  }
  const toMany = toManyRelations(root, registry);
  for (const field of selected) {
    if (
      withholds(top, field) &&
      (mode === "cone" || toMany.has(field.split(".")[0]!))
    ) {
      throw new RepoError(
        REPO_ERROR_CODES.QUERY_NOT_UPDATABLE,
        `field ${field} is not a public field of this domain`,
        { field, reason: "private_field_selection" },
      );
    }
  }
  for (const { field } of orderBy ?? []) {
    if (withholds(top, field)) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `field ${field} is not a public field of this domain`,
        { field },
      );
    }
  }
}

/** DISTINCT rows are read by grouping on every output, so each has to be a column. */
function checkDistinct(q: SpecQueryInput): void {
  const refuse = (message: string, reason: string): never => {
    throw new RepoError(REPO_ERROR_CODES.INVALID_ARGUMENT, message, { reason });
  };
  if (q.groupBy.length > 0) {
    refuse(
      "distinct() cannot be combined with groupBy(); grouped rows are distinct when every grouped field is selected",
      "distinct_group_by",
    );
  }
  if (q.selectExprs.some((expr) => expr.kind !== "field")) {
    refuse(
      "distinct() supports selected fields only, not computed or aggregate expressions",
      "distinct_expression",
    );
  }
}

// Expression kinds that reduce rows, and kinds that hold such an expression
// without reducing the rows of the query that selects them.
const AGGREGATE_KINDS: ReadonlySet<string> = new Set([
  "count",
  "count_field",
  "count_distinct",
  "count_bucket",
  "sum",
  "sum_zero",
  "avg",
  "min",
  "max",
  "true_count",
  "false_count",
  "true_percentage",
  "ratio_of_sums",
  "grouping",
  "dimension_display",
  "stddev_samp",
  "stddev_pop",
  "var_samp",
  "var_pop",
]);
const ROW_KINDS: ReadonlySet<string> = new Set([
  "window",
  "related_collection",
  "related_rows",
  "related_values",
]);

export function isAggregate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(isAggregate);
  if (!(value instanceof Expression)) return false;
  if (AGGREGATE_KINDS.has(value.kind)) return true;
  return !ROW_KINDS.has(value.kind) && value.arguments.some(isAggregate);
}

function refuseDuplicateOutput(name: string): never {
  throw new RepoError(
    REPO_ERROR_CODES.INVALID_ARGUMENT,
    `two selected outputs are named ${name}; rename one with .as()`,
    { output: name, reason: "duplicate_output" },
  );
}

/** Refuses a second output of one name, which would overwrite the first in a row object. */
export function checkOutputNames(names: Iterable<string>): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) refuseDuplicateOutput(name);
    seen.add(name);
  }
}

function buildSpecForDomain(
  level: Level,
  domain: Domain,
  fields: readonly string[],
  rawExprs: readonly Expression[],
  mode: QueryMode,
  registry?: ChildDomainRegistry,
  groupedFields?: ReadonlySet<string>,
): Spec {
  const pk = domain.primaryKey;
  const writeRels = getWriteRelationships(domain, registry);

  const rootFields: string[] = [];
  const selectedRootFields = new Set<string>();
  const rimPaths = new Map<string, string[]>();
  const childPaths = new Map<string, string[]>();

  for (const item of fields) {
    const dot = item.indexOf(".");
    if (dot === -1) {
      if (!domain.fields.has(item)) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_FIELD,
          `unknown field ${item}`,
          { field: item },
        );
      }
      if (!selectedRootFields.has(item)) {
        selectedRootFields.add(item);
        rootFields.push(item);
      }
      continue;
    }

    const relName = item.slice(0, dot);
    const rest = item.slice(dot + 1);
    const assoc = domain.associations.get(relName);
    const wrel = writeRels.get(relName);

    if (wrel && wrel.cardinality === "many") {
      const list = childPaths.get(relName) ?? [];
      list.push(rest);
      childPaths.set(relName, list);
    } else if (assoc && assoc.cardinality === "many") {
      const list = childPaths.get(relName) ?? [];
      list.push(rest);
      childPaths.set(relName, list);
    } else if (assoc) {
      const list = rimPaths.get(relName) ?? [];
      list.push(rest);
      rimPaths.set(relName, list);
    } else {
      throw new RepoError(
        REPO_ERROR_CODES.UNKNOWN_RELATIONSHIP,
        `unknown relationship ${relName}`,
        { relationship: relName },
      );
    }
  }

  if (
    pk &&
    !selectedRootFields.has(pk) &&
    rawExprs.length === 0 &&
    groupedFields === undefined
  ) {
    rootFields.unshift(pk);
  }

  const rims = new Map<string, RimSpec>();
  for (const [relName, subPaths] of rimPaths) {
    const assoc = domain.associations.get(relName)!;
    const rimFields: string[] = [];
    const seen = new Set<string>();
    for (const p of subPaths) {
      if (p.includes(".")) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_RELATIONSHIP,
          `nested rim path ${relName}.${p} requires direct association declaration`,
          { relationship: relName, path: p },
        );
      }
      if (!assoc.fields.has(p)) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_FIELD,
          `unknown field ${p} on rim ${relName}`,
          { relationship: relName, field: p },
        );
      }
      if (!seen.has(p)) {
        seen.add(p);
        rimFields.push(p);
      }
    }
    rims.set(relName, {
      name: relName,
      association: assoc,
      fields: rimFields,
      nestedRims: new Map(),
    });
  }

  const children = new Map<string, ChildSpec>();
  for (const [relName, subPaths] of childPaths) {
    const wrel = writeRels.get(relName);
    if (!wrel) {
      throw new RepoError(
        REPO_ERROR_CODES.UNKNOWN_RELATIONSHIP,
        `child relationship ${relName} must declare a child Domain`,
        { relationship: relName },
      );
    }
    const below: Level = {
      root: level.root,
      path: `${level.path}${relName}.`,
    };
    if (
      withholds(below, wrel.domain.primaryKey) ||
      withholds(below, wrel.childKey)
    ) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `relationship ${relName} needs a public primary key and parent key`,
        { relationship: relName },
      );
    }
    const childSpec = buildSpecForDomain(
      below,
      wrel.domain,
      subPaths,
      [],
      mode,
      undefined,
    );
    const childRootFields = childSpec.rootFields.includes(wrel.childKey)
      ? childSpec.rootFields
      : [wrel.childKey, ...childSpec.rootFields];
    const finalizedChildSpec: Spec = {
      ...childSpec,
      rootFields: childRootFields,
    };
    children.set(relName, {
      name: relName,
      rel: wrel,
      writable: wrel.writable,
      parentKey: wrel.parentKey,
      childKey: wrel.childKey,
      domain: wrel.domain,
      spec: finalizedChildSpec,
    });
  }

  const linkFields: string[] = [];
  for (const child of children.values()) {
    const key = child.parentKey;
    if (rootFields.includes(key) || linkFields.includes(key)) continue;
    if (mode === "cone" && !withholds(level, key)) {
      rootFields.push(key);
      continue;
    }
    if (groupedFields ? !groupedFields.has(key) : rawExprs.some(isAggregate)) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `child collection ${child.name} needs one row per ${key}; select ${key}, and group by it where the query is grouped`,
        { relationship: child.name, field: key, reason: "child_parent_key" },
      );
    }
    linkFields.push(key);
  }

  // Expressions without a name of their own are checked once the query has named them.
  checkOutputNames([
    ...rootFields,
    ...rims.keys(),
    ...children.keys(),
    ...rawExprs.flatMap((expr) => {
      if (expr.aliasName) return [expr.aliasName];
      return expr.kind === "field"
        ? [String(expr.arguments[0]).split(".").at(-1)!]
        : [];
    }),
  ]);

  const updatableRelationships = [...children.values()]
    .filter((c) => c.writable)
    .map((c) => c.name)
    .sort();

  return {
    domain,
    primaryKey: pk,
    rootFields,
    linkFields,
    withheldFields: [...domain.fields.keys()].filter(
      (field) =>
        domain.computedValue(field) === undefined && withholds(level, field),
    ),
    selectedRootFields,
    rawSelects: [...rawExprs],
    rims,
    children,
    updatableRelationships,
  };
}

function toManyRelations(
  domain: Domain,
  registry?: ChildDomainRegistry,
): ReadonlySet<string> {
  return new Set(
    [...domain.associations, ...getWriteRelationships(domain, registry)]
      .filter(([, { cardinality }]) => cardinality === "many")
      .map(([name]) => name),
  );
}

function hasToManyPredicate(
  domain: Domain,
  predicates: readonly Expression[],
  registry?: ChildDomainRegistry,
): boolean {
  const toMany = toManyRelations(domain, registry);
  for (const pred of predicates) {
    for (const field of filterFields(pred)) {
      const dot = field.indexOf(".");
      if (dot > 0 && toMany.has(field.slice(0, dot))) {
        return true;
      }
    }
  }
  return false;
}

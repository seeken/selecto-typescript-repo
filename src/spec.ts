import {
  Domain,
  filterFields,
  type Association,
  type Expression,
} from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";

export type QueryMode = "rows" | "cone";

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
}

export interface ChildDomainRegistry {
  readonly childDomains?: Readonly<Record<string, Domain>>;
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

    out.set(name, {
      writable: rec.writable === true || rec.enabled === true,
      cardinality: rec.cardinality === "one" ? "one" : "many",
      ownership:
        typeof rec.ownership === "string" ? rec.ownership : "owned",
      allowedOps,
      parentKey,
      childKey,
      identityFields,
      ...(maxItems === undefined ? {} : { maxItems }),
      domain: childDomain,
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

  const fields =
    q.selected.length === 0 && q.selectExprs.length === 0
      ? [...domain.fields.keys()]
      : [...q.selected];

  return buildSpecForDomain(domain, fields, q.selectExprs, mode, registry);
}

function buildSpecForDomain(
  domain: Domain,
  fields: readonly string[],
  rawExprs: readonly Expression[],
  mode: QueryMode,
  registry?: ChildDomainRegistry,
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

  if (pk && !selectedRootFields.has(pk) && rawExprs.length === 0) {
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
    const childSpec = buildSpecForDomain(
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

  const updatableRelationships = [...children.values()]
    .filter((c) => c.writable)
    .map((c) => c.name)
    .sort();

  return {
    domain,
    primaryKey: pk,
    rootFields,
    selectedRootFields,
    rawSelects: [...rawExprs],
    rims,
    children,
    updatableRelationships,
  };
}

function hasToManyPredicate(
  domain: Domain,
  predicates: readonly Expression[],
  registry?: ChildDomainRegistry,
): boolean {
  const toMany = new Set<string>();
  for (const [name, assoc] of domain.associations) {
    if (assoc.cardinality === "many") toMany.add(name);
  }
  for (const [name, rel] of getWriteRelationships(domain, registry)) {
    if (rel.cardinality === "many") toMany.add(name);
  }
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

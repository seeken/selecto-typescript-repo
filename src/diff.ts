import type { Domain } from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import { withChildTenant } from "./related.js";
import type { Session } from "./session.js";
import { getWriteRelationships, type ChildSpec, type Spec } from "./spec.js";
import { canonicalId, checkValue, checkValues } from "./value.js";

export interface RepoPolicy {
  readonly modes?: Readonly<Record<string, readonly string[]>>;
  readonly bindOnCreate?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly maxItems?: Readonly<Record<string, number>>;
  readonly childDomains?: Readonly<Record<string, Domain>>;
}

export interface UpdateOptions {
  readonly ifMatch?: string;
  readonly requireIfMatch?: boolean;
  readonly allowDelete?: boolean;
  readonly mode?: "full_set" | "append_only";
}

export interface ChildDelta {
  readonly create: readonly Record<string, unknown>[];
  readonly update: readonly Record<string, unknown>[];
  readonly delete: readonly Record<string, unknown>[];
}

export interface DiffResult {
  readonly rootSet: Readonly<Record<string, unknown>>;
  readonly children: Readonly<Record<string, ChildDelta>>;
  readonly noOp: boolean;
}

export interface DiffableCone {
  readonly spec: Spec;
  readonly policy: RepoPolicy;
  readonly rowRevision: string;
  readonly original: Readonly<Record<string, unknown>>;
  /** Whose tenant new children have. Without one, a given tenant is kept as in an unscoped session. */
  readonly session?: Pick<Session, "tenant" | "unscoped">;
}

type Values = Readonly<Record<string, unknown>>;
type ReadRow = Pick<DiffableCone, "original">;

// Kept beside the cones, so that no property of a cone shows a withheld value.
const heldValues = new WeakMap<ReadRow, Values>();

/** Keeps stored values of the root that were read with a cone and are not shown. */
export function holdValues(cone: ReadRow, values: Values): void {
  heldValues.set(cone, values);
}

export function valuesHeld(cone: ReadRow): Values | undefined {
  return heldValues.get(cone);
}

/** A root value that was read with the cone, shown or not. */
export function storedValue(cone: ReadRow, field: string): unknown {
  return Object.hasOwn(cone.original, field)
    ? cone.original[field]
    : valuesHeld(cone)?.[field];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asRecordArray(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) return undefined;
    out.push(rec);
  }
  return out;
}

function isExplicitDelta(rec: Record<string, unknown>): boolean {
  const keys = Object.keys(rec);
  return (
    keys.length > 0 &&
    keys.every((k) => k === "create" || k === "update" || k === "delete")
  );
}

function tenantFieldFor(domain: Domain): string | undefined {
  return domain.writeTenantScope?.field ?? domain.tenantField;
}

function hostBoundFieldsFor(domain: Domain): ReadonlySet<string> {
  const writes = asRecord(domain.writes);
  const hb = asRecord(writes?.host_bound_fields);
  return new Set(hb ? Object.keys(hb) : []);
}

function writeFieldsFor(
  domain: Domain,
): Readonly<Record<string, Record<string, unknown>>> | undefined {
  const writes = asRecord(domain.writes);
  const fields = asRecord(writes?.fields);
  if (!fields) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(fields)) {
    const rec = asRecord(v);
    if (rec) out[k] = rec;
  }
  return out;
}

function isFieldUpdatable(
  fields: Readonly<Record<string, Record<string, unknown>>> | undefined,
  name: string,
): boolean {
  if (!fields) return true;
  const f = fields[name];
  if (!f) return false;
  if (f.immutable === true || f.server_managed === true || f.write_once === true) {
    return false;
  }
  return f.updatable === true;
}

function isFieldInsertable(
  fields: Readonly<Record<string, Record<string, unknown>>> | undefined,
  name: string,
): boolean {
  if (!fields) return true;
  const f = fields[name];
  if (!f) return false;
  if (f.server_managed === true) return false;
  return f.insertable === true;
}

function relAllowsOp(allowedOps: readonly string[], op: string): boolean {
  return allowedOps.some(
    (a) => a === op || (op === "insert" && a === "create"),
  );
}

function isNilOrBlankId(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  return false;
}

/**
 * Pure, deterministic diff between a loaded Cone's baseline and a proposed
 * document. Never performs I/O.
 */
export function diffCone(
  cone: DiffableCone,
  proposed: Readonly<Record<string, unknown>>,
  opts: UpdateOptions = {},
): DiffResult {
  if (!proposed || typeof proposed !== "object" || Array.isArray(proposed)) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ARGUMENT,
      "proposed data must be a plain object",
    );
  }
  if (opts.requireIfMatch && (!opts.ifMatch || opts.ifMatch.trim() === "")) {
    throw new RepoError(
      REPO_ERROR_CODES.ROW_REVISION_REQUIRED,
      "If-Match revision token is required",
      { domain: cone.spec.domain.name },
    );
  }
  if (opts.ifMatch && cone.rowRevision && opts.ifMatch !== cone.rowRevision) {
    throw new RepoError(
      REPO_ERROR_CODES.STALE_REVISION,
      "revision token does not match loaded cone",
      { expected: cone.rowRevision, actual: opts.ifMatch },
    );
  }

  const { spec } = cone;
  const { domain } = spec;
  const pk = spec.primaryKey;
  const tenantField = tenantFieldFor(domain);
  const hostBound = hostBoundFieldsFor(domain);
  const writeFields = writeFieldsFor(domain);
  const writeRels = getWriteRelationships(domain, cone.policy);

  const rootSet: Record<string, unknown> = {};
  const children: Record<string, ChildDelta> = {};

  for (const key of Object.keys(proposed).sort()) {
    const newVal = proposed[key];

    if (key === pk) {
      if (!valuesEqual(cone.original[pk], newVal)) {
        throw new RepoError(
          REPO_ERROR_CODES.IDENTITY_CHANGE,
          `cannot modify primary key ${pk}`,
          { field: pk },
        );
      }
      continue;
    }

    if (tenantField && key === tenantField) {
      if (!valuesEqual(storedValue(cone, tenantField), newVal)) {
        throw new RepoError(
          REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN,
          `cannot modify tenant scope field ${tenantField}`,
          { field: tenantField },
        );
      }
      continue;
    }

    const rim = spec.rims.get(key);
    if (rim) {
      checkRimUnchanged(rim.name, cone.original[key], newVal);
      continue;
    }

    const childSpec = spec.children.get(key);
    if (childSpec) {
      const delta = diffChildCollection(
        cone,
        childSpec,
        cone.original[key],
        newVal,
        opts,
      );
      if (
        delta.create.length > 0 ||
        delta.update.length > 0 ||
        delta.delete.length > 0
      ) {
        children[key] = delta;
      }
      continue;
    }

    if (writeRels.has(key) || domain.associations.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_NOT_SELECTED,
        `relationship ${key} was not selected into this cone`,
        { relationship: key },
      );
    }

    if (
      !spec.selectedRootFields.has(key) &&
      !spec.withheldFields.includes(key)
    ) {
      if (!domain.fields.has(key)) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_FIELD,
          `unknown field ${key}`,
          { field: key },
        );
      }
      throw new RepoError(
        REPO_ERROR_CODES.FIELD_NOT_UPDATABLE,
        `field ${key} was not selected into this cone`,
        { field: key, reason: "not_selected" },
      );
    }

    const stored = storedValue(cone, key);
    if (stored !== undefined && valuesEqual(stored, newVal)) continue;

    if (hostBound.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.HOST_BOUND_FIELD,
        `field ${key} is host-bound and cannot be modified`,
        { field: key },
      );
    }

    if (!isFieldUpdatable(writeFields, key)) {
      throw new RepoError(
        REPO_ERROR_CODES.FIELD_NOT_UPDATABLE,
        `field ${key} is not updatable`,
        { field: key },
      );
    }

    checkValue(domain, key, newVal);
    rootSet[key] = newVal;
  }

  const noOp =
    Object.keys(rootSet).length === 0 && Object.keys(children).length === 0;
  return { rootSet, children, noOp };
}

function checkRimUnchanged(
  name: string,
  orig: unknown,
  proposed: unknown,
): void {
  if (deepEqualValues(orig, proposed)) return;
  throw new RepoError(
    REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
    `rim ${name} is read-only`,
    { relationship: name, reason: "rim_read_only" },
  );
}

function resolveMode(
  policy: RepoPolicy,
  relName: string,
  optMode?: "full_set" | "append_only",
): "full_set" | "append_only" {
  if (optMode) return optMode;
  const modes = policy.modes?.[relName];
  if (modes && modes.includes("append_only") && !modes.includes("full_set")) {
    return "append_only";
  }
  return "full_set";
}

function checkMaxItems(
  policy: RepoPolicy,
  cs: ChildSpec,
  resultingCount: number,
): void {
  let limit = cs.rel.maxItems ?? 0;
  const configured = policy.maxItems?.[cs.name] ?? 0;
  if (configured > 0 && (limit === 0 || configured < limit)) {
    limit = configured;
  }
  if (limit > 0 && resultingCount > limit) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ARGUMENT,
      `relationship ${cs.name} exceeds max_items (${resultingCount} > ${limit})`,
      { relationship: cs.name, max_items: limit, actual: resultingCount },
    );
  }
}

function diffChildCollection(
  cone: DiffableCone,
  cs: ChildSpec,
  origRaw: unknown,
  propRaw: unknown,
  opts: UpdateOptions,
): ChildDelta {
  const origList = asRecordArray(origRaw) ?? [];

  const propObj = asRecord(propRaw);
  if (propObj && isExplicitDelta(propObj)) {
    if (!cs.writable) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
        `relationship ${cs.name} is not writable`,
        { relationship: cs.name },
      );
    }
    return diffExplicitDelta(cone, cs, origList, propObj, opts);
  }

  const propList = asRecordArray(propRaw);
  if (!propList) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ARGUMENT,
      `relationship ${cs.name} must be an array of records or explicit delta object`,
      { relationship: cs.name },
    );
  }

  if (!cs.writable) {
    if (deepEqualValues(origList, propList)) {
      return { create: [], update: [], delete: [] };
    }
    throw new RepoError(
      REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
      `relationship ${cs.name} is not writable`,
      { relationship: cs.name },
    );
  }

  return diffFullSet(cone, cs, origList, propList, opts);
}

function diffFullSet(
  cone: DiffableCone,
  cs: ChildSpec,
  origList: readonly Record<string, unknown>[],
  propList: readonly Record<string, unknown>[],
  opts: UpdateOptions,
): ChildDelta {
  const pk = cs.spec.primaryKey;
  const origById = new Map<string, Record<string, unknown>>();
  for (const row of origList) {
    origById.set(canonicalId(row[pk]), row);
  }

  const appendOnly = resolveMode(cone.policy, cs.name, opts.mode) === "append_only";
  const seenIds = new Set<string>();
  const creates: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const deletes: Record<string, unknown>[] = [];

  for (const item of propList) {
    const idVal = item[pk];
    if (isNilOrBlankId(idVal)) {
      if (!relAllowsOp(cs.rel.allowedOps, "insert")) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
          `relationship ${cs.name} does not allow inserts`,
          { relationship: cs.name, operation: "insert" },
        );
      }
      creates.push(prepareChildCreate(cone, cs, item));
      continue;
    }

    const idKey = canonicalId(idVal);
    if (seenIds.has(idKey)) {
      throw new RepoError(
        REPO_ERROR_CODES.DUPLICATE_IDENTITY,
        `duplicate child identity ${idKey} in ${cs.name}`,
        { relationship: cs.name, id: idVal },
      );
    }
    seenIds.add(idKey);

    const origRow = origById.get(idKey);
    if (!origRow) {
      throw new RepoError(
        REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY,
        `unknown child identity ${idKey} in ${cs.name}`,
        { relationship: cs.name, id: idVal },
      );
    }

    const { patch, changed } = diffChildRow(cs, origRow, item);
    if (changed) {
      if (appendOnly) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
          `relationship ${cs.name} is append-only; existing rows cannot be updated`,
          { relationship: cs.name, reason: "mode_append_only", id: idVal },
        );
      }
      if (!relAllowsOp(cs.rel.allowedOps, "update")) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
          `relationship ${cs.name} does not allow updates`,
          { relationship: cs.name, operation: "update" },
        );
      }
      patch[pk] = origRow[pk];
      updates.push(patch);
    }
  }

  for (const origRow of origList) {
    const idKey = canonicalId(origRow[pk]);
    if (seenIds.has(idKey)) continue;
    if (appendOnly) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN,
        `relationship ${cs.name} is append-only; existing rows cannot be deleted`,
        { relationship: cs.name, reason: "mode_append_only", id: origRow[pk] },
      );
    }
    if (!relAllowsOp(cs.rel.allowedOps, "delete")) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN,
        `relationship ${cs.name} does not allow deletes`,
        { relationship: cs.name, id: origRow[pk] },
      );
    }
    if (!opts.allowDelete) {
      throw new RepoError(
        REPO_ERROR_CODES.CHILD_OMITTED,
        `child ${idKey} in ${cs.name} was omitted without allowDelete or explicit delete`,
        { relationship: cs.name, id: origRow[pk] },
      );
    }
    deletes.push({ [pk]: origRow[pk] });
  }

  checkMaxItems(cone.policy, cs, origList.length - deletes.length + creates.length);
  return { create: creates, update: updates, delete: deletes };
}

function diffExplicitDelta(
  cone: DiffableCone,
  cs: ChildSpec,
  origList: readonly Record<string, unknown>[],
  raw: Record<string, unknown>,
  opts: UpdateOptions,
): ChildDelta {
  const pk = cs.spec.primaryKey;
  const origById = new Map<string, Record<string, unknown>>();
  for (const row of origList) {
    origById.set(canonicalId(row[pk]), row);
  }
  const appendOnly = resolveMode(cone.policy, cs.name, opts.mode) === "append_only";

  const creates: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const deletes: Record<string, unknown>[] = [];

  if (raw.create !== undefined && raw.create !== null) {
    const items = asRecordArray(raw.create);
    if (!items) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `delta create for ${cs.name} must be an array of records`,
        { relationship: cs.name },
      );
    }
    if (items.length > 0 && !relAllowsOp(cs.rel.allowedOps, "insert")) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
        `relationship ${cs.name} does not allow inserts`,
        { relationship: cs.name, operation: "insert" },
      );
    }
    for (const item of items) {
      creates.push(prepareChildCreate(cone, cs, item));
    }
  }

  if (raw.update !== undefined && raw.update !== null) {
    const items = asRecordArray(raw.update);
    if (!items) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `delta update for ${cs.name} must be an array of records`,
        { relationship: cs.name },
      );
    }
    if (items.length > 0) {
      if (appendOnly) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
          `relationship ${cs.name} is append-only`,
          { relationship: cs.name, reason: "mode_append_only" },
        );
      }
      if (!relAllowsOp(cs.rel.allowedOps, "update")) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
          `relationship ${cs.name} does not allow updates`,
          { relationship: cs.name, operation: "update" },
        );
      }
    }
    const seen = new Set<string>();
    for (const item of items) {
      const idVal = item[pk];
      if (isNilOrBlankId(idVal)) {
        throw new RepoError(
          REPO_ERROR_CODES.INVALID_IDENTITY,
          `delta update item missing ${pk}`,
          { relationship: cs.name },
        );
      }
      const idKey = canonicalId(idVal);
      if (seen.has(idKey)) {
        throw new RepoError(
          REPO_ERROR_CODES.DUPLICATE_IDENTITY,
          `duplicate update identity ${idKey}`,
          { relationship: cs.name, id: idVal },
        );
      }
      seen.add(idKey);
      const origRow = origById.get(idKey);
      if (!origRow) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY,
          `unknown child identity ${idKey}`,
          { relationship: cs.name, id: idVal },
        );
      }
      const { patch, changed } = diffChildRow(cs, origRow, item);
      if (changed) {
        patch[pk] = origRow[pk];
        updates.push(patch);
      }
    }
  }

  if (raw.delete !== undefined && raw.delete !== null) {
    const items = asRecordArray(raw.delete);
    if (!items) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        `delta delete for ${cs.name} must be an array of records`,
        { relationship: cs.name },
      );
    }
    if (items.length > 0) {
      if (appendOnly) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN,
          `relationship ${cs.name} is append-only`,
          { relationship: cs.name, reason: "mode_append_only" },
        );
      }
      if (!relAllowsOp(cs.rel.allowedOps, "delete")) {
        throw new RepoError(
          REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN,
          `relationship ${cs.name} does not allow deletes`,
          { relationship: cs.name },
        );
      }
    }
    const seen = new Set<string>();
    for (const item of items) {
      const idVal = item[pk];
      if (isNilOrBlankId(idVal)) {
        throw new RepoError(
          REPO_ERROR_CODES.INVALID_IDENTITY,
          `delta delete item missing ${pk}`,
          { relationship: cs.name },
        );
      }
      const idKey = canonicalId(idVal);
      if (seen.has(idKey)) {
        throw new RepoError(
          REPO_ERROR_CODES.DUPLICATE_IDENTITY,
          `duplicate delete identity ${idKey}`,
          { relationship: cs.name, id: idVal },
        );
      }
      seen.add(idKey);
      const origRow = origById.get(idKey);
      if (!origRow) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY,
          `unknown child identity ${idKey}`,
          { relationship: cs.name, id: idVal },
        );
      }
      deletes.push({ [pk]: origRow[pk] });
    }
  }

  checkMaxItems(cone.policy, cs, origList.length - deletes.length + creates.length);
  return { create: creates, update: updates, delete: deletes };
}

function prepareChildCreate(
  cone: DiffableCone,
  cs: ChildSpec,
  given: Record<string, unknown>,
): Record<string, unknown> {
  const cd = cs.domain;
  const session = cone.session ?? { unscoped: true };
  const item = withChildTenant(session, cs.name, cd, given);
  const pk = cs.spec.primaryKey;
  const tenantField = tenantFieldFor(cd);
  const parentTenantField = tenantFieldFor(cone.spec.domain);
  const hostBound = hostBoundFieldsFor(cd);
  const writeFields = writeFieldsFor(cd);

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(item).sort()) {
    const val = item[key];
    if (key === pk && isNilOrBlankId(val)) continue;
    if (cs.spec.rims.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
        `cannot set read-only rim ${key} on child ${cs.name}`,
        { relationship: key, reason: "rim_read_only" },
      );
    }
    if (key === cs.childKey) {
      if (!valuesEqual(storedValue(cone, cs.parentKey), val)) {
        throw new RepoError(
          REPO_ERROR_CODES.PARENT_REASSIGNMENT_FORBIDDEN,
          `cannot assign child ${cs.name} to a different parent`,
          { relationship: cs.name, field: key },
        );
      }
      continue;
    }
    if (tenantField && key === tenantField) {
      const parentTenant = parentTenantField
        ? storedValue(cone, parentTenantField)
        : undefined;
      if (parentTenant !== undefined && !valuesEqual(parentTenant, val)) {
        throw new RepoError(
          REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN,
          `cannot set cross-tenant scope on child ${cs.name}`,
          { relationship: cs.name, field: key },
        );
      }
    }
    if (hostBound.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.HOST_BOUND_FIELD,
        `child field ${key} is host-bound`,
        { relationship: cs.name, field: key },
      );
    }
    if (!cd.fields.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.UNKNOWN_FIELD,
        `unknown field ${key} on child ${cs.name}`,
        { relationship: cs.name, field: key },
      );
    }
    if (!isFieldInsertable(writeFields, key)) {
      throw new RepoError(
        REPO_ERROR_CODES.FIELD_NOT_UPDATABLE,
        `field ${key} is not insertable on child ${cs.name}`,
        { relationship: cs.name, field: key },
      );
    }
    out[key] = val;
  }

  const binds = cone.policy.bindOnCreate?.[cs.name];
  if (binds) {
    for (const [childField, parentField] of Object.entries(binds)) {
      const value = storedValue(cone, parentField);
      if (value !== undefined) out[childField] = value;
    }
  }

  checkValues(cd, out, cs.name);
  return out;
}

function diffChildRow(
  cs: ChildSpec,
  origRow: Record<string, unknown>,
  item: Record<string, unknown>,
): { patch: Record<string, unknown>; changed: boolean } {
  const cd = cs.domain;
  const pk = cs.spec.primaryKey;
  const tenantField = tenantFieldFor(cd);
  const hostBound = hostBoundFieldsFor(cd);
  const writeFields = writeFieldsFor(cd);

  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(item).sort()) {
    const val = item[key];
    if (key === pk) {
      if (!valuesEqual(origRow[pk], val)) {
        throw new RepoError(
          REPO_ERROR_CODES.IDENTITY_CHANGE,
          `cannot modify child primary key ${pk}`,
          { relationship: cs.name, field: pk },
        );
      }
      continue;
    }
    if (key === cs.childKey) {
      if (!valuesEqual(origRow[cs.childKey], val)) {
        throw new RepoError(
          REPO_ERROR_CODES.PARENT_REASSIGNMENT_FORBIDDEN,
          `cannot reassign child ${cs.name} to another parent`,
          { relationship: cs.name, field: key },
        );
      }
      continue;
    }
    if (tenantField && key === tenantField) {
      if (!valuesEqual(origRow[tenantField], val)) {
        throw new RepoError(
          REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN,
          `cannot modify child tenant scope ${tenantField}`,
          { relationship: cs.name, field: key },
        );
      }
      continue;
    }
    const rim = cs.spec.rims.get(key);
    if (rim) {
      checkRimUnchanged(rim.name, origRow[key], val);
      continue;
    }
    if (
      !cs.spec.selectedRootFields.has(key) &&
      !cs.spec.withheldFields.includes(key)
    ) {
      if (!cd.fields.has(key)) {
        throw new RepoError(
          REPO_ERROR_CODES.UNKNOWN_FIELD,
          `unknown field ${key} on child ${cs.name}`,
          { relationship: cs.name, field: key },
        );
      }
      throw new RepoError(
        REPO_ERROR_CODES.FIELD_NOT_UPDATABLE,
        `child field ${key} was not selected`,
        { relationship: cs.name, field: key, reason: "not_selected" },
      );
    }
    if (Object.hasOwn(origRow, key) && valuesEqual(origRow[key], val)) continue;
    if (hostBound.has(key)) {
      throw new RepoError(
        REPO_ERROR_CODES.HOST_BOUND_FIELD,
        `child field ${key} is host-bound`,
        { relationship: cs.name, field: key },
      );
    }
    if (!isFieldUpdatable(writeFields, key)) {
      throw new RepoError(
        REPO_ERROR_CODES.FIELD_NOT_UPDATABLE,
        `child field ${key} is not updatable`,
        { relationship: cs.name, field: key },
      );
    }
    checkValue(cd, key, val, cs.name);
    patch[key] = val;
  }

  return { patch, changed: Object.keys(patch).length > 0 };
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return a === null && b === null;
  }
  if (
    (typeof a === "number" || typeof a === "bigint") &&
    (typeof b === "number" || typeof b === "bigint")
  ) {
    if (typeof a === "bigint" && typeof b === "bigint") return a === b;
    if (typeof a === "bigint" && typeof b === "number") {
      return Number.isInteger(b) && a === BigInt(b);
    }
    if (typeof b === "bigint" && typeof a === "number") {
      return Number.isInteger(a) && BigInt(a) === b;
    }
    return a === b;
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
  }
  // Runtime scalars, such as Decimal and Instant, have one text for each value.
  return (
    isScalarObject(a) &&
    isScalarObject(b) &&
    Object.getPrototypeOf(a) === Object.getPrototypeOf(b) &&
    String(a) === String(b)
  );
}

export function deepEqualValues(a: unknown, b: unknown): boolean {
  if (valuesEqual(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualValues(a[i], b[i])) return false;
    }
    return true;
  }
  const ma = isScalarObject(a) ? undefined : asRecord(a);
  const mb = isScalarObject(b) ? undefined : asRecord(b);
  if (ma && mb) {
    const keysA = Object.keys(ma);
    const keysB = Object.keys(mb);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(mb, k) || !deepEqualValues(ma[k], mb[k])) return false;
    }
    return true;
  }
  return false;
}

/** An object that is one value, unlike a list or a record. */
function isScalarObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype !== Object.prototype && prototype !== null;
}

/** Copies lists, records, dates and bytes. Runtime scalars are immutable and kept. */
export function deepClone<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as T;
  }
  if (value instanceof Uint8Array) {
    return Uint8Array.prototype.slice.call(value) as T;
  }
  if (isScalarObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepClone(v);
  }
  return out as T;
}

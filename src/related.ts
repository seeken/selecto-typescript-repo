import { Expr, type Domain, type Expression } from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import {
  levelEngine,
  readOnlyDomain,
  type Session,
} from "./session.js";
import type { NormalizedWriteRel } from "./spec.js";
import { canonicalId } from "./value.js";

/**
 * The tenant columns to compare between a parent and its children in a session
 * whose own tenant does not limit both.
 */
export function comparedTenants(
  session: Session,
  { tenants, domain }: NormalizedWriteRel,
): NormalizedWriteRel["tenants"] {
  return session.unscoped && tenants && domain.fields.has(tenants.child)
    ? tenants
    : undefined;
}

/** Whether only a query on the parent tells which children it relates. */
export function needsJoin(session: Session, rel: NormalizedWriteRel): boolean {
  return (
    rel.joined ||
    (session.unscoped &&
      rel.tenants !== undefined &&
      !rel.domain.fields.has(rel.tenants.child))
  );
}

/** The tenant columns to compare in a read, unless a query on the parent does so. */
export function readTenants(
  session: Session,
  rel: NormalizedWriteRel,
): NormalizedWriteRel["tenants"] {
  return needsJoin(session, rel) ? undefined : comparedTenants(session, rel);
}

/**
 * The relationship as the parent row with this key may write it: in an unscoped
 * session its children must have the parent's tenant.
 */
export async function withParentTenant(
  session: Session,
  parent: Domain,
  id: unknown,
  name: string,
  rel: NormalizedWriteRel,
): Promise<NormalizedWriteRel> {
  const tenants = comparedTenants(session, rel);
  if (!tenants) return rel;
  const engine = session.readEngine(parent);
  const { rows } = await engine.all(
    engine
      .query()
      .select(tenants.parent)
      .where(Expr.eq(parent.primaryKey, id)),
  );
  const tenant = rows[0]?.[0];
  if (tenant === undefined || tenant === null) {
    throw new RepoError(
      "query_rule_violation",
      `the parent of ${name} has no ${tenants.parent}, so it relates no child`,
      { relationship: name, field: tenants.parent },
    );
  }
  return {
    ...rel,
    domain: rel.domain.withRequiredPredicate(Expr.eq(tenants.child, tenant)),
  };
}

/**
 * Checks the tenant that a caller gave a new child, and returns the child as it
 * is written: a session's tenant is stored by the session, and another one is
 * refused. An unscoped session stores what the caller gave.
 */
export function withChildTenant(
  session: Pick<Session, "tenant" | "unscoped">,
  name: string,
  child: Domain,
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out = { ...row };
  const fields = new Set([child.tenantField, child.writeTenantScope?.field]);
  for (const field of fields) {
    if (session.unscoped || field === undefined || !Object.hasOwn(out, field))
      continue;
    const given = out[field];
    if (
      given === null ||
      given === undefined ||
      canonicalId(given) !== canonicalId(session.tenant)
    ) {
      throw new RepoError(
        REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN,
        `cannot set cross-tenant scope on child ${name}`,
        { relationship: name, field },
      );
    }
    delete out[field];
  }
  return out;
}

/** The parent keys and child primary keys that an association joins. */
export class RelatedPairs {
  readonly #children = new Map<string, Set<string>>();

  add(parent: unknown, child: unknown): void {
    const key = canonicalId(parent);
    const children = this.#children.get(key) ?? new Set();
    this.#children.set(key, children.add(canonicalId(child)));
  }

  has(parent: unknown, child: unknown): boolean {
    return (
      this.#children.get(canonicalId(parent))?.has(canonicalId(child)) === true
    );
  }
}

/** Asks the parent's engine which children its association joins, with every condition it has. */
export async function loadRelatedPairs(
  session: Session,
  parent: Domain,
  held: boolean,
  name: string,
  rel: NormalizedWriteRel,
  parentIds: readonly unknown[],
): Promise<RelatedPairs> {
  const engine = levelEngine(session, readOnlyDomain(parent), held);
  const result = await engine.all(
    engine
      .query()
      .select(
        Expr.field(rel.parentKey).as("selecto_parent"),
        Expr.field(`${name}.${rel.domain.primaryKey}`).as("selecto_child"),
      )
      .where(Expr.in(rel.parentKey, ...parentIds)),
  );
  const pairs = new RelatedPairs();
  for (const [parentId, childId] of result.rows) {
    if (childId !== null && childId !== undefined) pairs.add(parentId, childId);
  }
  return pairs;
}

const unqualified = (table: string): string => table.slice(table.lastIndexOf(".") + 1);

/**
 * That the association joins a child to its parent, as a condition of the
 * statement that changes or deletes the child: what another session commits
 * before that statement counts. Undefined if the same update writes the join
 * table too, perhaps before the children, so that only the rows before the
 * update tell which children it may write.
 */
export function relatedCondition(
  session: Session,
  parent: Domain,
  name: string,
  rel: NormalizedWriteRel,
  parentId: unknown,
  written: readonly Domain[],
): Expression | undefined {
  const table = parent.associationAt(name)?.through?.table;
  if (
    table !== undefined &&
    written.some((domain) => unqualified(domain.table) === unqualified(table))
  )
    return undefined;
  const child = rel.domain.primaryKey;
  return Expr.compareAny(
    "eq",
    child,
    levelEngine(session, readOnlyDomain(parent), false).readDomain(),
    (query) =>
      query
        .select(Expr.field(`${name}.${child}`).as("selecto_child"))
        .where(Expr.eq(rel.parentKey, parentId)),
  );
}

/** The children of one parent row in a write, for the conditions that only a query on the parent checks. */
export class WrittenChildren {
  constructor(
    readonly session: Session,
    readonly parent: Domain,
    readonly parentId: unknown,
    readonly name: string,
    readonly rel: NormalizedWriteRel,
  ) {}

  /** Refuses to change or delete children that the association does not join. */
  async match(ids: readonly unknown[]): Promise<void> {
    for (const id of await this.#unrelated(ids)) {
      throw new RepoError(
        "cardinality_mismatch",
        `${this.name} does not relate the child ${canonicalId(id)} to its parent`,
        { relationship: this.name, id },
      );
    }
  }

  /** Refuses children that were stored outside the association. */
  async stored(ids: readonly unknown[]): Promise<void> {
    for (const id of await this.#unrelated(ids)) {
      throw new RepoError(
        "query_rule_violation",
        `the stored child ${canonicalId(id)} does not satisfy the conditions of ${this.name}`,
        { relationship: this.name, id },
      );
    }
  }

  async #unrelated(ids: readonly unknown[]): Promise<unknown[]> {
    if (ids.length === 0) return [];
    const pairs = await loadRelatedPairs(
      this.session,
      this.parent,
      false,
      this.name,
      this.rel,
      [this.parentId],
    );
    return ids.filter((id) => !pairs.has(this.parentId, id));
  }
}

/** Refuses new children without a value that the association asks for and nothing else supplies. */
export function requireFixedFields(
  session: Session,
  name: string,
  rel: NormalizedWriteRel,
  rows: readonly Readonly<Record<string, unknown>>[],
): void {
  const { domain } = rel;
  const supplied = new Set([
    rel.childKey,
    ...(session.unscoped
      ? []
      : [domain.tenantField, domain.writeTenantScope?.field]),
    ...Object.keys(domain.writes?.host_bound_fields ?? {}),
  ]);
  const tenants = comparedTenants(session, rel);
  for (const field of tenants ? [...rel.fixed, tenants.child] : rel.fixed) {
    if (supplied.has(field)) continue;
    if (rows.some((row) => !Object.hasOwn(row, field))) {
      throw new RepoError(
        REPO_ERROR_CODES.MISSING_REQUIRED_FIELD,
        field === tenants?.child
          ? `a new child in ${name} needs ${field}, which must be its parent's tenant`
          : `a new child in ${name} needs ${field}, to which the association gives a fixed value`,
        { relationship: name, field },
      );
    }
  }
}

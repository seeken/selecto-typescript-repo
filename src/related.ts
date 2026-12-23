import { Expr, type Domain } from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import {
  levelEngine,
  readOnlyDomain,
  type Session,
} from "./session.js";
import type { NormalizedWriteRel } from "./spec.js";
import { canonicalId } from "./value.js";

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

/** Refuses new children without a value that the association fixes and nothing else supplies. */
export function requireFixedFields(
  name: string,
  rel: NormalizedWriteRel,
  rows: readonly Readonly<Record<string, unknown>>[],
): void {
  const { domain } = rel;
  const supplied = new Set([
    rel.childKey,
    domain.tenantField,
    domain.writeTenantScope?.field,
    ...Object.keys(domain.writes?.host_bound_fields ?? {}),
  ]);
  for (const field of rel.fixed) {
    if (supplied.has(field)) continue;
    if (rows.some((row) => !Object.hasOwn(row, field))) {
      throw new RepoError(
        REPO_ERROR_CODES.MISSING_REQUIRED_FIELD,
        `a new child in ${name} needs ${field}, to which the association gives a fixed value`,
        { relationship: name, field },
      );
    }
  }
}

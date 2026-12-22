import {
  Domain,
  Engine,
  type Adapter,
  type AssociationInput,
  type TransactionOptions,
  type TrustedScope,
} from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";

const READ_ONLY_DOMAINS = new WeakMap<Domain, Domain>();

/**
 * Returns a cached read-only copy of `domain` without `writes.row_revision`,
 * preserving every table, field, association, join, and tenant boundary.
 * Used for read-only `rows()` (including GROUP BY / aggregates / LEFT JOIN rims)
 * and for PostgreSQL `FOR SHARE` row locks before reading live revisions.
 */
export function readOnlyDomain(domain: Domain): Domain {
  const writes = domain.writes as Record<string, unknown> | undefined;
  if (!writes || !Object.hasOwn(writes, "row_revision")) {
    return domain;
  }
  const cached = READ_ONLY_DOMAINS.get(domain);
  if (cached) return cached;

  let derived: Domain;
  if (domain.contract !== null) {
    const clone = structuredClone(domain.contract) as Record<string, unknown>;
    if (clone.writes && typeof clone.writes === "object") {
      const w = { ...(clone.writes as Record<string, unknown>) };
      delete w.row_revision;
      clone.writes = w;
    }
    derived = Domain.parse(clone);
  } else {
    const fields: Record<string, string> = {};
    for (const [k, v] of domain.fields) fields[k] = v;
    const associations: Record<string, AssociationInput> = {};
    for (const [k, a] of domain.associations) {
      const af: Record<string, string> = {};
      for (const [fk, fv] of a.fields) af[fk] = fv;
      associations[k] = {
        table: a.table,
        fields: af,
        ownerKey: a.ownerKey,
        relatedKey: a.relatedKey,
        joinType: a.joinType,
        ...(a.primaryKey === undefined ? {} : { primaryKey: a.primaryKey }),
        ...(a.cardinality === undefined ? {} : { cardinality: a.cardinality }),
        ...(a.targetTenantField === undefined
          ? {}
          : { targetTenantField: a.targetTenantField }),
      };
    }
    derived = new Domain({
      name: domain.name,
      table: domain.table,
      fields,
      associations,
      primaryKey: domain.primaryKey,
      ...(domain.tenantField === undefined
        ? {}
        : { tenantField: domain.tenantField }),
      tenantRequired: domain.tenantRequired,
      ...(domain.requiredPredicate === undefined
        ? {}
        : { requiredPredicate: domain.requiredPredicate }),
    });
  }
  READ_ONLY_DOMAINS.set(domain, derived);
  return derived;
}

export type TenantValue = string | number | bigint;

export interface SessionOptions {
  readonly tenant?: TenantValue;
  readonly unscoped?: boolean;
  readonly context?: Readonly<Record<string, unknown>>;
}

function isBlankTenant(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (typeof value === "number") return !Number.isSafeInteger(value);
  return typeof value !== "bigint";
}

function hasTenantScope(domain: Domain): boolean {
  if (domain.tenantField !== undefined) return true;
  if (domain.writeTenantScope !== undefined) return true;
  return false;
}

/**
 * Request- or operation-scoped repository session.
 * Fails closed with `repo_missing_tenant` unless `tenant` is supplied or
 * `{ unscoped: true }` is explicitly set.
 */
export class Session {
  readonly adapter: Adapter;
  readonly tenant?: TenantValue;
  readonly unscoped: boolean;
  readonly context: Readonly<Record<string, unknown>>;
  readonly inTransaction: boolean;

  constructor(
    adapter: Adapter,
    options: SessionOptions = {},
    inTransaction = false,
  ) {
    if (!adapter || typeof adapter !== "object") {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        "session requires a Selecto Adapter",
      );
    }
    const unscoped = options.unscoped === true;
    if (!unscoped && isBlankTenant(options.tenant)) {
      throw new RepoError(
        REPO_ERROR_CODES.MISSING_TENANT,
        "session requires a tenant context unless { unscoped: true } is set",
        { reason: "missing_tenant" },
      );
    }
    this.adapter = adapter;
    this.tenant = options.tenant;
    this.unscoped = unscoped;
    this.context = Object.freeze({ ...(options.context ?? {}) });
    this.inTransaction = inTransaction;
    Object.freeze(this);
  }

  /** Creates a governed Selecto Engine for `domain` bound to this session's tenant/scope. */
  engine(domain: Domain): Engine {
    if (!(domain instanceof Domain)) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        "engine requires a validated Selecto Domain",
      );
    }
    const scope: TrustedScope = {
      ...(!this.unscoped && this.tenant !== undefined && hasTenantScope(domain)
        ? { tenant: this.tenant }
        : {}),
      ...(Object.keys(this.context).length > 0 ? { context: this.context } : {}),
    };
    return new Engine(domain, this.adapter, scope);
  }

  /** Creates a read-only Engine (omitting `row_revision`) for shaped rows/aggregates/rims. */
  readEngine(domain: Domain): Engine {
    return this.engine(readOnlyDomain(domain));
  }

  /**
   * Executes `work` inside one atomic database transaction spanning any number
   * of Selecto domains that share this session's adapter and tenant scope.
   */
  async transaction<T>(
    work: (txSession: Session) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    if (this.inTransaction) {
      return work(this);
    }
    const adapterTx = this.adapter.transaction;
    if (typeof adapterTx !== "function") {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        "configured adapter does not support transactions",
      );
    }
    const txSession = new Session(
      this.adapter,
      {
        ...(this.tenant === undefined ? {} : { tenant: this.tenant }),
        unscoped: this.unscoped,
        context: this.context,
      },
      true,
    );
    return adapterTx.call(
      this.adapter,
      () => work(txSession),
      options,
    ) as Promise<T>;
  }
}

export function createSession(
  adapter: Adapter,
  options: SessionOptions = {},
): Session {
  return new Session(adapter, options);
}

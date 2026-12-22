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
 * Returns a cached read-only copy of `domain` without `writes.row_revision`.
 * It keeps everything a read depends on: fields, associations with their fixed
 * `where`, conditions, scope keys and join tables, tenant declarations, and
 * required filters, those the host added in code included.
 * Used for read-only `rows()` (including GROUP BY / aggregates / LEFT JOIN rims)
 * and for PostgreSQL `FOR SHARE` row locks before reading live revisions.
 */
export function readOnlyDomain(domain: Domain): Domain {
  const writes = domain.writes;
  if (!writes || !Object.hasOwn(writes, "row_revision")) {
    return domain;
  }
  const cached = READ_ONLY_DOMAINS.get(domain);
  if (cached) return cached;

  let derived =
    domain.contract === null
      ? copyWithoutContract(domain)
      : copyWithContract(domain, domain.contract);
  if (domain.engineTenant !== undefined) {
    derived = derived.withEngineTenant(domain.engineTenant);
  }
  READ_ONLY_DOMAINS.set(domain, derived);
  return derived;
}

function copyWithContract(
  domain: Domain,
  contract: Readonly<Record<string, unknown>>,
): Domain {
  const document = structuredClone(contract) as Record<string, unknown>;
  delete (document.writes as Record<string, unknown>).row_revision;
  // `requiredPredicate` holds the contract's required filters and the host's.
  delete document.required_filters;
  return Domain.parse(document, false, domain.requiredPredicate);
}

function copyWithoutContract(domain: Domain): Domain {
  const associations: Record<string, AssociationInput> = {};
  for (const [name, association] of domain.associations) {
    associations[name] = {
      ...association,
      fields: Object.fromEntries(association.fields),
    };
  }
  // The write scope also bounds reads. The operations stay behind.
  const scope = domain.writes?.scope;
  return new Domain({
    name: domain.name,
    table: domain.table,
    fields: Object.fromEntries(domain.fields),
    associations,
    primaryKey: domain.primaryKey,
    tenantRequired: domain.tenantRequired,
    ...(domain.tenantField === undefined
      ? {}
      : { tenantField: domain.tenantField }),
    ...(domain.requiredPredicate === undefined
      ? {}
      : { requiredPredicate: domain.requiredPredicate }),
    ...(scope === undefined ? {} : { writes: { scope } }),
  });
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
      ...(Object.keys(this.context).length > 0
        ? { context: this.context }
        : {}),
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

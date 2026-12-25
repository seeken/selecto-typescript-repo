import {
  Domain,
  Engine,
  SelectoRefusalError,
  type Adapter,
  type AssociationInput,
  type DomainInput,
  type TransactionOptions,
  type TrustedScope,
} from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import type { NormalizedWriteRel, Spec } from "./spec.js";

const READ_ONLY_DOMAINS = new WeakMap<Domain, Domain>();
const HELD_DOMAINS = new WeakMap<Domain, Domain>();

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

  // A domain built in code keeps its write scope, which also bounds reads. The
  // operations stay behind.
  const scope = writes.scope;
  const derived = copyDomain(
    domain,
    (section) => delete section.row_revision,
    scope === undefined ? {} : { writes: { scope } },
  );
  READ_ONLY_DOMAINS.set(domain, derived);
  return derived;
}

/**
 * Returns a cached copy of `domain` for writes to children that a parent row of
 * the session's tenant holds. An engine with a tenant writes a table without a
 * tenant column only if the domain is marked `writes.scope.shared`. The mark is
 * set on this copy, which does not leave the package: the caller limits every
 * such write to the parent's key. A child whose table has a tenant column in
 * another part of its domain is refused: its own source has to declare it.
 */
function heldDomain(domain: Domain): Domain {
  if (domain.writeShared) return domain;
  const cached = HELD_DOMAINS.get(domain);
  if (cached) return cached;
  const scope = {
    ...(domain.writes?.scope as Record<string, unknown> | undefined),
    shared: true,
  };
  let derived: Domain;
  try {
    derived = copyDomain(
      domain,
      (section) => (section.scope = structuredClone(scope)),
      {
        writes: { ...domain.writes, scope },
        ...(domain.rules === undefined
          ? {}
          : { rules: domain.rules.artifact() }),
      },
    );
  } catch (error) {
    if (
      error instanceof SelectoRefusalError &&
      Array.isArray(error.details.tenant_path)
    )
      throw new RepoError(
        REPO_ERROR_CODES.MISSING_TENANT_SCOPE,
        `the domain ${domain.name} declares a tenant column of ${domain.table} in ${error.details.tenant_path.join(".")}, but not for its own source: declare source.tenant_field and writes.scope.tenant, or remove the other declaration`,
        {
          domain: domain.name,
          relation: domain.table,
          tenant_path: error.details.tenant_path,
        },
        { cause: error },
      );
    throw error;
  }
  HELD_DOMAINS.set(domain, derived);
  return derived;
}

/** A copy of `domain` with another write section: `change` edits that of a contract, `inCode` replaces that of a domain built in code. */
function copyDomain(
  domain: Domain,
  change: (writes: Record<string, unknown>) => unknown,
  inCode: Pick<DomainInput, "writes" | "rules">,
): Domain {
  const derived =
    domain.contract === null
      ? copyWithoutContract(domain, inCode)
      : copyWithContract(domain, domain.contract, change);
  return domain.engineTenant === undefined
    ? derived
    : derived.withEngineTenant(domain.engineTenant);
}

function copyWithContract(
  domain: Domain,
  contract: Readonly<Record<string, unknown>>,
  change: (writes: Record<string, unknown>) => unknown,
): Domain {
  const document = structuredClone(contract) as Record<string, unknown>;
  document.writes ??= {};
  change(document.writes as Record<string, unknown>);
  // `requiredPredicate` holds the contract's required filters and the host's.
  delete document.required_filters;
  return Domain.parse(document, false, domain.requiredPredicate);
}

function copyWithoutContract(
  domain: Domain,
  extra: Pick<DomainInput, "writes" | "rules">,
): Domain {
  const associations: Record<string, AssociationInput> = {};
  for (const [name, association] of domain.associations) {
    associations[name] = {
      ...association,
      fields: Object.fromEntries(association.fields),
    };
  }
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
    ...extra,
  });
}

export type TenantValue = string | number | bigint;

export interface SessionOptions {
  readonly tenant?: TenantValue;
  readonly unscoped?: boolean;
  readonly context?: SessionContext;
}

/**
 * The trusted user or actor of a session. Fields that the domain declares in
 * `writes.host_bound_fields` with a source such as `["context", "actor_id"]`
 * take their value from here, never from a caller's row.
 */
export type SessionContext = Pick<TrustedScope, "user_id" | "actor_id">;

/** A copy of the context, without anything that an engine would refuse only later. */
function sessionContext(input: unknown): SessionContext {
  const refuse = (message: string, details = {}): never => {
    throw new RepoError(REPO_ERROR_CODES.INVALID_ARGUMENT, message, details);
  };
  if (input === undefined || input === null) return Object.freeze({});
  if (typeof input !== "object" || Array.isArray(input))
    return refuse("the session's context must be an object");
  const context: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== "user_id" && key !== "actor_id")
      refuse(
        `the session's context takes user_id and actor_id, not ${key}` +
          (key === "tenant" ? "; give the tenant as the option tenant" : ""),
        { key },
      );
    if (value === undefined) continue;
    if (isBlank(value))
      refuse(
        `${key} in the session's context must be a non-empty string or an integer`,
        { key },
      );
    context[key] = value;
  }
  return Object.freeze(context);
}

function isBlank(value: unknown): boolean {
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
  readonly context: SessionContext;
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
    if (!unscoped && isBlank(options.tenant)) {
      throw new RepoError(
        REPO_ERROR_CODES.MISSING_TENANT,
        "session requires a tenant context unless { unscoped: true } is set",
        { reason: "missing_tenant" },
      );
    }
    this.adapter = adapter;
    this.tenant = options.tenant;
    this.unscoped = unscoped;
    this.context = sessionContext(options.context);
    this.inTransaction = inTransaction;
    Object.freeze(this);
  }

  /**
   * Creates a governed Selecto Engine for `domain` bound to this session's tenant/scope.
   * A session with a tenant refuses a domain that declares no tenant column with
   * `missing_tenant_scope`.
   */
  engine(domain: Domain): Engine {
    if (!(domain instanceof Domain)) {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        "engine requires a validated Selecto Domain",
      );
    }
    admitRead(this, domain);
    return boundEngine(this, domain);
  }

  /** Creates a read-only Engine (omitting `row_revision`) for shaped rows/aggregates/rims. */
  readEngine(domain: Domain): Engine {
    return this.engine(readOnlyDomain(domain));
  }

  /**
   * Executes `work` inside one atomic database transaction spanning any number
   * of Selecto domains that share this session's adapter and tenant scope.
   * An adapter with a `tenantBinding` compares the session's tenant with the
   * database context before the transaction begins.
   *
   * `readOnly` and `timeoutMs` are enforced by the database. An adapter that
   * cannot do so refuses them with `unsupported_feature`. Inside a transaction,
   * `work` joins the active one, whose options are settled, so none are taken.
   */
  async transaction<T>(
    work: (txSession: Session) => Promise<T>,
    options?: Omit<TransactionOptions, "tenant">,
  ): Promise<T> {
    const settings = transactionSettings(options);
    if (this.inTransaction) {
      const [given] = Object.keys(settings);
      if (given !== undefined) {
        throw new RepoError(
          REPO_ERROR_CODES.INVALID_ARGUMENT,
          `the session is already in a transaction, whose options cannot change: ${given}`,
          { option: given },
        );
      }
      return work(this);
    }
    const { adapter } = this;
    if (typeof adapter.transaction !== "function") {
      throw new RepoError(
        REPO_ERROR_CODES.INVALID_ARGUMENT,
        "configured adapter does not support transactions",
      );
    }
    const inTransaction = (local: Adapter): Promise<T> =>
      work(
        new Session(
          local,
          {
            ...(this.tenant === undefined ? {} : { tenant: this.tenant }),
            unscoped: this.unscoped,
            context: this.context,
          },
          true,
        ),
      );
    const all = { ...settings, ...hostTenant(this) };
    if (settings.readOnly === undefined && settings.timeoutMs === undefined)
      return adapter.transaction(() => inTransaction(adapter), all);
    if (typeof adapter.governedTransaction !== "function") {
      throw new RepoError(
        "unsupported_feature",
        "the adapter cannot enforce readOnly or timeoutMs in a transaction",
      );
    }
    return adapter.governedTransaction(inTransaction, all);
  }
}

const TRANSACTION_OPTIONS = ["signal", "dbContext", "readOnly", "timeoutMs"];

/** The options that a caller gave a value, or a refusal of one that means nothing here. */
function transactionSettings(
  options: Omit<TransactionOptions, "tenant"> | undefined,
): TransactionOptions {
  const refuse = (message: string, details = {}): never => {
    throw new RepoError(REPO_ERROR_CODES.INVALID_ARGUMENT, message, details);
  };
  if (options === undefined || options === null) return {};
  if (typeof options !== "object" || Array.isArray(options))
    return refuse("the options of a transaction must be an object");
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (key === "tenant")
      refuse(
        "a transaction has the tenant of its session: create the session with it",
      );
    if (!TRANSACTION_OPTIONS.includes(key))
      refuse(
        `a transaction takes ${TRANSACTION_OPTIONS.join(", ")}, not ${key}`,
        { option: key },
      );
    if (value === undefined) continue;
    if (key === "readOnly" && typeof value !== "boolean")
      refuse("readOnly must be true or false", { option: key });
    if (
      key === "timeoutMs" &&
      (!Number.isSafeInteger(value) ||
        (value as number) < 1 ||
        (value as number) > 60_000)
    )
      refuse("timeoutMs must be a whole number from 1 to 60000", {
        option: key,
      });
    // An ordinary transaction may write already.
    if (key === "readOnly" && value === false) continue;
    settings[key] = value;
  }
  return settings;
}

/** The tenant that the session's engines and transactions name; an unscoped session names none. */
function hostTenant(session: Session): { readonly tenant?: TenantValue } {
  return session.unscoped || session.tenant === undefined
    ? {}
    : { tenant: session.tenant };
}

function boundEngine(session: Session, domain: Domain): Engine {
  const scope: TrustedScope = {
    ...hostTenant(session),
    ...session.context,
  };
  return new Engine(domain, session.adapter, scope);
}

function refuseMissingTenantColumn(domain: Domain, writes: boolean): never {
  throw new RepoError(
    REPO_ERROR_CODES.MISSING_TENANT_SCOPE,
    `the session has a tenant, but the domain ${domain.name} does not say which column holds it: declare source.tenant_field, or use a session with { unscoped: true }` +
      (writes
        ? "; if all tenants share the table, declare writes.scope.shared to write it"
        : ""),
    { domain: domain.name, relation: domain.table },
  );
}

/** Whether the session may read `domain`: its tenant limits the rows, or the session is unscoped. */
export function canRead(session: Session, domain: Domain): boolean {
  return session.unscoped || hasTenantScope(domain);
}

/**
 * Whether the rows of a child collection without a tenant column are limited by
 * their parents: the relationship owns them, and the parents are limited to the
 * tenant themselves (`held`, if they have no tenant column either). A child that
 * has the column is limited by it.
 */
export function holdsChildren(
  session: Session,
  parent: Domain,
  held: boolean,
  rel: NormalizedWriteRel,
): boolean {
  if (session.unscoped || hasTenantScope(rel.domain) || !rel.owned) return false;
  return hasTenantScope(parent) || (held && !parent.writeShared);
}

/** Refuses a domain that the session may not read. */
export function admitRead(session: Session, domain: Domain): void {
  if (!canRead(session, domain)) refuseMissingTenantColumn(domain, false);
}

/** Refuses a selection that reads a domain the tenant does not limit, before the first statement. */
export function admitReads(session: Session, spec: Spec, held = false): void {
  if (!held) admitRead(session, spec.domain);
  for (const child of spec.children.values()) {
    admitReads(
      session,
      child.spec,
      holdsChildren(session, spec.domain, held, child.rel),
    );
  }
}

/** The engine for one level of a selection; the parents of `held` rows limit them. */
export function levelEngine(
  session: Session,
  domain: Domain,
  held: boolean,
): Engine {
  return held ? boundEngine(session, domain) : session.engine(domain);
}

/** The engine for a write, which may also go to a table that all tenants share. */
export function writeEngine(session: Session, domain: Domain): Engine {
  if (!canRead(session, domain) && !domain.writeShared)
    refuseMissingTenantColumn(domain, true);
  return boundEngine(session, domain);
}

/** The engine for writes to the children of a row of `parent`, each of them limited to that row's key. */
export function childWriteEngine(
  session: Session,
  parent: Domain,
  rel: NormalizedWriteRel,
): Engine {
  const engine = holdsChildren(session, parent, false, rel)
    ? boundEngine(session, heldDomain(rel.domain))
    : writeEngine(session, rel.domain);
  if (!rel.writable) {
    throw new RepoError(
      REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE,
      "relationship is not writable",
    );
  }
  return engine;
}

export function createSession(
  adapter: Adapter,
  options: SessionOptions = {},
): Session {
  return new Session(adapter, options);
}

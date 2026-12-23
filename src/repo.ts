import {
  Expr,
  WriteCommand,
  type Domain,
  type Expression,
} from "@selecto/typescript";
import {
  deepClone,
  holdValues,
  valuesHeld,
  type RepoPolicy,
  type UpdateOptions,
} from "./diff.js";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import { loadTree } from "./loader.js";
import { ConePlan, prepareConeUpdate, writtenRow } from "./plan.js";
import {
  WrittenChildren,
  needsJoin,
  requireFixedFields,
  withChildTenant,
  withParentTenant,
} from "./related.js";
import {
  admitRead,
  admitReads,
  canRead,
  childWriteEngine,
  holdsChildren,
  writeEngine,
  type Session,
} from "./session.js";
import { buildSpec, getWriteRelationships, type Spec } from "./spec.js";
import { checkValues } from "./value.js";

/**
 * Editable governed cone loaded from a Selecto query.
 * Retains its immutable baseline snapshot, opaque row revision, and exact
 * selection write boundary.
 */
export class Cone {
  readonly repo: Repo;
  readonly session: Session;
  readonly spec: Spec;
  readonly id: unknown;
  readonly rowRevision: string;
  readonly childRevisions: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly original: Readonly<Record<string, unknown>>;
  readonly #data: Readonly<Record<string, unknown>>;

  constructor(params: {
    repo: Repo;
    session: Session;
    spec: Spec;
    id: unknown;
    rowRevision: string;
    childRevisions: Readonly<Record<string, Readonly<Record<string, string>>>>;
    data: Record<string, unknown>;
    /** Stored values of withheld fields, which writes are compared with. */
    held?: Readonly<Record<string, unknown>> | undefined;
  }) {
    this.repo = params.repo;
    this.session = params.session;
    this.spec = params.spec;
    this.id = params.id;
    this.rowRevision = params.rowRevision;
    this.childRevisions = params.childRevisions;
    this.original = deepClone(params.data);
    this.#data = deepClone(params.data);
    if (params.held) holdValues(this, params.held);
    Object.freeze(this);
  }

  get policy(): RepoPolicy {
    return this.repo.policy;
  }

  get updatableRelationships(): readonly string[] {
    return [...this.spec.updatableRelationships];
  }

  /** Returns a fresh mutable deep clone of the cone's nested apex/rim/child data. */
  data(): Record<string, unknown> {
    return deepClone(this.#data);
  }

  /** Validates and compiles a cone update plan without touching the database. */
  prepareUpdate(
    proposed: Readonly<Record<string, unknown>>,
    opts: UpdateOptions = {},
  ): ConePlan {
    return prepareConeUpdate(this, proposed, opts);
  }

  /** Prepares and atomically executes a cone update, returning the refreshed Cone. */
  async update(
    proposed: Readonly<Record<string, unknown>>,
    opts: UpdateOptions = {},
  ): Promise<Cone> {
    const plan = this.prepareUpdate(proposed, opts);
    return plan.execute();
  }

  inSession(session: Session): Cone {
    return new Cone({
      repo: this.repo,
      session,
      spec: this.spec,
      id: this.id,
      rowRevision: this.rowRevision,
      childRevisions: this.childRevisions,
      data: this.#data,
      held: valuesHeld(this),
    });
  }

  withReloaded(
    data: Record<string, unknown>,
    rowRevision: string,
    childRevisions: Readonly<Record<string, Readonly<Record<string, string>>>>,
    held?: Readonly<Record<string, unknown>>,
  ): Cone {
    return new Cone({
      repo: this.repo,
      session: this.session,
      spec: this.spec,
      id: data[this.spec.primaryKey],
      rowRevision,
      childRevisions,
      data,
      held,
    });
  }
}

/** The columns whose distinct combinations a `distinct()` query returns. */
function distinctGroups(
  spec: Spec,
  orderBy: readonly { readonly field: string }[],
): readonly string[] {
  const columns = new Set([
    ...spec.rootFields,
    ...[...spec.rims.values()].flatMap((rim) =>
      rim.fields.map((field) => `${rim.name}.${field}`),
    ),
    ...spec.rawSelects.map((expr) => String(expr.arguments[0])),
  ]);
  const unselected = orderBy.find(({ field }) => !columns.has(field));
  if (unselected) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ARGUMENT,
      `distinct() rows cannot be ordered by ${unselected.field}, which is not selected`,
      { field: unselected.field, reason: "distinct_order_by" },
    );
  }
  return [...columns];
}

interface QueryState {
  readonly selected: readonly string[];
  readonly selectExprs: readonly Expression[];
  readonly predicates: readonly Expression[];
  readonly orderBy: readonly {
    readonly field: string;
    readonly direction: "asc" | "desc";
  }[];
  readonly groupBy: readonly string[];
  readonly distinct: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Immutable fluent query builder shared by read-only projections (`rows`,
 * `row`, `findRow`) and editable cones (`cones`, `cone`, `findCone`).
 */
export class RepoQuery {
  readonly #repo: Repo;
  readonly #session: Session;
  readonly #state: QueryState;

  constructor(repo: Repo, session: Session, state?: QueryState) {
    this.#repo = repo;
    this.#session = session;
    this.#state = state ?? {
      selected: [],
      selectExprs: [],
      predicates: [],
      orderBy: [],
      groupBy: [],
      distinct: false,
    };
    Object.freeze(this);
  }

  #next(patch: Partial<QueryState>): RepoQuery {
    return new RepoQuery(this.#repo, this.#session, {
      ...this.#state,
      ...patch,
    });
  }

  select(...fields: readonly string[]): RepoQuery {
    return this.#next({ selected: [...this.#state.selected, ...fields] });
  }

  selectExpr(...exprs: readonly Expression[]): RepoQuery {
    return this.#next({
      selectExprs: [...this.#state.selectExprs, ...exprs],
    });
  }

  where(...predicates: readonly Expression[]): RepoQuery {
    return this.#next({
      predicates: [...this.#state.predicates, ...predicates],
    });
  }

  whereExists(path: string, predicate?: Expression): RepoQuery {
    return this.where(Expr.exists(path, predicate));
  }

  orderBy(field: string, direction: "asc" | "desc" = "asc"): RepoQuery {
    return this.#next({
      orderBy: [...this.#state.orderBy, { field, direction }],
    });
  }

  groupBy(...fields: readonly string[]): RepoQuery {
    return this.#next({ groupBy: [...this.#state.groupBy, ...fields] });
  }

  /**
   * Returns each combination of the selected fields once. The primary key is
   * not added to such a query, and it can only be ordered by selected fields.
   */
  distinct(flag = true): RepoQuery {
    return this.#next({ distinct: flag });
  }

  limit(n: number): RepoQuery {
    return this.#next({ limit: n });
  }

  offset(n: number): RepoQuery {
    return this.#next({ offset: n });
  }

  /**
   * Executes a read-only nested query returning plain objects (apex + rims +
   * child arrays) with zero cone mutation overhead.
   */
  async rows(): Promise<Record<string, unknown>[]> {
    const spec = buildSpec(
      this.#repo.domain,
      this.#state,
      "rows",
      this.#repo.policy,
    );
    const { rows } = await loadTree(this.#session, spec, "rows", {
      predicates: this.#state.predicates,
      orderBy: this.#state.orderBy,
      groupBy: this.#state.distinct
        ? distinctGroups(spec, this.#state.orderBy)
        : this.#state.groupBy,
      ...(this.#state.limit === undefined ? {} : { limit: this.#state.limit }),
      ...(this.#state.offset === undefined
        ? {}
        : { offset: this.#state.offset }),
    });
    return rows;
  }

  /** Enough rows to tell one match from several, within the caller's own limit. */
  #atMostTwo(): RepoQuery {
    return this.limit(Math.min(this.#state.limit ?? 2, 2));
  }

  /** Executes a read-only query expecting exactly one nested row. */
  async row(): Promise<Record<string, unknown>> {
    const list = await this.#atMostTwo().rows();
    if (list.length === 0) {
      throw new RepoError(
        REPO_ERROR_CODES.RECORD_NOT_FOUND,
        "record not found",
        { domain: this.#repo.domain.name },
      );
    }
    if (list.length > 1) {
      throw new RepoError(
        REPO_ERROR_CODES.MULTIPLE_MATCHES,
        "query matched multiple rows",
        { domain: this.#repo.domain.name },
      );
    }
    return list[0]!;
  }

  /** Finds a single read-only nested row by primary key. */
  async findRow(id: unknown): Promise<Record<string, unknown>> {
    return this.where(Expr.eq(this.#repo.domain.primaryKey, id)).row();
  }

  /** Loads editable Cones whose query selection defines the exact write boundary. */
  async cones(): Promise<Cone[]> {
    const spec = buildSpec(
      this.#repo.domain,
      this.#state,
      "cone",
      this.#repo.policy,
    );
    const { rows, meta } = await loadTree(this.#session, spec, "cone", {
      predicates: this.#state.predicates,
      orderBy: this.#state.orderBy,
      ...(this.#state.limit === undefined ? {} : { limit: this.#state.limit }),
      ...(this.#state.offset === undefined
        ? {}
        : { offset: this.#state.offset }),
    });
    return rows.map(
      (row, i) =>
        new Cone({
          repo: this.#repo,
          session: this.#session,
          spec,
          id: row[spec.primaryKey],
          rowRevision: meta.rootRevisions[i] ?? "",
          childRevisions: meta.childRevisions[i] ?? {},
          data: row,
          held: meta.held[i],
        }),
    );
  }

  /** Loads a single editable Cone (refuses on 0 or >1 matches). */
  async cone(): Promise<Cone> {
    const list = await this.#atMostTwo().cones();
    if (list.length === 0) {
      throw new RepoError(REPO_ERROR_CODES.RECORD_NOT_FOUND, "cone not found", {
        domain: this.#repo.domain.name,
      });
    }
    if (list.length > 1) {
      throw new RepoError(
        REPO_ERROR_CODES.MULTIPLE_MATCHES,
        "query matched multiple cones",
        { domain: this.#repo.domain.name },
      );
    }
    return list[0]!;
  }

  /** Finds a single editable Cone by primary key. */
  async findCone(id: unknown): Promise<Cone> {
    return this.where(Expr.eq(this.#repo.domain.primaryKey, id)).cone();
  }
}

/** Domain-scoped entry point for read-only nested rows and editable cones. */
export class Repo {
  readonly domain: Domain;
  readonly policy: RepoPolicy;

  constructor(domain: Domain, policy: RepoPolicy = {}) {
    this.domain = domain;
    this.policy = policy;
    Object.freeze(this);
  }

  query(session: Session): RepoQuery {
    return new RepoQuery(this, session);
  }

  /**
   * Inserts a root record and optional owned child collections atomically in
   * one transaction, then reloads the newly created record as an editable Cone.
   *
   * A session with a tenant may write a table that all tenants share
   * (`writes.scope.shared`), but not read it. The cone then holds the stored values
   * of the root's `reloadFields` as the write returned them, and no row revision.
   */
  async createCone(
    session: Session,
    attrs: Readonly<Record<string, unknown>>,
    reloadFields?: readonly string[],
  ): Promise<Cone> {
    const pk = this.domain.primaryKey;
    const writeRels = getWriteRelationships(this.domain, this.policy);
    const writes =
      this.domain.writes && typeof this.domain.writes === "object"
        ? (this.domain.writes as Record<string, unknown>)
        : undefined;
    const hostBound = new Set(
      writes?.host_bound_fields && typeof writes.host_bound_fields === "object"
        ? Object.keys(writes.host_bound_fields as Record<string, unknown>)
        : [],
    );

    const rootAttrs: Record<string, unknown> = {};
    const nestedCreates: {
      relName: string;
      items: Record<string, unknown>[];
    }[] = [];

    for (const [k, v] of Object.entries(attrs)) {
      if (hostBound.has(k)) {
        throw new RepoError(
          REPO_ERROR_CODES.HOST_BOUND_FIELD,
          `field ${k} is host-bound and cannot be supplied by caller`,
          { field: k },
        );
      }
      const rel = writeRels.get(k);
      if (rel && rel.writable && Array.isArray(v)) {
        const items: Record<string, unknown>[] = [];
        const childHB = new Set(
          rel.domain.writes &&
            typeof rel.domain.writes === "object" &&
            (rel.domain.writes as Record<string, unknown>).host_bound_fields
            ? Object.keys(
                (rel.domain.writes as Record<string, unknown>)
                  .host_bound_fields as Record<string, unknown>,
              )
            : [],
        );
        for (const rawItem of v) {
          if (
            !rawItem ||
            typeof rawItem !== "object" ||
            Array.isArray(rawItem)
          ) {
            throw new RepoError(
              REPO_ERROR_CODES.INVALID_ARGUMENT,
              `child items in ${k} must be objects`,
              { relationship: k },
            );
          }
          const copy: Record<string, unknown> = deepClone(
            rawItem as Record<string, unknown>,
          );
          for (const ck of Object.keys(copy)) {
            if (childHB.has(ck)) {
              throw new RepoError(
                REPO_ERROR_CODES.HOST_BOUND_FIELD,
                `child field ${ck} is host-bound`,
                { relationship: k, field: ck },
              );
            }
          }
          const binds = this.policy.bindOnCreate?.[k];
          if (binds) {
            for (const [childField, parentField] of Object.entries(binds)) {
              if (Object.hasOwn(attrs, parentField)) {
                copy[childField] = attrs[parentField];
              }
            }
          }
          checkValues(rel.domain, copy, k);
          items.push(withChildTenant(session, k, rel.domain, copy));
        }
        nestedCreates.push({ relName: k, items });
        continue;
      }
      rootAttrs[k] = v;
    }

    checkValues(this.domain, rootAttrs);

    // What cannot be written or read back is refused before the first statement.
    writeEngine(session, this.domain);
    const childKeys = new Set<string>();
    for (const { relName, items } of nestedCreates) {
      const rel = writeRels.get(relName)!;
      childWriteEngine(session, this.domain, rel);
      requireFixedFields(session, relName, rel, items);
      if (needsJoin(session, rel) && items.length > 0) admitRead(session, this.domain);
      if (holdsChildren(session, this.domain, false, rel))
        childKeys.add(rel.parentKey);
    }
    const spec = buildSpec(
      this.domain,
      {
        selected: reloadFields ?? [],
        selectExprs: [],
        predicates: [],
        groupBy: [],
        distinct: false,
      },
      "cone",
      this.policy,
    );
    const reload =
      canRead(session, this.domain) || spec.rims.size + spec.children.size > 0;
    if (reload) admitReads(session, spec);
    const returning = reload
      ? [...new Set([pk, ...childKeys])]
      : [...new Set([...spec.rootFields, ...childKeys])];

    const cone = await session.transaction(async (txSession) => {
      const rootEngine = writeEngine(txSession, this.domain);
      const res = await rootEngine.executeWrite(
        new WriteCommand({
          operation: "insert",
          relation: this.domain.table,
          assignments: rootAttrs,
          expectedCount: 1,
          metadata: { returning },
        }),
      );
      const newId = res.values?.[pk] ?? rootAttrs[pk];
      if (newId === undefined || newId === null) {
        throw new RepoError(
          REPO_ERROR_CODES.INVALID_IDENTITY,
          `insert did not return primary key ${pk}`,
          { domain: this.domain.name },
        );
      }

      for (const { relName, items } of nestedCreates) {
        const rel = writeRels.get(relName)!;
        const joined = needsJoin(session, rel);
        const parentKeyVal =
          rel.parentKey === pk
            ? newId
            : (res.values?.[rel.parentKey] ?? rootAttrs[rel.parentKey]);
        if (
          childKeys.has(rel.parentKey) &&
          (parentKeyVal === undefined || parentKeyVal === null)
        ) {
          throw new RepoError(
            REPO_ERROR_CODES.INVALID_IDENTITY,
            `${relName} needs a value of ${rel.parentKey}`,
            { domain: this.domain.name, relationship: relName },
          );
        }
        if (items.length === 0) continue;
        const childEngine = childWriteEngine(
          txSession,
          this.domain,
          await withParentTenant(txSession, this.domain, newId, relName, rel),
        );
        const childPk = rel.domain.primaryKey;
        const created: unknown[] = [];
        for (const item of items) {
          const { values } = await childEngine.executeWrite(
            new WriteCommand({
              operation: "insert",
              relation: rel.domain.table,
              assignments: { ...item, [rel.childKey]: parentKeyVal },
              expectedCount: 1,
              ...(joined ? { metadata: { returning: [childPk] } } : {}),
            }),
          );
          created.push(values?.[childPk]);
        }
        if (joined)
          await new WrittenChildren(
            txSession,
            this.domain,
            parentKeyVal,
            relName,
            rel,
          ).stored(created);
      }

      if (!reload) {
        return new Cone({
          repo: this,
          session: txSession,
          spec,
          id: newId,
          rowRevision: "",
          childRevisions: {},
          data: writtenRow(spec, res),
        });
      }
      let q = this.query(txSession);
      if (reloadFields && reloadFields.length > 0) {
        q = q.select(...reloadFields);
      }
      return q.findCone(newId);
    });
    // The transaction is over: an update of this cone needs one of its own.
    return cone.inSession(session);
  }
}

export function defineRepo(domain: Domain, policy: RepoPolicy = {}): Repo {
  return new Repo(domain, policy);
}

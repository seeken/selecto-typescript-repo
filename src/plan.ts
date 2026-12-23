import {
  Expr,
  WriteCommand,
  telemetryOperation,
  telemetryStage,
  type Engine,
  type Expression,
  type Statement,
  type WriteResult,
} from "@selecto/typescript";
import {
  diffCone,
  storedValue,
  type ChildDelta,
  type DiffResult,
  type UpdateOptions,
} from "./diff.js";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import { loadTree } from "./loader.js";
import {
  engineTenant,
  mergeAdapter,
  planMerge,
  withMerge,
  type MergeAdapter,
  type MergePlan,
} from "./merge.js";
import {
  WrittenChildren,
  needsJoin,
  relatedCondition,
  requireFixedFields,
  withParentTenant,
} from "./related.js";
import type { Cone } from "./repo.js";
import {
  admitRead,
  canRead,
  childWriteEngine,
  holdsChildren,
  levelEngine,
  readOnlyDomain,
  writeEngine,
  type Session,
} from "./session.js";
import type { ChildSpec, Spec } from "./spec.js";
import { canonicalId } from "./value.js";

export interface PreviewStatement {
  readonly kind: "anchor" | "merge" | "update" | "insert" | "delete";
  readonly relation: string;
  readonly sql: string;
  readonly params: readonly unknown[];
}

type ChildStep =
  | {
      readonly kind: "merge";
      readonly relationship: string;
      readonly engine: Engine;
      readonly merge: MergePlan;
      readonly commands: readonly WriteCommand[];
      /**
       * Locks the children whose changed fields choose their parent. A MERGE that
       * waits for a row goes on with the parents as they were before the wait.
       */
      readonly lock: () => Promise<void>;
    }
  | {
      readonly kind: "write";
      readonly relationship: string;
      readonly engine: Engine;
      readonly command: WriteCommand;
    };

/** The writes of one child delta: inserts first, then updates and deletes. */
function childCommands(
  cone: Cone,
  cs: ChildSpec,
  delta: ChildDelta,
  related: Expression | undefined,
): { inserts: WriteCommand[]; changes: WriteCommand[] } {
  const relation = cs.domain.table;
  const childPk = cs.spec.primaryKey;
  const parentKeyVal = storedValue(cone, cs.parentKey);
  const owned = (childId: unknown) =>
    Expr.all(
      Expr.eq(childPk, childId),
      Expr.eq(cs.childKey, parentKeyVal),
      ...(related ? [related] : []),
    );
  // `verifyChildRevisions` compares every revision. A domain that requires one
  // wants it on the command too.
  const declared = cs.domain.writes?.row_revision as
    { readonly required?: unknown } | undefined;
  const revision = (childId: unknown): Record<string, unknown> => {
    const token = cone.childRevisions[cs.name]?.[canonicalId(childId)];
    return declared?.required === true && token ? { row_revision: token } : {};
  };
  return {
    inserts: delta.create.map(
      (row) =>
        new WriteCommand({
          operation: "insert",
          relation,
          assignments: { ...row, [cs.childKey]: parentKeyVal },
          expectedCount: 1,
          ...(needsJoin(cone.session, cs.rel) ? { metadata: { returning: [childPk] } } : {}),
        }),
    ),
    changes: [
      ...delta.update.map(
        ({ [childPk]: childId, ...patch }) =>
          new WriteCommand({
            operation: "update",
            relation,
            assignments: patch,
            predicate: owned(childId),
            expectedCount: 1,
            metadata: revision(childId),
          }),
      ),
      ...delta.delete.map(
        (row) =>
          new WriteCommand({
            operation: "delete",
            relation,
            predicate: owned(row[childPk]),
            expectedCount: 1,
            metadata: revision(row[childPk]),
          }),
      ),
    ],
  };
}

/**
 * Refuses the update when a child that it changes is no longer the row that the
 * cone was loaded with. On PostgreSQL the rows stay locked until they are
 * written. A row that is gone is left to its write, which then finds none.
 */
async function verifyChildRevisions(
  session: Session,
  cone: Cone,
  diff: DiffResult,
): Promise<void> {
  const { spec, childRevisions } = cone;
  for (const [name, delta] of Object.entries(diff.children)) {
    const cs = spec.children.get(name)!,
      pk = cs.spec.primaryKey,
      loaded = childRevisions[name] ?? {};
    const ids = [...delta.update, ...delta.delete]
      .map((row) => row[pk])
      .filter((id) => Object.hasOwn(loaded, canonicalId(id)));
    if (ids.length === 0) continue;
    const held = holdsChildren(session, spec.domain, false, cs.rel);
    const rows = Expr.all(
      Expr.in(pk, ...ids),
      Expr.eq(cs.childKey, storedValue(cone, cs.parentKey)),
    );
    if (supportsForShare(session)) {
      const locking = levelEngine(
        session,
        readOnlyDomain(cs.spec.domain),
        held,
      );
      // One order for every update, so that two of them cannot wait for each other.
      await locking.all(
        locking.query().select(pk).where(rows).orderBy(pk).forUpdate(),
      );
    }
    const engine = levelEngine(session, cs.spec.domain, held);
    const live = await engine.all(engine.query().select(pk).where(rows));
    for (const [index, [id]] of live.rows.entries()) {
      const expected = loaded[canonicalId(id)],
        actual = live.rowRevisions?.[index];
      if (actual === expected) continue;
      throw new RepoError(
        REPO_ERROR_CODES.STALE_REVISION,
        `a row of ${name} was modified concurrently`,
        { relationship: name, id, expected, actual },
      );
    }
  }
}

/** The child writes of a cone update in order, each group as one MERGE where `planMerge` has one. */
async function* childSteps(
  session: Session,
  cone: Cone,
  diff: DiffResult,
): AsyncGenerator<ChildStep> {
  const adapter = await mergeAdapter(session.adapter);
  for (const relName of Object.keys(diff.children).sort()) {
    const cs = cone.spec.children.get(relName)!;
    const joined = needsJoin(session, cs.rel);
    const engine = childWriteEngine(
      session,
      cone.spec.domain,
      await withParentTenant(
        session,
        cone.spec.domain,
        cone.id,
        relName,
        cs.rel,
      ),
    );
    const { inserts, changes } = childCommands(
      cone,
      cs,
      diff.children[relName]!,
      joined
        ? relatedCondition(
            session,
            cone.spec.domain,
            relName,
            cs.rel,
            storedValue(cone, cs.parentKey),
            Object.keys(diff.children).map(
              (name) => cone.spec.children.get(name)!.domain,
            ),
          )
        : undefined,
    );
    // Beside other changes, a MERGE inserts rows in the planner's order, and
    // new rows take their generated keys in that order. Several inserts
    // therefore have a MERGE of their own.
    const groups =
      inserts.length > 1 ? [inserts, changes] : [[...inserts, ...changes]];
    for (const commands of groups) {
      const merge =
        adapter && !joined ? await planMerge(adapter, engine, commands) : undefined;
      if (merge) {
        const checked = merge.rows.filter(
          (row) => row.op === "update" && row.condition !== undefined,
        );
        yield {
          kind: "merge",
          relationship: relName,
          engine,
          merge,
          commands,
          lock: async () => {
            if (checked.length === 0) return;
            const pk = cs.spec.primaryKey;
            const locking = levelEngine(
              session,
              readOnlyDomain(cs.spec.domain),
              holdsChildren(session, cone.spec.domain, false, cs.rel),
            );
            await locking.all(
              locking
                .query()
                .select(pk)
                .where(Expr.in(pk, ...checked.map((row) => row.match![pk])))
                .orderBy(pk)
                .forUpdate(),
            );
          },
        };
        continue;
      }
      for (const command of commands)
        yield { kind: "write", relationship: relName, engine, command };
    }
  }
}

/**
 * Sends a MERGE under a savepoint. If the table does not allow it, or the
 * database refuses it, the same rows are written one by one, so the error is
 * the one a single-row write reports.
 */
async function executeMerge(
  session: Session,
  { engine, merge, commands, lock }: ChildStep & { kind: "merge" },
): Promise<void> {
  const adapter = session.adapter as MergeAdapter;
  // The adapter sends the statement itself, so the write is reported here, as
  // `Engine.executeWrite` reports a single row.
  const write = (): Promise<void> =>
    telemetryOperation({ operationKind: "write_execute" }, () =>
      telemetryStage("write_execute", { shape: "detail" }, async (span) => {
        if (span) span.attributes["selecto.write.phase"] = "execute";
        const known = span?.options.domains?.get(engine.domain);
        if (known)
          for (let owner = span; owner; owner = owner.parent)
            owner.domain(known);
        const finish = (result: string): void => {
          span?.writeResult("execute", result);
          span?.parent?.writeResult("execute", result);
        };
        try {
          await lock();
          await adapter.executeCompiledDeltaMergeUnsafe(merge.compiled);
          finish("committed");
        } catch (error) {
          finish("error");
          throw error;
        }
      }),
    );
  if (await withMerge(adapter, engine, merge, write)) return;
  for (const command of commands) await engine.executeWrite(command);
}

/**
 * The root row of a cone. Where only the parent's key limits the children to the
 * tenant, the row must still have the key that they are written with: since the
 * cone was loaded, that key may have gone to a row of another tenant.
 */
function rootRow(cone: Cone, diff: DiffResult): Expression {
  const { spec, session } = cone;
  const keys = new Set(
    Object.keys(diff.children)
      .map((name) => spec.children.get(name)!)
      .filter(({ rel }) => holdsChildren(session, spec.domain, false, rel))
      .map(({ parentKey }) => parentKey)
      .filter((key) => key !== spec.primaryKey),
  );
  const identity = Expr.eq(spec.primaryKey, cone.id);
  return keys.size === 0
    ? identity
    : Expr.all(
        identity,
        ...[...keys].map((key) => Expr.eq(key, storedValue(cone, key))),
      );
}

export interface ConePreview {
  readonly noOp: boolean;
  readonly usesAnchor: boolean;
  readonly relation: string;
  readonly statements: readonly PreviewStatement[];
  readonly diff: DiffResult;
}

/**
 * Compiled, previewable cone update plan.
 *
 * When only owned child rows change (`usesAnchor === true`), the parent row is
 * verified (and row-locked via `FOR SHARE` on PostgreSQL) and its `rowRevision`
 * checked inside the transaction without issuing an `UPDATE` on the parent table
 * — so parent `BEFORE UPDATE` triggers never fire.
 */
export class ConePlan {
  readonly cone: Cone;
  readonly diff: DiffResult;
  readonly usesAnchor: boolean;
  readonly #revisionToken: string;

  constructor(
    cone: Cone,
    diff: DiffResult,
    usesAnchor: boolean,
    revisionToken: string,
  ) {
    this.cone = cone;
    this.diff = diff;
    this.usesAnchor = usesAnchor;
    this.#revisionToken = revisionToken;
    Object.freeze(this);
  }

  get isNoOp(): boolean {
    return this.diff.noOp;
  }

  /** Previews the compiled SQL statements without mutating the database. */
  async preview(): Promise<ConePreview> {
    const relation = this.cone.spec.domain.table;
    if (this.isNoOp) {
      return {
        noOp: true,
        usesAnchor: false,
        relation,
        statements: [],
        diff: this.diff,
      };
    }

    const statements: PreviewStatement[] = [];
    const rootEngine = writeEngine(this.cone.session, this.cone.spec.domain);
    const pk = this.cone.spec.primaryKey;
    const row = rootRow(this.cone, this.diff);

    if (this.usesAnchor) {
      const readEngine = this.cone.session.readEngine(this.cone.spec.domain);
      const anchorStmt = await compileAnchorStatement(
        readEngine,
        pk,
        row,
      );
      statements.push({
        kind: "anchor",
        relation,
        sql: anchorStmt.sql,
        params: anchorStmt.params,
      });
    } else {
      const cmd = new WriteCommand({
        operation: "update",
        relation,
        assignments: this.diff.rootSet,
        predicate: row,
        expectedCount: 1,
        metadata: this.#revisionToken
          ? { row_revision: this.#revisionToken }
          : {},
      });
      const compiled = extractPreview(await rootEngine.previewWrite(cmd));
      statements.push({
        kind: "update",
        relation,
        sql: compiled.sql,
        params: compiled.params,
      });
    }

    for await (const step of childSteps(
      this.cone.session,
      this.cone,
      this.diff,
    )) {
      const relation = step.engine.domain.table;
      if (
        step.kind === "merge" &&
        (await withMerge(
          this.cone.session.adapter as MergeAdapter,
          step.engine,
          step.merge,
          () => Promise.resolve(),
        ))
      ) {
        const { sql, params } = step.merge.compiled;
        statements.push({ kind: "merge", relation, sql, params });
        continue;
      }
      for (const command of step.kind === "merge"
        ? step.commands
        : [step.command]) {
        const { sql, params } = extractPreview(
          await step.engine.previewWrite(command),
        );
        statements.push({
          kind: command.operation as "insert" | "update" | "delete",
          relation,
          sql,
          params,
        });
      }
    }

    return {
      noOp: false,
      usesAnchor: this.usesAnchor,
      relation,
      statements,
      diff: this.diff,
    };
  }

  /** Executes the plan atomically and returns the freshly reloaded Cone. */
  async execute(): Promise<Cone> {
    if (this.isNoOp) {
      return this.cone;
    }

    const pk = this.cone.spec.primaryKey;
    const revToken = this.#revisionToken;
    const { session, spec } = this.cone;
    const row = rootRow(this.cone, this.diff);
    const readable = canRead(session, spec.domain);
    // What the session may not write is refused before the first statement.
    writeEngine(session, spec.domain);
    for (const name of Object.keys(this.diff.children)) {
      const { rel } = spec.children.get(name)!;
      childWriteEngine(session, spec.domain, rel);
      requireFixedFields(session, name, rel, this.diff.children[name]!.create);
      if (needsJoin(session, rel)) admitRead(session, spec.domain);
    }

    // In a transaction of the host, a refused update takes back what it wrote,
    // so the cone still has the revisions of the rows.
    const atomic: Session["transaction"] = (work) =>
      session.inTransaction && session.adapter.transaction
        ? session.adapter.transaction(
            () => work(session),
            engineTenant(writeEngine(session, spec.domain)),
          )
        : session.transaction(work);
    return atomic(async (txSession) => {
      const rootEngine = writeEngine(txSession, spec.domain);

      if (this.usesAnchor) {
        // 1. Acquire row lock on PostgreSQL (FOR SHARE) via the read-only engine
        //    without issuing an UPDATE against the root table.
        if (supportsForShare(txSession)) {
          const lockEngine = txSession.readEngine(this.cone.spec.domain);
          const lockRes = await lockEngine.all(
            lockEngine
              .query()
              .select(pk)
              .where(row)
              .forShare(),
          );
          if (lockRes.rows.length !== 1) {
            throw new RepoError(
              REPO_ERROR_CODES.RECORD_NOT_FOUND,
              "cone root row no longer exists or moved outside tenant scope",
              { domain: this.cone.spec.domain.name, id: this.cone.id },
            );
          }
        }
        // 2. Verify live root identity and cryptographic rowRevision inside the transaction.
        const anchorRes = await rootEngine.all(
          rootEngine.query().select(pk).where(row),
        );
        if (anchorRes.rows.length !== 1) {
          throw new RepoError(
            REPO_ERROR_CODES.RECORD_NOT_FOUND,
            "cone root row no longer exists or moved outside tenant scope",
            { domain: this.cone.spec.domain.name, id: this.cone.id },
          );
        }
        const liveRev = anchorRes.rowRevisions?.[0] ?? "";
        if (revToken && liveRev && liveRev !== revToken) {
          throw new RepoError(
            REPO_ERROR_CODES.STALE_REVISION,
            "cone root row was modified concurrently",
            { expected: revToken, actual: liveRev },
          );
        }
      } else {
        const cmd = new WriteCommand({
          operation: "update",
          relation: this.cone.spec.domain.table,
          assignments: this.diff.rootSet,
          predicate: row,
          expectedCount: 1,
          metadata: {
            ...(revToken ? { row_revision: revToken } : {}),
            ...(readable ? {} : { returning: [...spec.rootFields] }),
          },
        });
        const written = await rootEngine.executeWrite(cmd);
        if (!readable) {
          return this.cone.withReloaded(writtenRow(spec, written), "", {});
        }
      }

      await verifyChildRevisions(txSession, this.cone, this.diff);
      const joined = Object.entries(this.diff.children)
        .filter(([name]) => needsJoin(session, spec.children.get(name)!.rel))
        .map(([name, delta]) => {
          const { rel, parentKey, spec: child } = spec.children.get(name)!;
          return {
            name,
            children: new WrittenChildren(
              txSession,
              spec.domain,
              storedValue(this.cone, parentKey),
              name,
              rel,
            ),
            updated: delta.update.map((patch) => patch[child.primaryKey]),
            deleted: delta.delete.map((patch) => patch[child.primaryKey]),
            created: [] as unknown[],
          };
        });
      // The statements that write the children decide, but this names the child.
      for (const { children, updated, deleted } of joined)
        await children.match([...updated, ...deleted]);

      for await (const step of childSteps(txSession, this.cone, this.diff)) {
        if (step.kind === "merge") {
          await executeMerge(txSession, step);
          continue;
        }
        const { values } = await step.engine.executeWrite(step.command);
        if (step.command.operation !== "insert") continue;
        joined
          .find(({ name }) => name === step.relationship)
          ?.created.push(values?.[step.engine.domain.primaryKey]);
      }
      for (const { children, updated, created } of joined)
        await children.stored([...updated, ...created]);

      const reloaded = await loadTree(txSession, this.cone.spec, "cone", {
        predicates: [Expr.eq(pk, this.cone.id)],
      });
      if (reloaded.rows.length === 0) {
        throw new RepoError(
          REPO_ERROR_CODES.RECORD_NOT_FOUND,
          "updated cone could not be reloaded",
          { domain: this.cone.spec.domain.name, id: this.cone.id },
        );
      }
      return this.cone.withReloaded(
        reloaded.rows[0]!,
        reloaded.meta.rootRevisions[0] ?? "",
        reloaded.meta.childRevisions[0] ?? {},
        reloaded.meta.held[0],
      );
    });
  }
}

export function prepareConeUpdate(
  cone: Cone,
  proposed: Readonly<Record<string, unknown>>,
  opts: UpdateOptions = {},
): ConePlan {
  const diff = diffCone(cone, proposed, opts);
  const usesAnchor =
    !diff.noOp &&
    Object.keys(diff.rootSet).length === 0 &&
    Object.keys(diff.children).length > 0;
  const revisionToken = opts.ifMatch || cone.rowRevision;
  const { domain } = cone.spec;
  if (
    !diff.noOp &&
    !revisionToken &&
    !canRead(cone.session, domain) &&
    domain.writes?.row_revision !== undefined
  ) {
    // The session could not read the revision that other cones carry.
    throw new RepoError(
      REPO_ERROR_CODES.ROW_REVISION_REQUIRED,
      `the session may not read ${domain.name}, so its cone has no row revision: pass ifMatch`,
      { domain: domain.name },
    );
  }
  return new ConePlan(cone, diff, usesAnchor, revisionToken);
}

/** The root fields that a write returned, for a table that the session may write and not read. */
export function writtenRow(
  spec: Spec,
  result: WriteResult,
): Record<string, unknown> {
  return Object.fromEntries(
    spec.rootFields.map((field) => {
      if (!result.values || !Object.hasOwn(result.values, field)) {
        throw new RepoError(
          REPO_ERROR_CODES.RECORD_NOT_FOUND,
          `the write did not return ${field}`,
          { domain: spec.domain.name, field },
        );
      }
      return [field, result.values[field]];
    }),
  );
}

function extractPreview(raw: Readonly<Record<string, unknown>>): {
  readonly sql: string;
  readonly params: readonly unknown[];
} {
  return {
    sql: typeof raw.sql === "string" ? raw.sql : "",
    params: Array.isArray(raw.params) ? raw.params : [],
  };
}

function supportsForShare(session: Cone["session"]): boolean {
  const name =
    typeof session.adapter.name === "function"
      ? session.adapter.name().toLowerCase()
      : "";
  return name.includes("postgres");
}

async function compileAnchorStatement(
  engine: ReturnType<Cone["session"]["engine"]>,
  pk: string,
  row: Expression,
): Promise<Statement> {
  const q = engine.query().select(pk).where(row);
  try {
    return await engine.compile(q.forShare());
  } catch {
    return await engine.compile(q);
  }
}

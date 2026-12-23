import {
  Expr,
  WriteCommand,
  type Engine,
  type Expression,
  type Statement,
  type WriteResult,
} from "@selecto/typescript";
import type { CompiledDeltaMerge } from "@selecto/typescript/postgresql";
import {
  diffCone,
  type ChildDelta,
  type DiffResult,
  type UpdateOptions,
} from "./diff.js";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import { loadTree } from "./loader.js";
import {
  engineTenant,
  mergeAdapter,
  mergeRetryable,
  planMerge,
  type MergeAdapter,
} from "./merge.js";
import {
  WrittenChildren,
  needsJoin,
  requireFixedFields,
  withParentTenant,
} from "./related.js";
import type { Cone } from "./repo.js";
import {
  admitRead,
  canRead,
  childWriteEngine,
  holdsChildren,
  writeEngine,
  type Session,
} from "./session.js";
import type { ChildSpec, Spec } from "./spec.js";

export interface PreviewStatement {
  readonly kind: "anchor" | "merge" | "update" | "insert" | "delete";
  readonly relation: string;
  readonly sql: string;
  readonly params: readonly unknown[];
}

type ChildStep =
  | {
      readonly kind: "merge";
      readonly engine: Engine;
      readonly merge: CompiledDeltaMerge;
      readonly commands: readonly WriteCommand[];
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
): { inserts: WriteCommand[]; changes: WriteCommand[] } {
  const relation = cs.domain.table;
  const childPk = cs.spec.primaryKey;
  const parentKeyVal = cone.original[cs.parentKey];
  const owned = (childId: unknown) =>
    Expr.all(Expr.eq(childPk, childId), Expr.eq(cs.childKey, parentKeyVal));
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
          }),
      ),
      ...delta.delete.map(
        (row) =>
          new WriteCommand({
            operation: "delete",
            relation,
            predicate: owned(row[childPk]),
            expectedCount: 1,
          }),
      ),
    ],
  };
}

/** The child writes of a cone update in order, each group as one MERGE where `planMerge` allows it. */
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
    );
    // Beside other changes, a MERGE inserts rows in the planner's order, and
    // new rows take their generated keys in that order. Several inserts
    // therefore have a MERGE of their own.
    const groups =
      inserts.length > 1 ? [inserts, changes] : [[...inserts, ...changes]];
    for (const commands of groups) {
      const merge =
        adapter && !joined
          ? await planMerge(adapter, engine, commands)
          : undefined;
      if (merge) {
        yield { kind: "merge", engine, merge, commands };
        continue;
      }
      for (const command of commands)
        yield { kind: "write", relationship: relName, engine, command };
    }
  }
}

/**
 * Sends a MERGE under a savepoint. If the database refuses it, the same rows
 * are written one by one, so the error is the one a single-row write reports.
 */
async function executeMerge(
  session: Session,
  { engine, merge, commands }: ChildStep & { kind: "merge" },
): Promise<void> {
  const adapter = session.adapter as MergeAdapter;
  try {
    await adapter.transaction!(
      () => adapter.executeCompiledDeltaMergeUnsafe(merge),
      engineTenant(engine),
    );
  } catch (error) {
    if (!mergeRetryable(error)) throw error;
    for (const command of commands) await engine.executeWrite(command);
  }
}

/**
 * The root row of a cone. Where only the parent's key limits the children to the
 * tenant, the row must still have the key that they are written with: since the
 * cone was loaded, that key may have gone to a row of another tenant.
 */
function rootRow(cone: Cone, diff: DiffResult): Expression {
  const { spec, session, original } = cone;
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
        ...[...keys].map((key) => Expr.eq(key, original[key])),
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
      const { sql, params } =
        step.kind === "merge"
          ? step.merge
          : extractPreview(await step.engine.previewWrite(step.command));
      statements.push({
        kind:
          step.kind === "merge"
            ? "merge"
            : (step.command.operation as "insert" | "update" | "delete"),
        relation: step.engine.domain.table,
        sql,
        params,
      });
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

    return session.transaction(async (txSession) => {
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

      const joined = Object.entries(this.diff.children)
        .filter(([name]) => needsJoin(session, spec.children.get(name)!.rel))
        .map(([name, delta]) => {
          const { rel, parentKey, spec: child } = spec.children.get(name)!;
          return {
            name,
            children: new WrittenChildren(
              txSession,
              spec.domain,
              this.cone.original[parentKey],
              name,
              rel,
            ),
            updated: delta.update.map((patch) => patch[child.primaryKey]),
            deleted: delta.delete.map((patch) => patch[child.primaryKey]),
            created: [] as unknown[],
          };
        });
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

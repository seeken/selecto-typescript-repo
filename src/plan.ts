import { Expr, WriteCommand, type Statement } from "@selecto/typescript";
import { diffCone, type DiffResult, type UpdateOptions } from "./diff.js";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";
import { loadTree } from "./loader.js";
import type { Cone } from "./repo.js";

export interface PreviewStatement {
  readonly kind: "anchor" | "update" | "insert" | "delete";
  readonly relation: string;
  readonly sql: string;
  readonly params: readonly unknown[];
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
    const rootEngine = this.cone.session.engine(this.cone.spec.domain);
    const pk = this.cone.spec.primaryKey;

    if (this.usesAnchor) {
      const readEngine = this.cone.session.readEngine(this.cone.spec.domain);
      const anchorStmt = await compileAnchorStatement(readEngine, pk, this.cone.id);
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
        predicate: Expr.eq(pk, this.cone.id),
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

    for (const relName of Object.keys(this.diff.children).sort()) {
      const cs = this.cone.spec.children.get(relName)!;
      const delta = this.diff.children[relName]!;
      const childEngine = this.cone.session.engine(cs.domain);
      const childPk = cs.spec.primaryKey;

      for (const row of delta.create) {
        const cmd = new WriteCommand({
          operation: "insert",
          relation: cs.domain.table,
          assignments: { ...row, [cs.childKey]: this.cone.original[cs.parentKey] },
          expectedCount: 1,
        });
        const compiled = extractPreview(await childEngine.previewWrite(cmd));
        statements.push({
          kind: "insert",
          relation: cs.domain.table,
          sql: compiled.sql,
          params: compiled.params,
        });
      }

      for (const row of delta.update) {
        const { [childPk]: childId, ...patch } = row;
        const cmd = new WriteCommand({
          operation: "update",
          relation: cs.domain.table,
          assignments: patch,
          predicate: Expr.all(
            Expr.eq(childPk, childId),
            Expr.eq(cs.childKey, this.cone.original[cs.parentKey]),
          ),
          expectedCount: 1,
        });
        const compiled = extractPreview(await childEngine.previewWrite(cmd));
        statements.push({
          kind: "update",
          relation: cs.domain.table,
          sql: compiled.sql,
          params: compiled.params,
        });
      }

      for (const row of delta.delete) {
        const childId = row[childPk];
        const cmd = new WriteCommand({
          operation: "delete",
          relation: cs.domain.table,
          predicate: Expr.all(
            Expr.eq(childPk, childId),
            Expr.eq(cs.childKey, this.cone.original[cs.parentKey]),
          ),
          expectedCount: 1,
        });
        const compiled = extractPreview(await childEngine.previewWrite(cmd));
        statements.push({
          kind: "delete",
          relation: cs.domain.table,
          sql: compiled.sql,
          params: compiled.params,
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

    return this.cone.session.transaction(async (txSession) => {
      const rootEngine = txSession.engine(this.cone.spec.domain);

      if (this.usesAnchor) {
        // 1. Acquire row lock on PostgreSQL (FOR SHARE) via the read-only engine
        //    without issuing an UPDATE against the root table.
        if (supportsForShare(txSession)) {
          const lockEngine = txSession.readEngine(this.cone.spec.domain);
          const lockRes = await lockEngine.all(
            lockEngine.query().select(pk).where(Expr.eq(pk, this.cone.id)).forShare(),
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
          rootEngine.query().select(pk).where(Expr.eq(pk, this.cone.id)),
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
          predicate: Expr.eq(pk, this.cone.id),
          expectedCount: 1,
          metadata: revToken ? { row_revision: revToken } : {},
        });
        await rootEngine.executeWrite(cmd);
      }

      for (const relName of Object.keys(this.diff.children).sort()) {
        const cs = this.cone.spec.children.get(relName)!;
        const delta = this.diff.children[relName]!;
        const childEngine = txSession.engine(cs.domain);
        const childPk = cs.spec.primaryKey;
        const parentKeyVal = this.cone.original[cs.parentKey];

        for (const row of delta.create) {
          await childEngine.executeWrite(
            new WriteCommand({
              operation: "insert",
              relation: cs.domain.table,
              assignments: { ...row, [cs.childKey]: parentKeyVal },
              expectedCount: 1,
            }),
          );
        }

        for (const row of delta.update) {
          const { [childPk]: childId, ...patch } = row;
          await childEngine.executeWrite(
            new WriteCommand({
              operation: "update",
              relation: cs.domain.table,
              assignments: patch,
              predicate: Expr.all(
                Expr.eq(childPk, childId),
                Expr.eq(cs.childKey, parentKeyVal),
              ),
              expectedCount: 1,
            }),
          );
        }

        for (const row of delta.delete) {
          const childId = row[childPk];
          await childEngine.executeWrite(
            new WriteCommand({
              operation: "delete",
              relation: cs.domain.table,
              predicate: Expr.all(
                Expr.eq(childPk, childId),
                Expr.eq(cs.childKey, parentKeyVal),
              ),
              expectedCount: 1,
            }),
          );
        }
      }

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
  return new ConePlan(cone, diff, usesAnchor, revisionToken);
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
  id: unknown,
): Promise<Statement> {
  const q = engine.query().select(pk).where(Expr.eq(pk, id));
  try {
    return await engine.compile(q.forShare());
  } catch {
    return await engine.compile(q);
  }
}

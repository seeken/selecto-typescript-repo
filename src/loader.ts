import {
  Expr,
  type Expression,
  type Order,
  type QueryResult,
} from "@selecto/typescript";
import { loadRelatedPairs } from "./related.js";
import {
  admitReads,
  holdsChildren,
  levelEngine,
  readOnlyDomain,
  type Session,
} from "./session.js";
import {
  checkOutputNames,
  type QueryMode,
  type RimSpec,
  type Spec,
} from "./spec.js";
import { canonicalId } from "./value.js";

export interface LoadMeta {
  readonly rootRevisions: readonly string[];
  readonly childRevisions: readonly Readonly<
    Record<string, Readonly<Record<string, string>>>
  >[];
}

export interface LoadQueryOptions {
  readonly predicates?: readonly Expression[];
  readonly orderBy?: readonly {
    readonly field: string;
    readonly direction: "asc" | "desc";
  }[];
  readonly groupBy?: readonly string[];
  readonly limit?: number;
  readonly offset?: number;
}

interface ProjectionSlot {
  readonly rootField?: string;
  readonly rimPath?: readonly string[];
  readonly linkField?: string;
}

export async function loadTree(
  session: Session,
  spec: Spec,
  mode: QueryMode,
  queryOpts: LoadQueryOptions = {},
): Promise<{ rows: Record<string, unknown>[]; meta: LoadMeta }> {
  admitReads(session, spec);
  return loadLevel(session, spec, mode, queryOpts, [], false);
}

async function loadLevel(
  session: Session,
  spec: Spec,
  mode: QueryMode,
  queryOpts: LoadQueryOptions,
  extraPreds: readonly Expression[],
  held: boolean,
): Promise<{ rows: Record<string, unknown>[]; meta: LoadMeta }> {
  // In read-only mode, run on the read-only Engine so GROUP BY, aggregates, and
  // LEFT JOIN rims run in a single SQL query with zero revision overhead.
  // In cone mode, query pure root fields on the revision-tracked Engine first
  // (so selecto-typescript attaches exact `rowRevisions`), then hydrate rims in
  // one batched IN query if any rims were selected.
  const useTwoStepRims = mode === "cone" && spec.rims.size > 0;
  const engine = levelEngine(
    session,
    mode === "cone" ? spec.domain : readOnlyDomain(spec.domain),
    held,
  );

  let sq = engine.query();
  const selectItems: (string | Expression)[] = [];
  const slots: ProjectionSlot[] = [];

  for (const field of spec.rootFields) {
    selectItems.push(field);
    slots.push({ rootField: field });
  }
  if (!useTwoStepRims) {
    collectRimSlots("", [], spec.rims, selectItems, slots);
  }
  for (const rawExpr of spec.rawSelects) {
    selectItems.push(rawExpr);
    slots.push({});
  }

  for (const field of spec.linkFields) {
    selectItems.push(field);
    slots.push({ linkField: field });
  }

  if (selectItems.length > 0) {
    sq = sq.select(...selectItems);
  }
  for (const pred of queryOpts.predicates ?? []) {
    sq = sq.where(pred);
  }
  for (const pred of extraPreds) {
    sq = sq.where(pred);
  }
  if (queryOpts.groupBy && queryOpts.groupBy.length > 0) {
    sq = sq.groupBy(...queryOpts.groupBy);
  }
  for (const ord of queryOpts.orderBy ?? []) {
    sq = sq.orderBy(ord.field, ord.direction as Order["direction"]);
  }
  if (queryOpts.limit !== undefined) {
    sq = sq.limit(queryOpts.limit);
  }
  if (queryOpts.offset !== undefined) {
    sq = sq.offset(queryOpts.offset);
  }

  const result: QueryResult = await engine.all(sq);
  if (spec.rawSelects.length > 0) {
    checkOutputNames([
      ...spec.rootFields,
      ...spec.rims.keys(),
      ...spec.children.keys(),
      ...slots.flatMap((slot, i) =>
        slot.rootField || slot.rimPath || slot.linkField
          ? []
          : [outputName(result, i)],
      ),
    ]);
  }

  const rows: Record<string, unknown>[] = [];
  const links: Record<string, unknown>[] = [];
  const childRevisions: Record<string, Record<string, string>>[] = [];

  for (let rowIdx = 0; rowIdx < result.rows.length; rowIdx++) {
    const rawRow = result.rows[rowIdx]!;
    const record: Record<string, unknown> = {};
    const link: Record<string, unknown> = {};
    const rimBuckets = new Map<string, Record<string, unknown>>();

    for (let colIdx = 0; colIdx < slots.length; colIdx++) {
      if (colIdx >= rawRow.length) continue;
      const slot = slots[colIdx]!;
      const value = rawRow[colIdx];
      if (slot.rootField !== undefined) {
        record[slot.rootField] = value;
      } else if (slot.rimPath !== undefined) {
        assignNestedRim(rimBuckets, slot.rimPath, value);
      } else if (slot.linkField !== undefined) {
        link[slot.linkField] = value;
      } else {
        record[outputName(result, colIdx)] = value;
      }
    }

    if (!useTwoStepRims) {
      for (const rimName of spec.rims.keys()) {
        record[rimName] = collapseAllNull(rimBuckets.get(rimName));
      }
    }

    rows.push(record);
    links.push(link);
    childRevisions.push({});
  }

  // Hydrate rims in one batched query for cone mode.
  if (useTwoStepRims && rows.length > 0) {
    await hydrateConeRims(session, spec, rows, held);
  }

  const rootRevisions: readonly string[] = result.rowRevisions
    ? [...result.rowRevisions]
    : [];

  if (rows.length === 0 || spec.children.size === 0) {
    return { rows, meta: { rootRevisions, childRevisions } };
  }

  const childNames = [...spec.children.keys()].sort();
  for (const relName of childNames) {
    const cs = spec.children.get(relName)!;
    const parentKeys = (
      spec.linkFields.includes(cs.parentKey) ? links : rows
    ).map((row) => row[cs.parentKey]);
    const parentIds: unknown[] = [];
    const seen = new Set<string>();
    for (const pv of parentKeys) {
      if (pv === undefined || pv === null) continue;
      const key = canonicalId(pv);
      if (!seen.has(key)) {
        seen.add(key);
        parentIds.push(pv);
      }
    }
    if (parentIds.length === 0) {
      for (const row of rows) {
        row[relName] = [];
      }
      continue;
    }

    const childRes = await loadLevel(
      session,
      cs.spec,
      mode,
      {
        orderBy: [{ field: cs.spec.primaryKey, direction: "asc" }],
      },
      [Expr.in(cs.childKey, ...parentIds)],
      holdsChildren(session, spec.domain, held, cs.rel),
    );
    const related =
      cs.rel.joined && childRes.rows.length > 0
        ? await loadRelatedPairs(
            session,
            spec.domain,
            held,
            relName,
            cs.rel,
            parentIds,
          )
        : undefined;

    const grouped = new Map<string, Record<string, unknown>[]>();
    const groupedRevs = new Map<string, Record<string, string>>();

    for (let idx = 0; idx < childRes.rows.length; idx++) {
      const cr = childRes.rows[idx]!;
      if (related && !related.has(cr[cs.childKey], cr[cs.spec.primaryKey]))
        continue;
      const fkKey = canonicalId(cr[cs.childKey]);
      let bucket = grouped.get(fkKey);
      if (!bucket) {
        bucket = [];
        grouped.set(fkKey, bucket);
      }
      bucket.push(cr);

      if (mode === "cone") {
        const rev = childRes.meta.rootRevisions[idx];
        if (rev) {
          let revMap = groupedRevs.get(fkKey);
          if (!revMap) {
            revMap = {};
            groupedRevs.set(fkKey, revMap);
          }
          revMap[canonicalId(cr[cs.spec.primaryKey])] = rev;
        }
      }
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const pKey = canonicalId(parentKeys[i]);
      row[relName] = grouped.get(pKey) ?? [];
      if (mode === "cone") {
        const revMap = groupedRevs.get(pKey);
        if (revMap) {
          childRevisions[i]![relName] = revMap;
        }
      }
    }
  }

  return { rows, meta: { rootRevisions, childRevisions } };
}

function outputName(result: QueryResult, index: number): string {
  return result.columns[index] ?? `col_${index}`;
}

async function hydrateConeRims(
  session: Session,
  spec: Spec,
  rows: Record<string, unknown>[],
  held: boolean,
): Promise<void> {
  const pk = spec.primaryKey;
  const ids: unknown[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const idVal = row[pk];
    if (idVal === undefined || idVal === null) continue;
    const key = canonicalId(idVal);
    if (!seen.has(key)) {
      seen.add(key);
      ids.push(idVal);
    }
  }
  if (ids.length === 0) return;

  const rimEngine = levelEngine(session, readOnlyDomain(spec.domain), held);
  const selectItems: (string | Expression)[] = [pk];
  const slots: ProjectionSlot[] = [{ rootField: pk }];
  collectRimSlots("", [], spec.rims, selectItems, slots);

  const rimQuery = rimEngine
    .query()
    .select(...selectItems)
    .where(Expr.in(pk, ...ids));
  const rimRes = await rimEngine.all(rimQuery);

  const byPk = new Map<string, Record<string, unknown>>();
  for (const rawRow of rimRes.rows) {
    const pkVal = rawRow[0];
    const rimBuckets = new Map<string, Record<string, unknown>>();
    for (let colIdx = 1; colIdx < slots.length; colIdx++) {
      const slot = slots[colIdx]!;
      if (slot.rimPath) {
        assignNestedRim(rimBuckets, slot.rimPath, rawRow[colIdx]);
      }
    }
    const hydrated: Record<string, unknown> = {};
    for (const rimName of spec.rims.keys()) {
      hydrated[rimName] = collapseAllNull(rimBuckets.get(rimName));
    }
    byPk.set(canonicalId(pkVal), hydrated);
  }

  for (const row of rows) {
    const hydrated = byPk.get(canonicalId(row[pk]));
    for (const rimName of spec.rims.keys()) {
      row[rimName] = hydrated ? hydrated[rimName] : null;
    }
  }
}

function collectRimSlots(
  prefix: string,
  path: readonly string[],
  rims: ReadonlyMap<string, RimSpec>,
  selectItems: (string | Expression)[],
  slots: ProjectionSlot[],
): void {
  const names = [...rims.keys()].sort();
  for (const name of names) {
    const rim = rims.get(name)!;
    const curPath = [...path, name];
    const curPrefix = prefix ? `${prefix}.${name}` : name;
    for (const field of rim.fields) {
      selectItems.push(`${curPrefix}.${field}`);
      slots.push({ rimPath: [...curPath, field] });
    }
    collectRimSlots(curPrefix, curPath, rim.nestedRims, selectItems, slots);
  }
}

function assignNestedRim(
  root: Map<string, Record<string, unknown>>,
  path: readonly string[],
  value: unknown,
): void {
  if (path.length < 2) return;
  const topKey = path[0]!;
  let cur = root.get(topKey);
  if (!cur) {
    cur = {};
    root.set(topKey, cur);
  }
  for (let i = 1; i < path.length - 1; i++) {
    const seg = path[i]!;
    const next = cur[seg];
    if (next && typeof next === "object" && !Array.isArray(next)) {
      cur = next as Record<string, unknown>;
    } else {
      const fresh: Record<string, unknown> = {};
      cur[seg] = fresh;
      cur = fresh;
    }
  }
  cur[path[path.length - 1]!] = value;
}

function collapseAllNull(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!record) return null;
  const keys = Object.keys(record);
  if (keys.length === 0) return null;
  let allNull = true;
  for (const key of keys) {
    const val = record[key];
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const collapsed = collapseAllNull(val as Record<string, unknown>);
      record[key] = collapsed;
      if (collapsed !== null) allNull = false;
    } else if (val !== null && val !== undefined) {
      allNull = false;
    }
  }
  return allNull ? null : record;
}

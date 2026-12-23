# @selecto/typescript-repo

Governed repository and editable **cone** layer for [`@selecto/typescript`](https://github.com/seeken/selecto-typescript).

## Two Explicit Query Modes, One Nested Shape

- **Read-only (`rows()`, `row()`, `findRow(id)`):** Returns plain nested objects (apex fields + nested read-only rims collapsed to `null` on NULL foreign keys + batched `IN` child arrays) with zero cone mutation overhead. Supports `selectExpr`, `groupBy`, `distinct`, and arbitrary filters; see [Read-only rows](#read-only-rows).
- **Editable cones (`cones()`, `cone()`, `findCone(id)`, `createCone(attrs, reloadFields?)`):** Returns `Cone` handles carrying an immutable baseline snapshot, opaque `rowRevision` tokens for optimistic concurrency, and an explicit selection write boundary. Rims stay read-only, omitted children fail closed (`repo_child_omitted`) unless `allowDelete: true` or explicit `{ create, update, delete }` deltas are supplied, and child-only updates verify/lock the parent without issuing a parent `UPDATE` (so parent `BEFORE UPDATE` triggers never fire).

## Read-only rows

- The primary key is added to a selection of fields. It is not added when the query has a `selectExpr`, a `groupBy` or `distinct`.
- `groupBy(...)` groups by the given fields only. Without a selection, the rows hold those fields.
- `distinct()` returns each combination of the selected fields once, and `limit` counts those rows. It works on root fields, to-one association fields and `Expr.field(...)`, and it can be ordered only by selected fields. It refuses computed and aggregate expressions, and `groupBy`.
- Every output needs its own name. Two outputs of one name are refused with an error that names it; rename one with `.as(...)`.
- Child collections are attached through the relationship's parent key, which is read but not returned when it is not selected. A grouped query has to group by that key, a `distinct` query has to select it, and an aggregate over all rows cannot have child collections.
- `row()` and `cone()` fail when more than one row matches. `limit(1)` takes the first row instead.

These refusals are a `RepoError` with the code `repo_invalid_argument`. Editable cones refuse `selectExpr`, `groupBy` and `distinct`.

## How child changes are written

`update()` writes child rows after their parent, in one transaction. Every child row is checked by the child domain's own write contract: enabled operations, field rules, data rules, tenant and required filters, host-bound fields, references and row revisions.

On PostgreSQL 17 and later, two or more changes to one collection are sent as one `MERGE` when the result is the same as writing the rows one by one. A collection is written one row at a time when:

- its domain has data rules, a required row revision, checked references for an assigned field, or writable relationships of its own;
- a value or a filter is more than a plain integer, decimal, boolean, string or date compared for equality, timestamps included, or a changed field is also one of the filters;
- its table is empty, is not an ordinary table, or has triggers, rules, row security, inheritance or a reference to itself;
- a delete could cascade, or the order of the rows could decide a unique conflict.

Several new rows beside updates or deletes get a `MERGE` of their own, so that generated keys follow the order given. When the database refuses a `MERGE`, it is rolled back to a savepoint and the rows are written one at a time, so the error is the one a single-row statement reports.

`preview()` returns the writes `execute()` sends, in order. It leaves out the single-row statements of such a retry, and the `RETURNING` columns with which the runtime checks a written row against its required filters.

An object or list given for a scalar field, or as an element of an array of scalars, is refused with `invalid_value` (422) before the first write, for the root and for every child; `prepareUpdate()` refuses it too. JSON fields take objects and lists, and a `Mutation` is a value of any field.

## Web Fetch HTTP Helpers (`@selecto/typescript-repo/http`)

Zero-dependency `Request` / `Response` helpers (`fetchIfMatch`, `formatETag`, `coneResponse`, `rowsResponse`, `previewResponse`, `errorResponse`) that work in Node.js, Hono, Next.js App Router, Cloudflare Workers, Deno, and Bun.

## Development & Verification

```bash
mise run verify
mise run pg:ram:start && mise run test:pg && mise run pg:ram:stop && mise run pg:ram:status
```

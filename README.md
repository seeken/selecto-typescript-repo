# @selecto/typescript-repo

Governed repository and editable **cone** layer for [`@selecto/typescript`](https://github.com/seeken/selecto-typescript).

## Two Explicit Query Modes, One Nested Shape

- **Read-only (`rows()`, `row()`, `findRow(id)`):** Returns plain nested objects (apex fields + nested read-only rims collapsed to `null` on NULL foreign keys + batched `IN` child arrays) with zero cone mutation overhead. Supports `selectExpr`, `groupBy`, `distinct`, and arbitrary filters.
- **Editable cones (`cones()`, `cone()`, `findCone(id)`, `createCone(attrs, reloadFields?)`):** Returns `Cone` handles carrying an immutable baseline snapshot, opaque `rowRevision` tokens for optimistic concurrency, and an explicit selection write boundary. Rims stay read-only, omitted children fail closed (`repo_child_omitted`) unless `allowDelete: true` or explicit `{ create, update, delete }` deltas are supplied, and child-only updates verify/lock the parent without issuing a parent `UPDATE` (so parent `BEFORE UPDATE` triggers never fire).

## Web Fetch HTTP Helpers (`@selecto/typescript-repo/http`)

Zero-dependency `Request` / `Response` helpers (`fetchIfMatch`, `formatETag`, `coneResponse`, `rowsResponse`, `previewResponse`, `errorResponse`) that work in Node.js, Hono, Next.js App Router, Cloudflare Workers, Deno, and Bun.

## Development & Verification

```bash
mise run verify
mise run pg:ram:start && mise run test:pg && mise run pg:ram:stop && mise run pg:ram:status
```

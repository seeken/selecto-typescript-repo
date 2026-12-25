# @selecto/typescript-repo

Governed repository and editable **cone** layer for [`@selecto/typescript`](https://github.com/seeken/selecto-typescript).

## Two Explicit Query Modes, One Nested Shape

- **Read-only (`rows()`, `row()`, `findRow(id)`):** Returns plain nested objects (apex fields + nested read-only rims collapsed to `null` on NULL foreign keys + batched `IN` child arrays) with zero cone mutation overhead. Supports `selectExpr`, `groupBy`, `distinct`, and arbitrary filters; see [Read-only rows](#read-only-rows).
- **Editable cones (`cones()`, `cone()`, `findCone(id)`, `createCone(attrs, reloadFields?)`):** Returns `Cone` handles carrying an immutable baseline snapshot, opaque `rowRevision` tokens for optimistic concurrency, and an explicit selection write boundary. Rims stay read-only, omitted children fail closed (`repo_child_omitted`) unless `allowDelete: true` or explicit `{ create, update, delete }` deltas are supplied, and child-only updates verify/lock the parent without issuing a parent `UPDATE` (so parent `BEFORE UPDATE` triggers never fire).

## Tenants

A session has a tenant (`{ tenant: 7 }`), or says that it has none (`{ unscoped: true }`). With a tenant, every domain that a query or write uses must declare the column that holds it, `source.tenant_field`. Any other domain is refused with `missing_tenant_scope` (HTTP 403) before the first statement. This holds for every read of a repository, for `createCone`, `Session.engine` and `Session.readEngine`, and for the domain of each selected child collection. There is one exception, below. A to-one relation is part of its root's domain: its rows are limited if its schema declares a tenant field.

Child inserts, updates and deletes require explicit `ownership: "owned"` or `ownership: "composition"`, even in an unscoped session. Other relationships are read-only.

A child collection without a tenant column may be read and written with its parent if the parent's rows are limited to the tenant and own the children. Reads allow this at any depth:

```json
"relationships": {"notes": {"ownership": "owned", "parent_key": "id", "child_key": "order_id", "cardinality": "many", "writable": true, "domain": {}}}
```

- `ownership` is `owned` or `composition`, `child_key` is declared, and the association, if there is one, uses the same keys without a join table.
- `parent_key` is the parent's primary key, or a field that is an upsert conflict target by itself. Two tenants' parents could share any other key, and so their children.

  For a globally unique order number, declare `"conflict_targets": [["number"]]`
  under `writes.operations.upsert`. A number reused across tenants cannot
  identify a parent for a child write. Use the primary key for that write.
- The parent declares its tenant column, or is held in the same way by its own parent and is not marked `writes.scope.shared`.

If another part of the child's domain, such as a schema, declares a tenant column for the child's own table, declare it for the source too. A write with a tenant is otherwise refused with `missing_tenant_scope`, which names that part.

A child that declares a tenant column is limited by that column as well. The rows are reached only through the parents that the query returned; the child's domain is still refused on its own.

For any other domain without a tenant column:

- If its rows belong to tenants, declare the column.
- If all tenants share the table, read it with an unscoped session. An unscoped session limits no domain, so keep it apart from the session that reads tenants' rows:

```ts
const mine = createSession(adapter, { tenant: 7 });
const lookups = createSession(adapter, { unscoped: true });

const rows = await orders.query(mine).select("number", "items.sku").rows();
const names = await currencies.query(lookups).select("code", "name").rows();
```

- To write a shared table with a tenant, declare `"writes": {"scope": {"shared": true}}` in its domain. `createCone` then returns the stored root fields from the write itself, without child collections, to-one relations or a row revision, because the session may not read the table. If the domain declares `row_revision`, an update of that cone needs `ifMatch`.

### User and actor

A session may carry the trusted user or actor. Fields that a domain declares in `writes.host_bound_fields` take their value from it, in the root and in child rows, and a caller cannot set them:

```ts
const session = createSession(adapter, { tenant: 7, context: { actor_id: 42 } });
```

With `"created_by": {"mode": "created_by", "source": ["context", "actor_id"]}`, a new row stores 42. The context takes `user_id` and `actor_id`, each a non-empty string or an integer. Anything else is refused with `repo_invalid_argument` when the session is created.

### Database context

With a `tenantBinding` on the PostgreSQL adapter, the session's tenant must be the one in the database context. Reads, `createCone`, `update` and `Session.transaction` name it to the adapter, which refuses another tenant with `db_context_tenant_mismatch` before the first statement. An unscoped session has no tenant to compare, so the binding refuses it.

```ts
await adapter.withDBContext(
  { role: "app_user", settings: { "app.tenant_id": "7" } },
  () => cone.update({ status: "paid" }),
);
```

### Transactions

`session.transaction(work, options)` runs `work` with a session whose queries and writes share one transaction. It takes these options and refuses any other with `repo_invalid_argument`:

| Option | Meaning |
| --- | --- |
| `readOnly` | The database refuses every write in the transaction. |
| `timeoutMs` | A deadline from 1 to 60000 ms: for each statement on PostgreSQL, for the whole callback on SQLite. |
| `signal`, `dbContext` | Passed to the adapter. |

PostgreSQL takes `readOnly` and `timeoutMs` together or alone. An `SQLiteAdapter` takes only both together, and only if it was made with `{ snapshotDeadlines: true }`. An adapter that cannot enforce them refuses them with `unsupported_feature` before the transaction begins. A read or write stopped by the deadline fails with `query_timeout` (504); once that error leaves the callback, nothing of the transaction is stored. A call inside a transaction joins it and takes no options.

### Migrating

Sessions with a tenant used to read and write a domain without a tenant column unlimited. For each domain that `missing_tenant_scope` names, choose one of the three ways above. A relationship without `ownership` counts as not owned here.

## Read-only rows

- The primary key is added to a selection of fields. It is not added when the query has a `selectExpr`, a `groupBy` or `distinct`.
- `groupBy(...)` groups by the given fields only. Without a selection, the rows hold those fields.
- `distinct()` returns each combination of the selected fields once, and `limit` counts those rows. It works on root fields, to-one association fields and `Expr.field(...)`, and it can be ordered only by selected fields. It refuses computed and aggregate expressions, and `groupBy`.
- Every output needs its own name. Two outputs of one name are refused with an error that names it; rename one with `.as(...)`.
- Child collections are attached through the relationship's parent key, which is read but not returned when it is not selected. A grouped query has to group by that key, a `distinct` query has to select it, and an aggregate over all rows cannot have child collections.
- Child collections hold the rows that the parent's association joins, including its `where`, `conditions`, scope keys and join table. Editable cones hold the same rows.
- If both domains declare a `tenant_field`, a collection holds only children that have their parent's tenant. In an unscoped session the two columns are read to compare them, and are not returned unless they are selected. There, a grouped query with such a collection has to group by the parent's `tenant_field`, a `distinct` query has to select it, and an aggregate over all rows cannot have the collection.
- `row()` and `cone()` fail when more than one row matches. `limit(1)` takes the first row instead.

These refusals are a `RepoError` with the code `repo_invalid_argument`. Editable cones refuse `selectExpr`, `groupBy` and `distinct`.

## Withheld fields

A field that the domain marks `hidden`, `internal` or `redacted`, in its schema or in the domain's own `columns`, or names in `redact_fields`, is withheld:

- Rows and cones without a selection leave it out.
- `rows()` still returns such a field of the root or of a to-one relation if host code selects it by name, and `where` and `selectExpr` can read it. Do not pass on names that a caller chose.
- A cone, and a field of a child collection, cannot select it (`repo_query_not_updatable`). `orderBy` refuses it (`repo_invalid_argument`).
- A cone still writes it if the domain lets it. A value for a withheld root field is compared with the stored one, which the cone does not show.
- The primary key of the domain, and the primary and parent key of a selected child collection, must be public (`repo_invalid_argument`).

For a child collection the parent's domain decides, not the child's.

## How child changes are written

`update()` writes child rows after their parent, in one transaction. Every child row is checked by the child domain's own write contract: enabled operations, field rules, data rules, tenant and required filters, host-bound fields, references and row revisions.

A child also has to stay within the association that relates it to its parent:

- An update or delete of a row that the association no longer joins is refused with `cardinality_mismatch` (409), also when another session takes the row out of it during the `update()` (`stale_revision` where the child domain requires a row revision).
- A new or changed row that is stored outside its conditions is refused with `query_rule_violation` (422), and the transaction is rolled back.
- A new child gives the fixed values of the association's `where` itself. One without them is refused with `repo_missing_required_field` (422) before the first statement.
- A new child may give its own tenant. A session with a tenant refuses another one than its own with `repo_scope_change_forbidden` (403). An unscoped session stores what it is given, if the rule below allows it.
- If both domains declare a `tenant_field`, an unscoped session writes only children that have their parent's tenant. A new child then has to give it: one without it is refused with `repo_missing_required_field`, and one with another tenant, or whose parent has none, with `query_rule_violation`.
- Compared fields, scope keys, a join table and a field that the child's domain does not declare are checked by a query on the parent, which the session must be allowed to read. The statement that changes or deletes the child contains this query. There are two limits. If the same `update()` also writes the join table, as a collection of its own, the children are compared only before the first child is written. And on PostgreSQL, a role that may delete children but not update them cannot lock the child first: if its delete has to wait for another session's change of that row, it does not see what that session changed in other tables.

Where the child domain declares `row_revision`, an update or delete of a child checks that the row is still the one that the cone was loaded with. If it is not, `update()` is refused with `stale_revision` (412) and nothing is written. PostgreSQL locks the rows for the check. Changes to other children of the same parent are no conflict. In a transaction of the host, a refused `update()` takes back only what it wrote itself.

On PostgreSQL 17 and later, two or more changes to one collection are sent as one `MERGE` when the result is the same as writing the rows one by one. A collection is written one row at a time when:

- its association compares fields, or has scope keys or a join table;
- its domain has data rules, a required row revision, a checked reference for an assigned key, or writable relationships of its own;
- a changed field chooses between several parents, and one of them may be a row of the same table or a new text ends with a space;
- a value or a filter is more than a plain integer, decimal, boolean, string or date compared for equality, timestamps included, or a changed field is also one of the filters;
- its table is empty, is not an ordinary table, or has triggers, rules, row security, inheritance or a reference to itself;
- a delete could cascade, or the order of the rows could decide a unique conflict.

Several new rows beside updates or deletes get a `MERGE` of their own, so that generated keys follow the order given. When the database refuses a `MERGE`, it is rolled back to a savepoint and the rows are written one at a time, so the error is the one a single-row statement reports.

`preview()` returns the writes `execute()` sends, in order. It leaves out the single-row statements of such a retry, and the `RETURNING` columns with which the runtime checks a written row against its required filters.

An object or list given for a scalar field, or as an element of an array of scalars, is refused with `invalid_value` (422) before the first write, for the root and for every child; `prepareUpdate()` refuses it too. JSON fields take objects and lists, and a `Mutation` is a value of any field.

## Web Fetch HTTP Helpers (`@selecto/typescript-repo/http`)

Zero-dependency `Request` / `Response` helpers (`fetchIfMatch`, `formatETag`, `coneResponse`, `rowsResponse`, `previewResponse`, `errorResponse`) that work in Node.js, Hono, Next.js App Router, Cloudflare Workers, Deno, and Bun.

`errorResponse` answers `transaction_outcome_unknown` with 500 and `"details": {"transaction_state": "unknown"}`: the connection was lost at the COMMIT, and the write may have been saved. Read before you send it again.

## Development & Verification

```bash
mise run verify
mise run pg:ram:start && mise run test:pg && mise run pg:ram:stop && mise run pg:ram:status
```

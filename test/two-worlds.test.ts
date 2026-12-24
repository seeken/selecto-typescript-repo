import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import {
  Domain,
  Expr,
  type Adapter,
  type Expression,
} from "@selecto/typescript";
import { PostgreSQLAdapter } from "@selecto/typescript/postgresql";
import { SQLiteAdapter } from "@selecto/typescript/sqlite-sync";
import {
  createSession,
  defineRepo,
  type RepoQuery,
  type Session,
} from "../src/index.js";

// Random reads and writes of tenant 7, in databases that differ only in the rows of
// tenant 8 and in a hidden column. The whole answer is the same in each, an error
// included, and no write touches a row of tenant 8. SELECTO_TWO_WORLDS_CASES and
// SELECTO_TWO_WORLDS_SEED change the size of the run and its requests.

const size = (name: string, usual: number): number => {
  const given = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isNaN(given) ? usual : given;
};
const CASES = size("SELECTO_TWO_WORLDS_CASES", 200);
const SEED = size("SELECTO_TWO_WORLDS_SEED", 1);
const PG_URL = (process.env.SELECTO_TS_REPO_POSTGRES_URL ?? "").trim();
type Doc = Record<string, any>;
type Row = Record<string, unknown>;

/** Orders and marks name their tenant. Lines and notes are rows of an order. All tenants share the products. */
const TABLES: Record<string, string> = {
  orders:
    "id INTEGER PRIMARY KEY, tenant_id INTEGER, product_id INTEGER, parent_id INTEGER, status TEXT, total INTEGER, secret TEXT",
  lines:
    "id INTEGER PRIMARY KEY, order_id INTEGER, product_id INTEGER, sku TEXT, qty INTEGER",
  notes: "id INTEGER PRIMARY KEY, line_id INTEGER, body TEXT",
  marks:
    "id INTEGER PRIMARY KEY, tenant_id INTEGER, note_id INTEGER, label TEXT",
  products: "id INTEGER PRIMARY KEY, name TEXT",
};
const columnsOf = (table: string): string[] =>
  TABLES[table]!.split(", ").map((column) => column.split(" ")[0]!);
const OWN: Record<string, string> = {
  products: "(1, 'widget'), (2, 'bolt')",
  orders:
    "(1, 7, 1, NULL, 'open', 10, 's'), (2, 7, 1, 1, 'closed', 20, 't'), (3, 7, 2, 1, NULL, 5, NULL)",
  lines: "(1, 1, 1, 'A', 3), (2, 1, 2, 'B', 1), (3, 2, 1, 'A', 2)",
  notes: "(1, 1, 'mine'), (2, 1, 'other'), (3, 3, 'mine')",
  marks: "(1, 7, 1, 'red'), (2, 7, 3, 'blue')",
};
const OTHERS: readonly Record<string, string>[] = [
  {},
  {
    orders:
      "(-4, 8, 1, -5, 'theirs', 9999, 'x'), (-5, 8, 2, NULL, 'open', 5, 'x')",
    lines: "(-1, -4, 1, 'A', 9999), (11, -5, 1, 'their sku', 1)",
    notes: "(-1, -1, 'theirs'), (11, 11, 'mine')",
    // The second mark is wrong data: it names tenant 8 below a row of tenant 7.
    marks: "(-1, 8, -1, 'red'), (11, 8, 1, 'their mark')",
  },
  {
    orders: "(40, 8, 1, 1, 'closed', 1, 'x')",
    lines: "(11, 40, 2, 'B', 0)",
    notes: "(11, 11, 'other')",
    marks: "(11, 8, 11, 'blue')",
  },
];
/** Marks each world's rows of the hidden column with other values. */
const SECRETS = ["'s'", "'z'", "NULL"];

function script(world: number): string {
  const others = OTHERS[world]!;
  return Object.entries(TABLES)
    .map(([table, columns]) => {
      const rows = [OWN[table], others[table]].filter(Boolean).join(", ");
      return `CREATE TABLE ${table} (${columns}); INSERT INTO ${table} VALUES ${rows};`;
    })
    .concat(`UPDATE orders SET secret = ${SECRETS[world]} WHERE tenant_id = 7;`)
    .join("\n");
}

function relation(table: string): Doc {
  const names = columnsOf(table);
  return {
    source_table: table,
    primary_key: "id",
    fields: names,
    columns: Object.fromEntries(
      names.map((name) => [
        name,
        {
          type: ["status", "secret", "sku", "body", "label", "name"].includes(
            name,
          )
            ? "string"
            : "integer",
          ...(name === "secret" ? { hidden: true } : {}),
        },
      ]),
    ),
    associations: {},
    ...(names.includes("tenant_id") ? { tenant_field: "tenant_id" } : {}),
  };
}

/** A domain of one table with its children, and with the shared products beside it. */
function contract(
  table: string,
  children: Record<string, { key: string; domain: Doc }> = {},
): Doc {
  const source = relation(table),
    names = columnsOf(table),
    document: Doc = {
      schema_version: 1,
      name: table,
      source,
      schemas: {},
      joins: {},
      writes: {
        operations: {
          insert: { enabled: true },
          update: { enabled: true, require_filter: true },
          delete: { enabled: true, require_filter: true },
        },
        fields: Object.fromEntries(
          names
            .filter((name) => name !== "secret")
            .map((name) => [
              name,
              {
                insertable: true,
                ...(name === "id" ? {} : { updatable: true }),
              },
            ]),
        ),
        ...(source.tenant_field
          ? { scope: { tenant: { required: true, field: "tenant_id" } } }
          : {}),
        relationships: {},
      },
    };
  const join = (name: string, schema: Doc, edge: Doc): void => {
    source.associations[name] = { queryable: name, related_key: "id", ...edge };
    document.schemas[name] = structuredClone(schema);
    document.joins[name] = { type: "left" };
  };
  if (names.includes("product_id"))
    join("product", relation("products"), {
      owner_key: "product_id",
      cardinality: "one",
    });
  if (names.includes("parent_id"))
    join("parent", relation("orders"), {
      owner_key: "parent_id",
      cardinality: "one",
    });
  for (const [name, { key, domain }] of Object.entries(children)) {
    const { associations: _, ...schema } = domain.source;
    join(
      name,
      { ...schema, associations: {} },
      {
        owner_key: "id",
        related_key: key,
        cardinality: "many",
        ownership: "owned",
      },
    );
    document.writes.relationships[name] = {
      writable: true,
      ownership: "owned",
      cardinality: "many",
      allowed_ops: ["insert", "update", "delete"],
      parent_key: "id",
      child_key: key,
      domain,
    };
  }
  return document;
}
const ORDERS = defineRepo(
  Domain.parse(
    contract("orders", {
      lines: {
        key: "order_id",
        domain: contract("lines", {
          notes: {
            key: "line_id",
            domain: contract("notes", {
              marks: { key: "note_id", domain: contract("marks") },
            }),
          },
        }),
      },
    }),
  ),
);

class Random {
  #state: number;
  constructor(seed: number) {
    this.#state = seed * 7919 + 17;
  }
  below(limit: number): number {
    // mulberry32
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let value = Math.imul(this.#state ^ (this.#state >>> 15), this.#state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) % limit;
  }
  one<Item>(...items: readonly Item[]): Item {
    return items[this.below(items.length)]!;
  }
  often(times: number, of: number): boolean {
    return this.below(of) < times;
  }
}

const ROOT = ["id", "status", "total", "product_id", "parent_id"];
const TO_ONE = ["product.name", "parent.status", "parent.total", "parent.id"];
const LINES = ["lines.id", "lines.sku", "lines.qty", "lines.product.name"];
const DEEP = [
  "lines.notes.id",
  "lines.notes.body",
  "lines.notes.marks.label",
  "lines.notes.marks.id",
];
const texts = /(status|name|sku|body|label|secret)$/;
const IDS = [1, 2, 3, 11, 40, -1, -4, -5, 77];

function comparison(random: Random, field: string): Expression {
  if (random.often(1, 8)) return Expr.isNull(field);
  if (texts.test(field))
    return Expr.eq(
      field,
      random.one("open", "closed", "theirs", "A", "their sku", "x", "s"),
    );
  const value = random.one(...IDS, 5, 10, 9999);
  return random.one(
    Expr.eq(field, value),
    Expr.gt(field, value),
    Expr.lt(field, value),
    Expr.in(field, value, 1),
  );
}
function condition(
  random: Random,
  fields: readonly string[],
  depth = 0,
): Expression {
  if (depth < 2 && random.often(1, 2)) {
    const parts = [
      condition(random, fields, depth + 1),
      condition(random, fields, depth + 1),
    ];
    // An OR on top must not loosen the limits beside it.
    return random.one(
      Expr.any(...parts),
      Expr.any(...parts),
      Expr.all(...parts),
      Expr.not(parts[0]!),
    );
  }
  return comparison(random, random.one(...fields));
}

type Work = (session: Session) => Promise<unknown>;
/** One random read, as the function that does it and as text. */
function randomRead(random: Random): readonly [Work, string] {
  const steps: string[] = [];
  const apply: ((query: RepoQuery) => RepoQuery)[] = [];
  const hidden = random.often(1, 25) ? ["secret"] : [];
  const fields = [ROOT, TO_ONE, LINES, DEEP]
    .flatMap((list) =>
      random.often(1, 2) ? [random.one(...list), random.one(...list)] : [],
    )
    .concat(hidden);
  const chosen = [...new Set(fields.length ? fields : ["id"])];
  const ends = [
    "rows",
    "rows",
    "cones",
    "cones",
    "row",
    "cone",
    "findRow",
    "findCone",
    "grouped",
  ] as const;
  const end = random.one(...ends),
    id = random.one(...IDS);
  // Host code may name a hidden field of the root in rows, as the README says.
  if (!end.toLowerCase().includes("cone")) {
    const at = chosen.indexOf("secret");
    if (at >= 0) chosen.splice(at, 1, "id");
  }
  if (end !== "grouped") {
    steps.push(`select ${chosen.join(" ")}`);
    apply.push((next) => next.select(...chosen));
  }
  if (random.often(1, 2)) {
    const where = condition(random, [
      ...ROOT,
      ...TO_ONE,
      ...LINES.slice(0, 3),
      ...hidden,
    ]);
    steps.push(`where ${JSON.stringify(where)}`);
    apply.push((next) => next.where(where));
  }
  if (random.often(1, 4)) {
    const inner = random.often(2, 3)
      ? condition(random, ["id", "sku", "qty", "product_id"])
      : undefined;
    steps.push(`exists lines ${JSON.stringify(inner)}`);
    apply.push((next) => next.whereExists("lines", inner));
  }
  if (end === "grouped") {
    const by = random.one("status", "product.name", "parent.status"),
      measure = random.one(
        Expr.count().as("n"),
        Expr.sum("total").as("n"),
        Expr.max("parent.total").as("n"),
        Expr.min("lines.id").as("n"),
      );
    steps.push(`group ${by} ${JSON.stringify(measure)}`);
    apply.push((next) =>
      next.select(by).selectExpr(measure).groupBy(by).orderBy(by),
    );
  } else {
    const order = random.one("id", "total", "status", "parent.total");
    steps.push(`order ${order}`);
    if (order !== "id") apply.push((next) => next.orderBy(order, "desc"));
    apply.push((next) => next.orderBy("id"));
    if (random.often(1, 4)) {
      const [limit, offset] = [1 + random.below(2), random.below(2)];
      steps.push(`limit ${limit} offset ${offset}`);
      apply.push((next) => next.limit(limit).offset(offset));
    }
  }
  steps.push(end, String(id));
  return [
    async (session) => {
      const built = apply.reduce(
        (next, step) => step(next),
        ORDERS.query(session),
      );
      switch (end) {
        case "rows":
        case "grouped":
          return built.rows();
        case "row":
          return built.row();
        case "findRow":
          return built.findRow(id);
        case "cones":
          return (await built.cones()).map((cone) => [cone.id, cone.data()]);
        case "cone":
          return (await built.cone()).data();
        case "findCone":
          return (await built.findCone(id)).data();
      }
    },
    steps.join(", "),
  ];
}

/** Values for a row: it may name rows of tenant 8 as its own. */
function values(random: Random, table: string): Row {
  const row: Row = {};
  if (random.often(2, 3))
    switch (table) {
      case "orders":
        row.status = random.one("open", "done", "theirs");
        break;
      case "lines":
        row.sku = random.one("A", "new");
        break;
      case "notes":
        row.body = random.one("mine", "new");
        break;
      default:
        row.label = random.one("red", "new");
    }
  if (table === "orders" && random.often(1, 4))
    row.parent_id = random.one(1, 2, null, -4, 40, 77);
  if (table === "lines" && random.often(1, 4)) row.qty = random.below(5);
  if (table === "orders" && random.often(1, 12))
    row.tenant_id = random.one(7, 8);
  return row;
}
const CHILD: Record<string, string> = {
  orders: "lines",
  lines: "notes",
  notes: "marks",
};
let fresh = 100;
/** Creates, changes and deletes of the children of `table`, by their ids. */
function changes(random: Random, table: string, depth: number): Row {
  const name = CHILD[table];
  if (name === undefined || depth > 2 || random.often(1, 4)) return {};
  const change: Row = {};
  if (random.often(1, 2))
    change.create = [
      { id: (fresh += 1), ...values(random, name), ...creates(random, name) },
    ];
  if (random.often(1, 2))
    change.update = [
      {
        id: random.one(1, 2, 3, 11, -1, 77),
        ...values(random, name),
        ...changes(random, name, depth + 1),
      },
    ];
  if (random.often(1, 4)) change.delete = [{ id: random.one(...IDS) }];
  return Object.keys(change).length ? { [name]: change } : {};
}
function creates(random: Random, table: string): Row {
  const name = CHILD[table];
  return name !== undefined && random.often(1, 4)
    ? { [name]: [{ id: (fresh += 1), ...values(random, name) }] }
    : {};
}
const BOUNDARY = [...ROOT, "lines.id", "lines.sku", "lines.qty", ...DEEP];
function randomWrite(random: Random): readonly [Work, string] {
  if (random.often(1, 4)) {
    const row = {
      id: (fresh += 1),
      ...values(random, "orders"),
      ...creates(random, "orders"),
    };
    return [
      async (session) =>
        (await ORDERS.createCone(session, row, BOUNDARY)).data(),
      `create ${JSON.stringify(row)}`,
    ];
  }
  const id = random.often(4, 5) ? random.one(1, 2, 3) : random.one(...IDS),
    change = { ...values(random, "orders"), ...changes(random, "orders", 0) };
  return [
    async (session) =>
      (
        await (
          await ORDERS.query(session)
            .select(...BOUNDARY)
            .findCone(id)
        ).update(change)
      ).data(),
    `update ${id} ${JSON.stringify(change)}`,
  ];
}

const plain = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? Number(item) : item,
  );
/** The whole answer: the data, or everything that an error tells. */
async function answer(work: Work, session: Session): Promise<string> {
  try {
    return plain(await work(session));
  } catch (error) {
    const { code, message, details, cause } = error as Error & {
      code?: unknown;
      details?: unknown;
    };
    const { code: inner, message: text } = (cause ?? {}) as Doc;
    return `refused ${plain({ code, message, details, inner, text })}`;
  }
}

interface World {
  readonly adapter: Adapter;
  rows(sql: string): Promise<unknown[]>;
  /** Runs work whose changes are taken back. */
  undone<Result>(work: () => Promise<Result>): Promise<Result>;
}
/** The rows of each tenant, with the children that its orders hold. */
async function stored(world: World, tenant: number): Promise<string> {
  const orders = `SELECT id FROM orders WHERE tenant_id = ${tenant}`,
    lines = `SELECT id FROM lines WHERE order_id IN (${orders})`,
    notes = `SELECT id FROM notes WHERE line_id IN (${lines})`,
    listed = columnsOf("orders").filter((name) => name !== "secret");
  return plain([
    await world.rows(
      `SELECT ${listed.join(", ")} FROM orders WHERE tenant_id = ${tenant} ORDER BY id`,
    ),
    await world.rows(
      `SELECT * FROM lines WHERE order_id IN (${orders}) ORDER BY id`,
    ),
    await world.rows(
      `SELECT * FROM notes WHERE line_id IN (${lines}) ORDER BY id`,
    ),
    await world.rows(
      `SELECT * FROM marks WHERE tenant_id = ${tenant}${tenant === 7 ? ` AND note_id IN (${notes})` : ""} ORDER BY id`,
    ),
  ]);
}

async function twoWorlds(worlds: readonly World[], cases: number) {
  const session = (world: World) => createSession(world.adapter, { tenant: 7 });
  const told: string[] = [];
  const counts = { reads: 0, answered: 0, writes: 0, done: 0 };
  const random = new Random(SEED);
  const theirs = await Promise.all(worlds.map((world) => stored(world, 8)));
  for (let index = 0; index < cases; index++) {
    const [read, text] = randomRead(random);
    const answers: string[] = [];
    for (const world of worlds)
      answers.push(await answer(read, session(world)));
    counts.reads++;
    if (!answers[0]!.startsWith("refused")) counts.answered++;
    if (new Set(answers).size > 1) told.push([text, ...answers].join("\n  "));

    const [write, change] = randomWrite(random);
    const after: string[] = [];
    for (const [number, world] of worlds.entries())
      after.push(
        await world.undone(async () => {
          const said = await answer(write, session(world));
          if ((await stored(world, 8)) !== theirs[number])
            told.push(
              `${change}\n  world ${number}: changed tenant 8: ${said}`,
            );
          return `${said}\n    ${await stored(world, 7)}`;
        }),
      );
    counts.writes++;
    if (!after[0]!.startsWith("refused")) counts.done++;
    if (new Set(after).size > 1) told.push([change, ...after].join("\n  "));
  }
  // A host that reads without a tenant gets the rows of both.
  const ids = async (options: { tenant?: number; unscoped?: true }) =>
    (
      await ORDERS.query(createSession(worlds[1]!.adapter, options))
        .select("id", "lines.id")
        .orderBy("id")
        .rows()
    ).map(plain);
  assert.deepEqual(
    (await ids({ unscoped: true })).sort(),
    [...(await ids({ tenant: 7 })), ...(await ids({ tenant: 8 }))].sort(),
  );
  return { told, counts };
}

function check(
  { told, counts }: Awaited<ReturnType<typeof twoWorlds>>,
  report: (text: string) => void,
): void {
  report(
    `${counts.answered} of ${counts.reads} reads were answered, ${counts.done} of ${counts.writes} writes were done`,
  );
  assert.equal(
    told.length,
    0,
    `${told.length} requests tell the databases apart:\n${told.slice(0, 3).join("\n")}`,
  );
  assert.ok(counts.answered * 2 >= counts.reads, "too few reads were answered");
  assert.ok(counts.done * 3 >= counts.writes, "too few writes were done");
}

void test("a session of one tenant cannot tell the databases apart (SQLite)", async (t) => {
  const databases = OTHERS.map((_, world) => {
    const database = new DatabaseSync(":memory:");
    database.exec(script(world));
    return database;
  });
  const keep = (database: DatabaseSync) =>
    Object.keys(TABLES).map((table) => [
      table,
      database.prepare(`SELECT * FROM ${table}`).all(),
    ]) as [string, Row[]][];
  const worlds = databases.map((database): World => {
    const first = keep(database);
    return {
      adapter: new SQLiteAdapter(database),
      rows: async (sql) => database.prepare(sql).all(),
      undone: async (work) => {
        const result = await work();
        for (const [table, rows] of first) {
          database.exec(`DELETE FROM ${table}`);
          for (const row of rows)
            database
              .prepare(
                `INSERT INTO ${table} VALUES (${Object.keys(row)
                  .map(() => "?")
                  .join(", ")})`,
              )
              .run(...(Object.values(row) as (string | number | null)[]));
        }
        return result;
      },
    };
  });
  check(await twoWorlds(worlds, CASES), (text) => t.diagnostic(text));
});

void test(
  "a session of one tenant cannot tell the databases apart (PostgreSQL)",
  { skip: !PG_URL },
  async (t) => {
    const name = `worlds_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      schemas = OTHERS.map((_, world) => `${name}_${world}`);
    const pools = schemas.map(
      (schema) =>
        new Pool({
          connectionString: `${PG_URL}${PG_URL.includes("?") ? "&" : "?"}options=-csearch_path=${schema}%20-cjit=off`,
          max: 2,
        }),
    );
    try {
      const worlds: World[] = [];
      for (const [world, pool] of pools.entries()) {
        const tables = Object.keys(TABLES),
          kept = (table: string) => `kept_${table}`;
        await pool.query(`CREATE SCHEMA ${schemas[world]}`);
        await pool.query(script(world));
        for (const table of tables)
          await pool.query(`CREATE TABLE ${kept(table)} AS TABLE ${table}`);
        worlds.push({
          adapter: new PostgreSQLAdapter(pool),
          rows: async (sql) => (await pool.query(sql)).rows as unknown[],
          undone: async (work) => {
            const result = await work();
            await pool.query(
              `TRUNCATE ${tables.join(", ")}; ${tables
                .map((table) => `INSERT INTO ${table} TABLE ${kept(table)}`)
                .join("; ")}`,
            );
            return result;
          },
        });
      }
      check(await twoWorlds(worlds, Math.min(CASES, 100)), (text) =>
        t.diagnostic(text),
      );
    } finally {
      for (const [world, pool] of pools.entries()) {
        await pool.query(`DROP SCHEMA IF EXISTS ${schemas[world]} CASCADE`);
        await pool.end();
      }
    }
  },
);

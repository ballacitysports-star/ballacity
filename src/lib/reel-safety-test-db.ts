/**
 * Test helper for the reel and review tests (not a test file itself): a small in-memory stand-in for the
 * service-role client. A query applies its eq/neq/in/lt filters to the rows, a write changes the rows, and `fail`
 * answers a chosen query with an error instead, as supabase-js does (it reports failures in `error`, never throws).
 * A read, or a write followed by .select(), answers only the columns it lists, so code that reads a column it
 * didn't select sees null, as it would from the database. Every query is kept in `queries`, so a test can count tries.
 */
export type Row = Record<string, unknown>;
type Filter = [op: "eq" | "neq" | "in" | "lt", column: string, value: unknown];
export type Query = {
  table: string;
  action: "select" | "insert" | "update" | "upsert";
  values?: Row | Row[];
  filters: Filter[];
  /** A write followed by .select(): it answers the rows it wrote. */
  returning: boolean;
  /** The columns .select() listed; none (or "*") is every column. */
  columns?: string;
  onConflict?: string;
  /** An upsert that leaves a row already there as it is (ON CONFLICT DO NOTHING). */
  ignoreDuplicates?: boolean;
  limit?: number;
  /** .maybeSingle(): the first row, or null. */
  single?: boolean;
};
type Answer = { data: unknown; error: { message: string; code: string } | null };
/** One query being built; awaiting it runs it. */
export type Builder = PromiseLike<Answer> & {
  select(columns?: string): Builder;
  insert(values: Row | Row[]): Builder;
  update(values: Row): Builder;
  upsert(values: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }): Builder;
  eq(column: string, value: unknown): Builder;
  neq(column: string, value: unknown): Builder;
  in(column: string, values: unknown[]): Builder;
  lt(column: string, value: unknown): Builder;
  or(filter: string): Builder;
  order(column: string, opts?: unknown): Builder;
  limit(count: number): Builder;
  maybeSingle(): Builder;
};
export type FakeClient = {
  from(table: string): Builder;
  rpc(fn: string, args: unknown): Promise<Answer>;
  storage: { from(bucket: string): { download(path: string): Promise<Answer> } };
};

/**
 * The listed columns of a row, as the database answers a select: "*" (or no list) is every column, and a listed
 * column the row has no value for comes back null.
 */
function project(row: Row, columns: string | undefined): Row {
  const listed = (columns ?? "*").split(",").map((column) => column.trim());
  if (listed.includes("*")) return { ...row };
  return Object.fromEntries(listed.map((column) => [column, row[column] ?? null]));
}

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every(([op, column, value]) => {
    const cell = row[column];
    if (op === "eq") return cell === value;
    if (op === "neq") return cell !== value;
    if (op === "in") return (value as unknown[]).includes(cell);
    return (cell as number) < (value as number);
  });
}

/**
 * `keys` names a table's primary key: an insert of a row already there is refused as the database does, and an upsert
 * without onConflict goes by it. A table not listed refuses no insert, and its key is "id".
 */
export function fakeDb(seed: Record<string, Row[]> = {}, keys: Record<string, string[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));
  let nextId = 1;

  const db = {
    tables,
    queries: [] as Query[],
    /** Answers a query with an error instead of running it. */
    fail: (_q: Query): boolean => false,
    rpc: async (_fn: string, _args: unknown): Promise<Answer> => ({ data: null, error: null }),
    rows: (table: string) => (tables[table] ??= []),
    writes: (table: string, action?: Query["action"]) =>
      db.queries.filter(
        (q) => q.table === table && q.action !== "select" && (!action || q.action === action),
      ),
    client: undefined as unknown as FakeClient,
  };

  function run(q: Query): Answer {
    db.queries.push(q);
    if (db.fail(q))
      return { data: null, error: { message: `${q.action} ${q.table} failed`, code: "XX000" } };
    const rows = db.rows(q.table);
    const list = q.values === undefined ? [] : Array.isArray(q.values) ? q.values : [q.values];
    if (q.action === "select") {
      const hit = rows.filter((r) => matches(r, q.filters));
      const data = hit.slice(0, q.limit ?? hit.length).map((r) => project(r, q.columns));
      return { data: q.single ? (data[0] ?? null) : data, error: null };
    }
    if (q.action === "update") {
      const hit = rows.filter((r) => matches(r, q.filters));
      for (const r of hit) Object.assign(r, q.values);
      return { data: q.returning ? hit.map((r) => project(r, q.columns)) : null, error: null };
    }
    const upsert = q.action === "upsert";
    const key = upsert ? (q.onConflict?.split(",") ?? keys[q.table] ?? ["id"]) : keys[q.table];
    const written: Row[] = [];
    for (const value of list) {
      const existing = key ? rows.find((r) => key.every((k) => r[k] === value[k])) : undefined;
      if (existing) {
        if (!upsert)
          return { data: null, error: { message: `${q.table}: duplicate key`, code: "23505" } };
        if (q.ignoreDuplicates) continue;
        Object.assign(existing, value);
        written.push(existing);
      } else {
        const row = { id: `row-${nextId++}`, ...value };
        rows.push(row);
        written.push(row);
      }
    }
    return { data: q.returning ? written.map((r) => project(r, q.columns)) : null, error: null };
  }

  db.client = {
    from(table: string) {
      const q: Query = { table, action: "select", filters: [], returning: false };
      const b: Builder = {
        select(columns?: string) {
          if (q.action !== "select") q.returning = true;
          q.columns = columns;
          return b;
        },
        insert(values: Row | Row[]) {
          q.action = "insert";
          q.values = values;
          return b;
        },
        update(values: Row) {
          q.action = "update";
          q.values = values;
          return b;
        },
        upsert(values: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
          q.action = "upsert";
          q.values = values;
          q.onConflict = opts?.onConflict;
          q.ignoreDuplicates = opts?.ignoreDuplicates;
          return b;
        },
        eq: (column: string, value: unknown) => (q.filters.push(["eq", column, value]), b),
        neq: (column: string, value: unknown) => (q.filters.push(["neq", column, value]), b),
        in: (column: string, value: unknown[]) => (q.filters.push(["in", column, value]), b),
        lt: (column: string, value: unknown) => (q.filters.push(["lt", column, value]), b),
        // The worker's stuck-row filter: the tests seed only rows it would pick.
        or: () => b,
        order: () => b,
        limit(n: number) {
          q.limit = n;
          return b;
        },
        maybeSingle() {
          q.single = true;
          return b;
        },
        then(resolve, reject) {
          return Promise.resolve()
            .then(() => run(q))
            .then(resolve, reject);
        },
      };
      return b;
    },
    rpc: (fn: string, args: unknown) => db.rpc(fn, args),
    storage: {
      from: () => ({
        download: async () => ({ data: null, error: { message: "not found", code: "404" } }),
      }),
    },
  };
  return db;
}

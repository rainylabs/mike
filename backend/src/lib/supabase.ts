/**
 * Supabase-shape query builder backed by node-postgres.
 *
 * The upstream codebase calls `createServerSupabase()` and uses the
 * `@supabase/supabase-js` fluent client extensively. To avoid rewriting every
 * route file, this module exposes the same shape but executes queries
 * against the Heroku Postgres instance directly via `pg`.
 *
 * Supported chain:
 *   .from(table)
 *     .select(cols?, opts?) | .insert(rows) | .update(values) |
 *     .upsert(values, opts?) | .delete()
 *       .eq(col, val) | .neq(col, val) |
 *       .or(filterString) | .filter(col, op, val) |
 *       .order(col, { ascending?, nullsFirst? }) | .limit(n) |
 *       .single() | .maybeSingle() | thenable
 *
 * Result shape: { data, error, count? }
 *
 * Anything not on this list throws "[supabase-shim] unsupported …" so we
 * can spot gaps during smoke tests rather than silently producing wrong rows.
 */

import { Pool } from "pg";

let cachedPool: Pool | undefined;

function getPool(): Pool {
  if (!cachedPool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL must be set");
    const ssl = url.includes("localhost") || url.includes("127.0.0.1")
      ? undefined
      : { rejectUnauthorized: false };
    cachedPool = new Pool({ connectionString: url, ssl });
  }
  return cachedPool;
}

type Op =
  | "eq"
  | "neq"
  | "cs"
  | "in"
  | "is"
  | "not_is"
  | "not_eq"
  | "not_in";
type Filter = { kind?: undefined; col: string; op: Op; val: unknown };
type OrGroup = { kind: "or"; clauses: Filter[] };
type WhereNode = Filter | OrGroup;
type OrderClause = { col: string; ascending: boolean; nullsFirst?: boolean };

interface QueryState {
  table: string;
  action: "select" | "insert" | "update" | "upsert" | "delete";
  columns: string;
  values?: Record<string, unknown> | Record<string, unknown>[];
  upsertOnConflict?: string;
  upsertIgnoreDuplicates?: boolean;
  where: WhereNode[];
  order: OrderClause[];
  limit?: number;
  countMode?: "exact";
  head?: boolean;
  returning: boolean;
}

interface QueryResult<T = any> {
  data: T;
  error: { message: string } | null;
  count?: number | null;
}

function quoteIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`[supabase-shim] invalid identifier: ${name}`);
  }
  return `"${name}"`;
}

function parseOrClause(s: string): Filter {
  // Supabase OR syntax: "col.op.value"
  const dot1 = s.indexOf(".");
  const dot2 = dot1 >= 0 ? s.indexOf(".", dot1 + 1) : -1;
  if (dot1 < 0 || dot2 < 0) {
    throw new Error(`[supabase-shim] cannot parse or() clause: ${s}`);
  }
  const col = s.slice(0, dot1);
  const op = s.slice(dot1 + 1, dot2) as Op;
  const valRaw = s.slice(dot2 + 1);
  if (op !== "eq" && op !== "neq") {
    throw new Error(`[supabase-shim] unsupported or() op: ${op}`);
  }
  return { col, op, val: valRaw };
}

class FilterBuilder<T = any> implements PromiseLike<QueryResult<T>> {
  constructor(private state: QueryState) {}

  eq(col: string, val: unknown): this {
    this.state.where.push({ col, op: "eq", val });
    return this;
  }
  neq(col: string, val: unknown): this {
    this.state.where.push({ col, op: "neq", val });
    return this;
  }
  in(col: string, vals: readonly unknown[]): this {
    this.state.where.push({ col, op: "in", val: vals });
    return this;
  }
  is(col: string, val: unknown): this {
    this.state.where.push({ col, op: "is", val });
    return this;
  }
  filter(col: string, op: string, val: unknown): this {
    const supported: Op[] = ["eq", "neq", "cs", "in", "is"];
    if (!supported.includes(op as Op)) {
      throw new Error(`[supabase-shim] unsupported filter op: ${op}`);
    }
    this.state.where.push({ col, op: op as Op, val });
    return this;
  }
  not(col: string, op: string, val: unknown): this {
    if (op !== "is" && op !== "eq" && op !== "in") {
      throw new Error(`[supabase-shim] unsupported not() op: ${op}`);
    }
    this.state.where.push({ col, op: ("not_" + op) as Op, val } as Filter);
    return this;
  }
  or(filterString: string): this {
    const clauses = filterString.split(",").map((s) => parseOrClause(s.trim()));
    this.state.where.push({ kind: "or", clauses });
    return this;
  }
  order(col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }): this {
    this.state.order.push({
      col,
      ascending: opts?.ascending !== false,
      nullsFirst: opts?.nullsFirst,
    });
    return this;
  }
  limit(n: number): this {
    this.state.limit = n;
    return this;
  }
  select(cols: string = "*", opts?: { count?: "exact"; head?: boolean }): this {
    this.state.columns = cols;
    if (opts?.count) this.state.countMode = opts.count;
    if (opts?.head) this.state.head = opts.head;
    this.state.returning = true;
    return this;
  }
  async single(): Promise<QueryResult<T>> {
    const r = await this.exec();
    if (r.error) return r as QueryResult<T>;
    const rows = (r.data as unknown[]) ?? [];
    if (rows.length !== 1) {
      return {
        data: null as unknown as T,
        error: {
          message: rows.length === 0
            ? "JSON object requested, multiple (or no) rows returned"
            : "JSON object requested, multiple (or no) rows returned",
        },
      };
    }
    return { data: rows[0] as T, error: null };
  }
  async maybeSingle(): Promise<QueryResult<T>> {
    const r = await this.exec();
    if (r.error) return r as QueryResult<T>;
    const rows = (r.data as unknown[]) ?? [];
    if (rows.length === 0) {
      return { data: null as unknown as T, error: null };
    }
    return { data: rows[0] as T, error: null };
  }

  then<R1 = QueryResult<T>, R2 = never>(
    onFulfilled?: ((value: QueryResult<T>) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.exec().then(
      onFulfilled as (value: QueryResult<T>) => R1,
      onRejected as (reason: unknown) => R2,
    );
  }

  private async exec(): Promise<QueryResult<T>> {
    try {
      const { sql, params } = buildSql(this.state);
      const result = await getPool().query(sql, params);
      if (this.state.head) {
        const countResult = await getPool().query(
          buildCountSql(this.state).sql,
          buildCountSql(this.state).params,
        );
        return {
          data: null as unknown as T,
          error: null,
          count: Number(countResult.rows[0]?.count ?? 0),
        };
      }
      let count: number | null | undefined = undefined;
      if (this.state.countMode === "exact") {
        const countResult = await getPool().query(
          buildCountSql(this.state).sql,
          buildCountSql(this.state).params,
        );
        count = Number(countResult.rows[0]?.count ?? 0);
      }
      return { data: result.rows as unknown as T, error: null, count };
    } catch (e) {
      return {
        data: null as unknown as T,
        error: { message: e instanceof Error ? e.message : String(e) },
      };
    }
  }
}

function whereSql(
  where: WhereNode[],
  params: unknown[],
): string {
  if (where.length === 0) return "";
  const parts: string[] = [];
  for (const node of where) {
    if (node.kind === "or") {
      const inner = node.clauses
        .map((c) => filterToSql(c, params))
        .join(" OR ");
      parts.push(`(${inner})`);
    } else {
      parts.push(filterToSql(node as Filter, params));
    }
  }
  return " WHERE " + parts.join(" AND ");
}

function filterToSql(f: Filter, params: unknown[]): string {
  const col = quoteIdent(f.col);
  if (f.op === "eq") {
    params.push(f.val);
    return `${col} = $${params.length}`;
  }
  if (f.op === "neq") {
    params.push(f.val);
    return `${col} <> $${params.length}`;
  }
  if (f.op === "cs") {
    const v = typeof f.val === "string" ? f.val : JSON.stringify(f.val);
    params.push(v);
    return `${col} @> $${params.length}::jsonb`;
  }
  if (f.op === "in") {
    const arr = Array.isArray(f.val) ? f.val : [];
    if (arr.length === 0) return "FALSE";
    const placeholders = arr.map((v) => {
      params.push(v);
      return `$${params.length}`;
    });
    return `${col} IN (${placeholders.join(", ")})`;
  }
  if (f.op === "is") {
    if (f.val === null) return `${col} IS NULL`;
    if (f.val === true) return `${col} IS TRUE`;
    if (f.val === false) return `${col} IS FALSE`;
    params.push(f.val);
    return `${col} IS NOT DISTINCT FROM $${params.length}`;
  }
  if (f.op === "not_is") {
    if (f.val === null) return `${col} IS NOT NULL`;
    if (f.val === true) return `${col} IS NOT TRUE`;
    if (f.val === false) return `${col} IS NOT FALSE`;
    params.push(f.val);
    return `${col} IS DISTINCT FROM $${params.length}`;
  }
  if (f.op === "not_eq") {
    params.push(f.val);
    return `${col} <> $${params.length}`;
  }
  if (f.op === "not_in") {
    const arr = Array.isArray(f.val) ? f.val : [];
    if (arr.length === 0) return "TRUE";
    const placeholders = arr.map((v) => {
      params.push(v);
      return `$${params.length}`;
    });
    return `${col} NOT IN (${placeholders.join(", ")})`;
  }
  throw new Error(`[supabase-shim] unsupported op: ${f.op}`);
}

function buildSql(state: QueryState): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const table = quoteIdent(state.table);
  const cols = state.columns === "*" || !state.columns ? "*" : state.columns;

  if (state.action === "select") {
    const orderSql = state.order.length
      ? " ORDER BY " +
        state.order
          .map(
            (o) =>
              `${quoteIdent(o.col)} ${o.ascending ? "ASC" : "DESC"}${
                o.nullsFirst === undefined
                  ? ""
                  : o.nullsFirst
                    ? " NULLS FIRST"
                    : " NULLS LAST"
              }`,
          )
          .join(", ")
      : "";
    const limitSql = state.limit !== undefined ? ` LIMIT ${state.limit}` : "";
    return {
      sql: `SELECT ${cols} FROM ${table}${whereSql(state.where, params)}${orderSql}${limitSql}`,
      params,
    };
  }

  if (state.action === "insert" || state.action === "upsert") {
    const rows = Array.isArray(state.values) ? state.values : [state.values!];
    const keys = Array.from(
      new Set(rows.flatMap((r) => Object.keys(r))),
    );
    const valuesSqlParts: string[] = [];
    for (const row of rows) {
      const placeholders = keys.map((k) => {
        if (k in row) {
          params.push(row[k]);
          return `$${params.length}`;
        }
        return "DEFAULT";
      });
      valuesSqlParts.push(`(${placeholders.join(", ")})`);
    }
    const valuesSql = valuesSqlParts.join(", ");
    const colSql = keys.map(quoteIdent).join(", ");
    let onConflict = "";
    if (state.action === "upsert" && state.upsertOnConflict) {
      const conflictCols = state.upsertOnConflict
        .split(",")
        .map((c) => quoteIdent(c.trim()))
        .join(", ");
      if (state.upsertIgnoreDuplicates) {
        onConflict = ` ON CONFLICT (${conflictCols}) DO NOTHING`;
      } else {
        const updates = keys
          .filter((k) => !state.upsertOnConflict!.includes(k))
          .map((k) => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`)
          .join(", ");
        onConflict = updates
          ? ` ON CONFLICT (${conflictCols}) DO UPDATE SET ${updates}`
          : ` ON CONFLICT (${conflictCols}) DO NOTHING`;
      }
    }
    const returning = state.returning ? " RETURNING *" : "";
    return {
      sql: `INSERT INTO ${table} (${colSql}) VALUES ${valuesSql}${onConflict}${returning}`,
      params,
    };
  }

  if (state.action === "update") {
    const v = state.values as Record<string, unknown>;
    const sets = Object.keys(v)
      .map((k) => {
        params.push(v[k]);
        return `${quoteIdent(k)} = $${params.length}`;
      })
      .join(", ");
    const returning = state.returning ? " RETURNING *" : "";
    return {
      sql: `UPDATE ${table} SET ${sets}${whereSql(state.where, params)}${returning}`,
      params,
    };
  }

  if (state.action === "delete") {
    const returning = state.returning ? " RETURNING *" : "";
    return {
      sql: `DELETE FROM ${table}${whereSql(state.where, params)}${returning}`,
      params,
    };
  }

  throw new Error(`[supabase-shim] unsupported action: ${state.action}`);
}

function buildCountSql(state: QueryState): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  return {
    sql: `SELECT COUNT(*)::bigint AS count FROM ${quoteIdent(state.table)}${whereSql(state.where, params)}`,
    params,
  };
}

class QueryBuilder {
  constructor(private table: string) {}

  select(cols: string = "*", opts?: { count?: "exact"; head?: boolean }): FilterBuilder {
    return new FilterBuilder({
      table: this.table,
      action: "select",
      columns: cols,
      where: [],
      order: [],
      countMode: opts?.count,
      head: opts?.head,
      returning: false,
    });
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]): FilterBuilder {
    return new FilterBuilder({
      table: this.table,
      action: "insert",
      columns: "*",
      values,
      where: [],
      order: [],
      returning: false,
    });
  }

  update(values: Record<string, unknown>): FilterBuilder {
    return new FilterBuilder({
      table: this.table,
      action: "update",
      columns: "*",
      values,
      where: [],
      order: [],
      returning: false,
    });
  }

  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    opts?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): FilterBuilder {
    return new FilterBuilder({
      table: this.table,
      action: "upsert",
      columns: "*",
      values,
      upsertOnConflict: opts?.onConflict,
      upsertIgnoreDuplicates: opts?.ignoreDuplicates,
      where: [],
      order: [],
      returning: false,
    });
  }

  delete(): FilterBuilder {
    return new FilterBuilder({
      table: this.table,
      action: "delete",
      columns: "*",
      where: [],
      order: [],
      returning: false,
    });
  }
}

type AuthUser = { id: string; email: string | null };

const authAdmin = {
  async listUsers(opts?: { perPage?: number }): Promise<{
    data: { users: AuthUser[] };
    error: { message: string } | null;
  }> {
    try {
      const limit = opts?.perPage ?? 1000;
      const r = await getPool().query(
        `SELECT id, email FROM "users" ORDER BY created_at DESC LIMIT $1`,
        [limit],
      );
      return { data: { users: r.rows as AuthUser[] }, error: null };
    } catch (e) {
      return {
        data: { users: [] },
        error: { message: e instanceof Error ? e.message : String(e) },
      };
    }
  },
  async getUserById(id: string): Promise<{
    data: { user: AuthUser | null };
    error: { message: string } | null;
  }> {
    try {
      const r = await getPool().query(
        `SELECT id, email FROM "users" WHERE id = $1 LIMIT 1`,
        [id],
      );
      return { data: { user: (r.rows[0] as AuthUser) ?? null }, error: null };
    } catch (e) {
      return {
        data: { user: null },
        error: { message: e instanceof Error ? e.message : String(e) },
      };
    }
  },
  async deleteUser(id: string): Promise<{ error: { message: string } | null }> {
    try {
      await getPool().query(`DELETE FROM "users" WHERE id = $1`, [id]);
      return { error: null };
    } catch (e) {
      return {
        error: { message: e instanceof Error ? e.message : String(e) },
      };
    }
  },
};

export interface ServerSupabaseClient {
  from(table: string): QueryBuilder;
  auth: { admin: typeof authAdmin };
}

/**
 * Drop-in replacement for the upstream Supabase server client.
 * Backed by node-postgres against process.env.DATABASE_URL.
 */
export function createServerSupabase(): ServerSupabaseClient {
  return {
    from: (table: string) => new QueryBuilder(table),
    auth: { admin: authAdmin },
  };
}

import crypto from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { runInTransaction } from "./connection";
import { ensureDbSchemaReady } from "./rpc-schema";

export interface LocalQueryError {
  message: string;
  code?: string;
}

export interface LocalQueryResult<T = unknown> {
  data: T;
  error: LocalQueryError | null;
  count?: number | null;
}

interface RelationDef {
  targetTable: string;
  type: "many-to-one" | "one-to-many";
  localCol: string;
  targetCol: string;
}

interface TableMeta {
  autoUuidPk: boolean;
  defaultConflictCols: string[];
  booleanColumns: ReadonlySet<string>;
  jsonColumns: ReadonlySet<string>;
  relations: Record<string, RelationDef>;
}

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const TABLE_META: Record<string, TableMeta> = {
  venues: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {
      venue_settings: { targetTable: "venue_settings", type: "one-to-many", localCol: "id", targetCol: "venue_id" },
      venue_playlists: { targetTable: "venue_playlists", type: "one-to-many", localCol: "id", targetCol: "venue_id" },
      night_sessions: { targetTable: "night_sessions", type: "one-to-many", localCol: "id", targetCol: "venue_id" },
    },
  },
  venue_settings: {
    autoUuidPk: false,
    defaultConflictCols: ["venue_id"],
    booleanColumns: new Set([
      "explicit_filter_enabled",
      "proposals_enabled",
      "voting_rounds_enabled",
      "allow_dedications",
      "allow_guest_karaoke",
    ]),
    jsonColumns: new Set(["explicit_keywords"]),
    relations: {
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  venue_playlists: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["is_active"]),
    jsonColumns: new Set(),
    relations: {
      playlist_tracks: { targetTable: "playlist_tracks", type: "one-to-many", localCol: "id", targetCol: "playlist_id" },
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  tracks: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["is_explicit"]),
    jsonColumns: new Set(),
    relations: {
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  playlist_tracks: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {
      tracks: { targetTable: "tracks", type: "many-to-one", localCol: "track_id", targetCol: "id" },
      venue_playlists: { targetTable: "venue_playlists", type: "many-to-one", localCol: "playlist_id", targetCol: "id" },
    },
  },
  night_sessions: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  queue_items: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["is_karaoke"]),
    jsonColumns: new Set(),
    relations: {
      tracks: { targetTable: "tracks", type: "many-to-one", localCol: "track_id", targetCol: "id" },
      night_sessions: { targetTable: "night_sessions", type: "many-to-one", localCol: "night_session_id", targetCol: "id" },
    },
  },
  votes: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {
      tracks: { targetTable: "tracks", type: "many-to-one", localCol: "track_id", targetCol: "id" },
      queue_items: { targetTable: "queue_items", type: "many-to-one", localCol: "queue_item_id", targetCol: "id" },
    },
  },
  fallback_tracks: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {
      tracks: { targetTable: "tracks", type: "many-to-one", localCol: "track_id", targetCol: "id" },
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  player_devices: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(["display_config"]),
    relations: {
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  tv_pairing_codes: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["paired"]),
    jsonColumns: new Set(),
    relations: {},
  },
  venue_playback_state: {
    autoUuidPk: false,
    defaultConflictCols: ["venue_id"],
    booleanColumns: new Set(["is_paused", "is_muted", "karaoke_mode"]),
    jsonColumns: new Set(["current_track"]),
    relations: {
      venues: { targetTable: "venues", type: "many-to-one", localCol: "venue_id", targetCol: "id" },
    },
  },
  local_users: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["active"]),
    jsonColumns: new Set(),
    relations: {},
  },
  local_yt_cache: {
    autoUuidPk: false,
    defaultConflictCols: ["cache_key"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  local_lyrics_cache: {
    autoUuidPk: false,
    defaultConflictCols: ["cache_key"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  local_license_state: {
    autoUuidPk: false,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["clock_rollback_detected"]),
    jsonColumns: new Set(),
    relations: {},
  },
  schema_migrations: {
    autoUuidPk: false,
    defaultConflictCols: ["version"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  participants: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  staff_members: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(["active"]),
    jsonColumns: new Set(),
    relations: {},
  },
  vote_codes: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  credit_transactions: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(),
    relations: {},
  },
  staff_actions: {
    autoUuidPk: true,
    defaultConflictCols: ["id"],
    booleanColumns: new Set(),
    jsonColumns: new Set(["payload"]),
    relations: {},
  },
};

const tableColumnCache = new WeakMap<DatabaseSync, Map<string, Set<string>>>();

function assertSafeIdentifier(name: string, kind: "table" | "column"): string {
  const trimmed = name.trim();
  if (!IDENTIFIER_RE.test(trimmed)) {
    throw new QueryError(`Invalid ${kind} identifier: ${name}`, "42601");
  }
  return trimmed;
}

class QueryError extends Error {
  readonly code: string;
  constructor(message: string, code = "PGRST000") {
    super(message);
    this.code = code;
  }
}

function getTableMeta(table: string): TableMeta {
  const safe = assertSafeIdentifier(table, "table");
  const meta = TABLE_META[safe];
  if (!meta) {
    throw new QueryError(`Relation public.${safe} does not exist`, "42P01");
  }
  return meta;
}

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const safe = assertSafeIdentifier(table, "table");
  getTableMeta(safe);

  let perDb = tableColumnCache.get(db);
  if (!perDb) {
    perDb = new Map<string, Set<string>>();
    tableColumnCache.set(db, perDb);
  }
  let cols = perDb.get(safe);
  if (!cols) {
    const info = db.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string }>;
    cols = new Set(info.map((c) => c.name));
    perDb.set(safe, cols);
  }
  return cols;
}

function assertValidColumn(db: DatabaseSync, table: string, col: string): string {
  const safe = assertSafeIdentifier(col, "column");
  const validCols = getTableColumns(db, table);
  if (!validCols.has(safe)) {
    throw new QueryError(
      `Could not find the '${safe}' column of '${table}' in the schema cache`,
      "PGRST204",
    );
  }
  return safe;
}

function toSqlValue(table: string, col: string, value: unknown): SQLInputValue {
  if (value === undefined || value === null) {
    return null;
  }
  const meta = TABLE_META[table];
  if (meta?.booleanColumns.has(col)) {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number") return value ? 1 : 0;
    if (value === "true" || value === "1") return 1;
    if (value === "false" || value === "0") return 0;
  }
  if (meta?.jsonColumns.has(col)) {
    if (typeof value === "string") {
      try {
        JSON.parse(value);
        return value;
      } catch {
        return JSON.stringify(value);
      }
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    return value;
  }
  return String(value);
}

function deserializeRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const meta = TABLE_META[table];
  if (!meta) return { ...row };
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) {
    if (meta.booleanColumns.has(key)) {
      out[key] = val === null || val === undefined ? null : Boolean(val);
    } else if (meta.jsonColumns.has(key)) {
      if (val === null || val === undefined) {
        out[key] = null;
      } else if (typeof val === "string") {
        try {
          out[key] = JSON.parse(val);
        } catch {
          out[key] = val;
        }
      } else {
        out[key] = val;
      }
    } else {
      out[key] = val;
    }
  }
  return out;
}

interface ParsedSelect {
  includeAllBase: boolean;
  baseCols: string[];
  relations: Array<{
    key: string;
    cols: string;
    isCount: boolean;
  }>;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of input) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseInFilterValues(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return [];
  }
  let inner = value.trim();
  if (!inner) return [];
  if (inner.startsWith("in.")) {
    inner = inner.slice(3).trim();
  }
  if (inner.startsWith("(") && inner.endsWith(")")) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) return [];
  return splitTopLevelCommas(inner).map((item) => {
    const t = item.trim();
    if (
      (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
      (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
    ) {
      return t.slice(1, -1);
    }
    return t;
  });
}

function parseSelectExpression(db: DatabaseSync, table: string, selectStr: string): ParsedSelect {
  const trimmed = selectStr.trim();
  if (!trimmed || trimmed === "*") {
    return { includeAllBase: true, baseCols: [], relations: [] };
  }

  const tokens = splitTopLevelCommas(trimmed);
  let includeAllBase = false;
  const baseCols: string[] = [];
  const relations: ParsedSelect["relations"] = [];

  for (const token of tokens) {
    if (token === "*") {
      includeAllBase = true;
      continue;
    }
    const relMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)$/.exec(token);
    if (relMatch) {
      const relKey = assertSafeIdentifier(relMatch[1], "table");
      const inner = relMatch[2].trim() || "*";
      const meta = getTableMeta(table);
      if (!meta.relations[relKey]) {
        throw new QueryError(
          `Could not find a relationship between '${table}' and '${relKey}'`,
          "PGRST200",
        );
      }
      relations.push({
        key: relKey,
        cols: inner,
        isCount: inner.toLowerCase() === "count",
      });
      continue;
    }

    baseCols.push(assertValidColumn(db, table, token));
  }

  return { includeAllBase, baseCols, relations };
}

type FilterClause =
  | { kind: "cmp"; col: string; op: "=" | "!=" | ">" | ">=" | "<" | "<="; value: unknown }
  | { kind: "in"; col: string; values: unknown[] }
  | { kind: "is"; col: string; value: null | boolean }
  | { kind: "like"; col: string; pattern: string; caseInsensitive: boolean }
  | { kind: "not"; col: string; op: string; value: unknown }
  | { kind: "or"; expr: string };

interface OrderSpec {
  col: string;
  ascending: boolean;
  nullsFirst?: boolean;
}

function mapSqliteError(err: unknown): LocalQueryError {
  if (err instanceof QueryError) {
    return { message: err.message, code: err.code };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("UNIQUE constraint failed")) {
    return { message: `duplicate key value violates unique constraint (${msg})`, code: "23505" };
  }
  if (msg.includes("FOREIGN KEY constraint failed")) {
    return { message: `foreign key constraint violation (${msg})`, code: "23503" };
  }
  if (msg.includes("CHECK constraint failed")) {
    return { message: `check constraint violation (${msg})`, code: "23514" };
  }
  return { message: msg, code: "PGRST000" };
}

function buildWhereClause(
  db: DatabaseSync,
  table: string,
  filters: FilterClause[],
): { sql: string; params: SQLInputValue[] } {
  if (filters.length === 0) {
    return { sql: "", params: [] };
  }

  const parts: string[] = [];
  const params: SQLInputValue[] = [];

  for (const f of filters) {
    if (f.kind === "cmp") {
      const col = assertValidColumn(db, table, f.col);
      if (f.value === null) {
        if (f.op === "=") parts.push(`"${col}" IS NULL`);
        else if (f.op === "!=") parts.push(`"${col}" IS NOT NULL`);
        else parts.push(`1 = 0`);
      } else {
        parts.push(`"${col}" ${f.op} ?`);
        params.push(toSqlValue(table, col, f.value));
      }
    } else if (f.kind === "in") {
      const col = assertValidColumn(db, table, f.col);
      if (!Array.isArray(f.values) || f.values.length === 0) {
        parts.push("1 = 0");
      } else {
        const placeholders = f.values.map(() => "?").join(", ");
        parts.push(`"${col}" IN (${placeholders})`);
        for (const v of f.values) {
          params.push(toSqlValue(table, col, v));
        }
      }
    } else if (f.kind === "is") {
      const col = assertValidColumn(db, table, f.col);
      if (f.value === null) {
        parts.push(`"${col}" IS NULL`);
      } else {
        parts.push(`"${col}" IS ?`);
        params.push(f.value ? 1 : 0);
      }
    } else if (f.kind === "like") {
      const col = assertValidColumn(db, table, f.col);
      if (f.caseInsensitive) {
        parts.push(`LOWER("${col}") LIKE LOWER(?)`);
      } else {
        parts.push(`"${col}" LIKE ?`);
      }
      params.push(f.pattern);
    } else if (f.kind === "not") {
      const col = assertValidColumn(db, table, f.col);
      const op = f.op.toLowerCase();
      if (op === "is" && f.value === null) {
        parts.push(`"${col}" IS NOT NULL`);
      } else if (op === "is" && typeof f.value === "boolean") {
        parts.push(`"${col}" IS NOT ?`);
        params.push(f.value ? 1 : 0);
      } else if (op === "eq") {
        if (f.value === null) {
          parts.push(`"${col}" IS NOT NULL`);
        } else {
          parts.push(`("${col}" IS NULL OR "${col}" != ?)`);
          params.push(toSqlValue(table, col, f.value));
        }
      } else if (op === "in") {
        const arr = parseInFilterValues(f.value);
        if (arr.length === 0) {
          parts.push("1 = 1");
        } else {
          const ph = arr.map(() => "?").join(", ");
          parts.push(`("${col}" IS NULL OR "${col}" NOT IN (${ph}))`);
          for (const v of arr) params.push(toSqlValue(table, col, v));
        }
      } else if (op === "ilike") {
        parts.push(`("${col}" IS NULL OR LOWER("${col}") NOT LIKE LOWER(?))`);
        params.push(String(f.value ?? ""));
      } else if (op === "like") {
        parts.push(`("${col}" IS NULL OR "${col}" NOT LIKE ?)`);
        params.push(String(f.value ?? ""));
      } else {
        throw new QueryError(`Unsupported .not() operator: ${f.op}`, "PGRST100");
      }
    } else if (f.kind === "or") {
      const clauses = splitTopLevelCommas(f.expr);
      if (clauses.length === 0) continue;
      const orParts: string[] = [];
      for (const clause of clauses) {
        const firstDot = clause.indexOf(".");
        const secondDot = firstDot >= 0 ? clause.indexOf(".", firstDot + 1) : -1;
        if (firstDot <= 0 || secondDot <= firstDot + 1) {
          throw new QueryError(`Invalid .or() filter clause: ${clause}`, "PGRST100");
        }
        const rawCol = clause.slice(0, firstDot).trim();
        const op = clause.slice(firstDot + 1, secondDot).trim().toLowerCase();
        const rawVal = clause.slice(secondDot + 1).trim();
        const col = assertValidColumn(db, table, rawCol);

        if (op === "is" && rawVal.toLowerCase() === "null") {
          orParts.push(`"${col}" IS NULL`);
        } else if (op === "eq") {
          orParts.push(`"${col}" = ?`);
          params.push(toSqlValue(table, col, rawVal));
        } else if (op === "neq") {
          orParts.push(`"${col}" != ?`);
          params.push(toSqlValue(table, col, rawVal));
        } else if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
          const sqlOp = op === "gt" ? ">" : op === "gte" ? ">=" : op === "lt" ? "<" : "<=";
          orParts.push(`"${col}" ${sqlOp} ?`);
          params.push(toSqlValue(table, col, rawVal));
        } else if (op === "ilike") {
          orParts.push(`LOWER("${col}") LIKE LOWER(?)`);
          params.push(rawVal);
        } else if (op === "like") {
          orParts.push(`"${col}" LIKE ?`);
          params.push(rawVal);
        } else {
          throw new QueryError(`Unsupported .or() operator: ${op}`, "PGRST100");
        }
      }
      if (orParts.length > 0) {
        parts.push(`(${orParts.join(" OR ")})`);
      }
    }
  }

  return {
    sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "",
    params,
  };
}

export class LocalQueryBuilder<
  Row = Record<string, unknown>,
  Result = Row[],
> implements PromiseLike<LocalQueryResult<Result>>
{
  private readonly db: DatabaseSync;
  private readonly table: string;
  private mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectExpr = "*";
  private wantReturnRows = false;
  private countMode: "exact" | "planned" | "estimated" | null = null;
  private headOnly = false;
  private writePayload: unknown = null;
  private upsertOptions: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private filters: FilterClause[] = [];
  private orders: OrderSpec[] = [];
  private limitValue: number | null = null;
  private offsetValue: number | null = null;
  private singleMode: "none" | "single" | "maybeSingle" = "none";
  private cachedPromise: Promise<LocalQueryResult<Result>> | null = null;

  constructor(db: DatabaseSync, table: string) {
    this.db = db;
    this.table = table;
  }

  select(
    columns = "*",
    options?: { count?: "exact" | "planned" | "estimated"; head?: boolean },
  ): LocalQueryBuilder<Row, Row[]> {
    this.selectExpr = columns || "*";
    this.wantReturnRows = true;
    if (options?.count) this.countMode = options.count;
    if (options?.head) this.headOnly = true;
    return this as unknown as LocalQueryBuilder<Row, Row[]>;
  }

  insert(values: Record<string, unknown> | Array<Record<string, unknown>>): this {
    this.mode = "insert";
    this.writePayload = values;
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.mode = "update";
    this.writePayload = values;
    return this;
  }

  upsert(
    values: Record<string, unknown> | Array<Record<string, unknown>>,
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): this {
    this.mode = "upsert";
    this.writePayload = values;
    this.upsertOptions = options ?? {};
    return this;
  }

  delete(): this {
    this.mode = "delete";
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: "=", value: val });
    return this;
  }

  neq(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: "!=", value: val });
    return this;
  }

  gt(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: ">", value: val });
    return this;
  }

  gte(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: ">=", value: val });
    return this;
  }

  lt(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: "<", value: val });
    return this;
  }

  lte(col: string, val: unknown): this {
    this.filters.push({ kind: "cmp", col, op: "<=", value: val });
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push({ kind: "in", col, values });
    return this;
  }

  is(col: string, val: null | boolean): this {
    this.filters.push({ kind: "is", col, value: val });
    return this;
  }

  not(col: string, op: string, val: unknown): this {
    this.filters.push({ kind: "not", col, op, value: val });
    return this;
  }

  like(col: string, pattern: string): this {
    this.filters.push({ kind: "like", col, pattern, caseInsensitive: false });
    return this;
  }

  ilike(col: string, pattern: string): this {
    this.filters.push({ kind: "like", col, pattern, caseInsensitive: true });
    return this;
  }

  or(filterExpr: string): this {
    this.filters.push({ kind: "or", expr: filterExpr });
    return this;
  }

  order(col: string, options?: { ascending?: boolean; nullsFirst?: boolean }): this {
    this.orders.push({
      col,
      ascending: options?.ascending ?? true,
      nullsFirst: options?.nullsFirst,
    });
    return this;
  }

  limit(count: number): this {
    this.limitValue = Math.max(0, Math.floor(count));
    return this;
  }

  range(from: number, to: number): this {
    const start = Math.max(0, Math.floor(from));
    const end = Math.floor(to);
    if (end < start) {
      this.offsetValue = start;
      this.limitValue = 0;
    } else {
      this.offsetValue = start;
      this.limitValue = end - start + 1;
    }
    return this;
  }

  single(): LocalQueryBuilder<Row, Row | null> {
    this.singleMode = "single";
    return this as unknown as LocalQueryBuilder<Row, Row | null>;
  }

  maybeSingle(): LocalQueryBuilder<Row, Row | null> {
    this.singleMode = "maybeSingle";
    return this as unknown as LocalQueryBuilder<Row, Row | null>;
  }

  then<TResult1 = LocalQueryResult<Result>, TResult2 = never>(
    onfulfilled?: ((value: LocalQueryResult<Result>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (!this.cachedPromise) {
      this.cachedPromise = Promise.resolve(this.executeSync() as LocalQueryResult<Result>);
    }
    return this.cachedPromise.then(onfulfilled, onrejected);
  }

  private executeSync(): LocalQueryResult<unknown> {
    try {
      ensureDbSchemaReady(this.db);
      const safeTable = assertSafeIdentifier(this.table, "table");
      getTableMeta(safeTable);

      if (this.mode === "select") {
        return this.executeSelect(safeTable);
      }
      if (this.mode === "insert") {
        return this.executeInsert(safeTable);
      }
      if (this.mode === "upsert") {
        return this.executeUpsert(safeTable);
      }
      if (this.mode === "update") {
        return this.executeUpdate(safeTable);
      }
      return this.executeDelete(safeTable);
    } catch (err) {
      return {
        data: null,
        error: mapSqliteError(err),
      };
    }
  }

  private finalizeRows(
    table: string,
    rawRows: Array<Record<string, unknown>>,
    parsed: ParsedSelect,
  ): LocalQueryResult<unknown> {
    const meta = getTableMeta(table);
    const enriched = rawRows.map((raw) => {
      const decoded = deserializeRow(table, raw);
      const output: Record<string, unknown> = {};

      if (parsed.includeAllBase) {
        Object.assign(output, decoded);
      } else {
        for (const col of parsed.baseCols) {
          output[col] = decoded[col];
        }
      }

      for (const rel of parsed.relations) {
        const relDef = meta.relations[rel.key];
        const fkVal = decoded[relDef.localCol];
        if (rel.isCount) {
          if (fkVal === null || fkVal === undefined) {
            output[rel.key] = [{ count: 0 }];
          } else {
            const countRow = this.db
              .prepare(
                `SELECT count(*) AS count FROM "${relDef.targetTable}" WHERE "${relDef.targetCol}" = ?`,
              )
              .get(toSqlValue(relDef.targetTable, relDef.targetCol, fkVal)) as { count: number };
            output[rel.key] = [{ count: Number(countRow?.count ?? 0) }];
          }
          continue;
        }

        const relParsed = parseSelectExpression(this.db, relDef.targetTable, rel.cols);
        const relSqlCols = relParsed.includeAllBase
          ? "*"
          : relParsed.baseCols.map((c) => `"${c}"`).join(", ");

        if (fkVal === null || fkVal === undefined) {
          output[rel.key] = relDef.type === "many-to-one" ? null : [];
          continue;
        }

        const relRows = this.db
          .prepare(
            `SELECT ${relSqlCols || "*"} FROM "${relDef.targetTable}" WHERE "${relDef.targetCol}" = ?`,
          )
          .all(toSqlValue(relDef.targetTable, relDef.targetCol, fkVal)) as Array<
          Record<string, unknown>
        >;

        const decodedRel = relRows.map((r) => deserializeRow(relDef.targetTable, r));
        output[rel.key] = relDef.type === "many-to-one" ? (decodedRel[0] ?? null) : decodedRel;
      }

      return output;
    });

    if (this.singleMode === "single") {
      if (enriched.length !== 1) {
        return {
          data: null,
          error: {
            message: "JSON object requested, multiple (or no) rows returned",
            code: "PGRST116",
          },
        };
      }
      return { data: enriched[0], error: null };
    }

    if (this.singleMode === "maybeSingle") {
      if (enriched.length > 1) {
        return {
          data: null,
          error: {
            message: "JSON object requested, multiple (or no) rows returned",
            code: "PGRST116",
          },
        };
      }
      return { data: enriched[0] ?? null, error: null };
    }

    return { data: enriched, error: null };
  }

  private buildSelectColumnList(table: string, parsed: ParsedSelect): string {
    if (parsed.includeAllBase) {
      return "*";
    }
    const meta = getTableMeta(table);
    const needed = new Set<string>(parsed.baseCols);
    for (const rel of parsed.relations) {
      const def = meta.relations[rel.key];
      if (def) {
        needed.add(def.localCol);
      }
    }
    if (needed.size === 0) {
      return "*";
    }
    return Array.from(needed)
      .map((c) => `"${c}"`)
      .join(", ");
  }

  private executeSelect(table: string): LocalQueryResult<unknown> {
    const parsed = parseSelectExpression(this.db, table, this.selectExpr);
    const { sql: whereSql, params } = buildWhereClause(this.db, table, this.filters);

    let totalCount: number | null = null;
    if (this.countMode) {
      const countRow = this.db
        .prepare(`SELECT count(*) AS count FROM "${table}"${whereSql}`)
        .get(...params) as { count: number };
      totalCount = Number(countRow?.count ?? 0);
      if (this.headOnly) {
        return { data: null, error: null, count: totalCount };
      }
    }

    const colSql = this.buildSelectColumnList(table, parsed);
    let sql = `SELECT ${colSql} FROM "${table}"${whereSql}`;

    if (this.orders.length > 0) {
      const orderClauses = this.orders.map((o) => {
        const col = assertValidColumn(this.db, table, o.col);
        const dir = o.ascending ? "ASC" : "DESC";
        const nulls =
          o.nullsFirst === true ? " NULLS FIRST" : o.nullsFirst === false ? " NULLS LAST" : "";
        return `"${col}" ${dir}${nulls}`;
      });
      sql += ` ORDER BY ${orderClauses.join(", ")}`;
    }

    const execParams = [...params];
    if (this.limitValue !== null) {
      sql += " LIMIT ?";
      execParams.push(this.limitValue);
      if (this.offsetValue !== null) {
        sql += " OFFSET ?";
        execParams.push(this.offsetValue);
      }
    } else if (this.offsetValue !== null) {
      sql += " LIMIT -1 OFFSET ?";
      execParams.push(this.offsetValue);
    }

    const rows = this.db.prepare(sql).all(...execParams) as Array<Record<string, unknown>>;
    const res = this.finalizeRows(table, rows, parsed);
    if (this.countMode) {
      res.count = totalCount;
    }
    return res;
  }

  private normalizeInputRows(
    table: string,
  ): Array<{ row: Record<string, unknown>; hasExplicitId: boolean }> {
    const meta = getTableMeta(table);
    const inputArr = Array.isArray(this.writePayload) ? this.writePayload : [this.writePayload];
    return inputArr.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new QueryError("Insert/upsert payload must be an object", "PGRST102");
      }
      const rawObj = raw as Record<string, unknown>;
      const hasExplicitId =
        rawObj.id !== undefined && rawObj.id !== null && String(rawObj.id) !== "";
      const row = { ...rawObj };
      if (meta.autoUuidPk && !hasExplicitId) {
        row.id = crypto.randomUUID();
      }
      return { row, hasExplicitId };
    });
  }

  private executeInsert(table: string): LocalQueryResult<unknown> {
    const normalized = this.normalizeInputRows(table);
    if (normalized.length === 0) {
      return { data: this.wantReturnRows ? [] : null, error: null };
    }

    const parsed = this.wantReturnRows
      ? parseSelectExpression(this.db, table, this.selectExpr)
      : null;

    const insertedRaw = runInTransaction(this.db, () => {
      const out: Array<Record<string, unknown>> = [];
      for (const { row } of normalized) {
        const cols: string[] = [];
        const vals: SQLInputValue[] = [];
        for (const [key, val] of Object.entries(row)) {
          if (val === undefined) continue;
          const col = assertValidColumn(this.db, table, key);
          cols.push(col);
          vals.push(toSqlValue(table, col, val));
        }
        const colSql = cols.map((c) => `"${c}"`).join(", ");
        const phSql = cols.map(() => "?").join(", ");
        const sql =
          cols.length > 0
            ? `INSERT INTO "${table}" (${colSql}) VALUES (${phSql}) RETURNING *`
            : `INSERT INTO "${table}" DEFAULT VALUES RETURNING *`;
        const ret = this.db.prepare(sql).get(...vals) as Record<string, unknown>;
        if (ret) out.push(ret);
      }
      return out;
    });

    if (!this.wantReturnRows || !parsed) {
      return { data: null, error: null };
    }
    return this.finalizeRows(table, insertedRaw, parsed);
  }

  private executeUpsert(table: string): LocalQueryResult<unknown> {
    const normalized = this.normalizeInputRows(table);
    if (normalized.length === 0) {
      return { data: this.wantReturnRows ? [] : null, error: null };
    }

    const parsed = this.wantReturnRows
      ? parseSelectExpression(this.db, table, this.selectExpr)
      : null;

    const conflictCols = (
      this.upsertOptions.onConflict
        ? this.upsertOptions.onConflict
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : getTableMeta(table).defaultConflictCols
    ).map((c) => assertValidColumn(this.db, table, c));
    const conflictSet = new Set(conflictCols);

    const upsertedRaw = runInTransaction(this.db, () => {
      const out: Array<Record<string, unknown>> = [];
      for (const { row, hasExplicitId } of normalized) {
        const cols: string[] = [];
        const vals: SQLInputValue[] = [];
        for (const [key, val] of Object.entries(row)) {
          if (val === undefined) continue;
          const col = assertValidColumn(this.db, table, key);
          cols.push(col);
          vals.push(toSqlValue(table, col, val));
        }

        const colSql = cols.map((c) => `"${c}"`).join(", ");
        const phSql = cols.map(() => "?").join(", ");
        const conflictSql = conflictCols.map((c) => `"${c}"`).join(", ");

        const updateCols = cols.filter((c) => {
          if (conflictSet.has(c)) return false;
          if (c === "id" && !hasExplicitId) return false;
          return true;
        });

        let onConflictClause: string;
        if (this.upsertOptions.ignoreDuplicates || updateCols.length === 0) {
          onConflictClause = `ON CONFLICT (${conflictSql}) DO NOTHING`;
        } else {
          const setSql = updateCols.map((c) => `"${c}" = excluded."${c}"`).join(", ");
          onConflictClause = `ON CONFLICT (${conflictSql}) DO UPDATE SET ${setSql}`;
        }

        const sql = `INSERT INTO "${table}" (${colSql}) VALUES (${phSql}) ${onConflictClause} RETURNING *`;
        const ret = this.db.prepare(sql).get(...vals) as Record<string, unknown> | undefined;
        if (ret) {
          out.push(ret);
        }
      }
      return out;
    });

    if (!this.wantReturnRows || !parsed) {
      return { data: null, error: null };
    }
    return this.finalizeRows(table, upsertedRaw, parsed);
  }

  private executeUpdate(table: string): LocalQueryResult<unknown> {
    if (!this.writePayload || typeof this.writePayload !== "object" || Array.isArray(this.writePayload)) {
      throw new QueryError("Update payload must be an object", "PGRST102");
    }

    const patch = this.writePayload as Record<string, unknown>;
    const setClauses: string[] = [];
    const setParams: SQLInputValue[] = [];

    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined) continue;
      const col = assertValidColumn(this.db, table, key);
      setClauses.push(`"${col}" = ?`);
      setParams.push(toSqlValue(table, col, val));
    }

    if (setClauses.length === 0) {
      return { data: this.wantReturnRows ? [] : null, error: null };
    }

    const { sql: whereSql, params: whereParams } = buildWhereClause(this.db, table, this.filters);
    const parsed = this.wantReturnRows
      ? parseSelectExpression(this.db, table, this.selectExpr)
      : null;

    const updatedRaw = runInTransaction(this.db, () => {
      const sql = `UPDATE "${table}" SET ${setClauses.join(", ")}${whereSql} RETURNING *`;
      return this.db.prepare(sql).all(...setParams, ...whereParams) as Array<
        Record<string, unknown>
      >;
    });

    if (!this.wantReturnRows || !parsed) {
      return { data: null, error: null };
    }
    return this.finalizeRows(table, updatedRaw, parsed);
  }

  private executeDelete(table: string): LocalQueryResult<unknown> {
    const { sql: whereSql, params: whereParams } = buildWhereClause(this.db, table, this.filters);
    const parsed = this.wantReturnRows
      ? parseSelectExpression(this.db, table, this.selectExpr)
      : null;

    const deletedRaw = runInTransaction(this.db, () => {
      const sql = `DELETE FROM "${table}"${whereSql} RETURNING *`;
      return this.db.prepare(sql).all(...whereParams) as Array<Record<string, unknown>>;
    });

    if (!this.wantReturnRows || !parsed) {
      return { data: null, error: null };
    }
    return this.finalizeRows(table, deletedRaw, parsed);
  }
}

export interface LocalQueryClient {
  from: <Row = Record<string, unknown>>(table: string) => LocalQueryBuilder<Row, Row[]>;
}

/**
 * Creates a PostgREST-compatible query client backed synchronously by node:sqlite DatabaseSync.
 */
export function createLocalQueryClient(db: DatabaseSync): LocalQueryClient {
  ensureDbSchemaReady(db);
  return {
    from<Row = Record<string, unknown>>(table: string) {
      return new LocalQueryBuilder<Row, Row[]>(db, table);
    },
  };
}

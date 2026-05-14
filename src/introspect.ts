import type { PoolClient } from "pg";
import type { DatabaseEntry } from "./config.js";

export interface ColumnInfo {
  schema: string;
  table: string;
  name: string;
  ordinal: number;
  dataType: string;
  udtName: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  description: string | null;
}

export interface TableInfo {
  schema: string;
  name: string;
  kind: "table" | "view" | "matview";
  description: string | null;
  rowEstimate: number | null;
}

export interface ForeignKeyEdge {
  constraintName: string;
  fromSchema: string;
  fromTable: string;
  fromColumns: string[];
  toSchema: string;
  toTable: string;
  toColumns: string[];
}

export interface DatabaseSnapshot {
  tables: TableInfo[];
  columns: ColumnInfo[];
  foreignKeys: ForeignKeyEdge[];
}

const SYSTEM_SCHEMAS = new Set([
  "pg_catalog",
  "information_schema",
  "pg_toast",
]);

export async function introspectDatabase(
  client: PoolClient,
  entry: DatabaseEntry,
): Promise<DatabaseSnapshot> {
  const allowlist = entry.schemaAllowlist;
  const blocklist = new Set(entry.schemaBlocklist ?? []);

  const tables = await fetchTables(client);
  const filteredTables = tables.filter((t) => {
    if (SYSTEM_SCHEMAS.has(t.schema)) return false;
    if (blocklist.has(t.schema)) return false;
    if (allowlist && !allowlist.includes(t.schema)) return false;
    return true;
  });
  const allowedSchemas = new Set(filteredTables.map((t) => t.schema));
  const columns = (await fetchColumns(client)).filter(
    (c) => allowedSchemas.has(c.schema),
  );
  const foreignKeys = (await fetchForeignKeys(client)).filter(
    (fk) =>
      allowedSchemas.has(fk.fromSchema) && allowedSchemas.has(fk.toSchema),
  );
  return { tables: filteredTables, columns, foreignKeys };
}

async function fetchTables(client: PoolClient): Promise<TableInfo[]> {
  const sql = `
    SELECT
      n.nspname AS schema,
      c.relname AS name,
      CASE c.relkind
        WHEN 'r' THEN 'table'
        WHEN 'p' THEN 'table'
        WHEN 'v' THEN 'view'
        WHEN 'm' THEN 'matview'
      END AS kind,
      obj_description(c.oid, 'pg_class') AS description,
      CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint ELSE NULL END AS row_estimate
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m')
      AND n.nspname NOT LIKE 'pg_temp_%'
      AND n.nspname NOT LIKE 'pg_toast_temp_%'
    ORDER BY n.nspname, c.relname
  `;
  const { rows } = await client.query<{
    schema: string;
    name: string;
    kind: TableInfo["kind"];
    description: string | null;
    row_estimate: string | null;
  }>(sql);
  return rows.map((r) => ({
    schema: r.schema,
    name: r.name,
    kind: r.kind,
    description: r.description,
    rowEstimate: r.row_estimate ? Number(r.row_estimate) : null,
  }));
}

async function fetchColumns(client: PoolClient): Promise<ColumnInfo[]> {
  const sql = `
    SELECT
      n.nspname AS schema,
      c.relname AS table,
      a.attname AS name,
      a.attnum AS ordinal,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
      t.typname AS udt_name,
      NOT a.attnotnull AS nullable,
      COALESCE(
        (
          SELECT true
          FROM pg_index i
          WHERE i.indrelid = c.oid
            AND i.indisprimary
            AND a.attnum = ANY(i.indkey)
          LIMIT 1
        ),
        false
      ) AS is_primary_key,
      col_description(c.oid, a.attnum) AS description
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    WHERE a.attnum > 0
      AND NOT a.attisdropped
      AND c.relkind IN ('r','p','v','m')
    ORDER BY n.nspname, c.relname, a.attnum
  `;
  const { rows } = await client.query<{
    schema: string;
    table: string;
    name: string;
    ordinal: number;
    data_type: string;
    udt_name: string;
    nullable: boolean;
    is_primary_key: boolean;
    description: string | null;
  }>(sql);
  return rows.map((r) => ({
    schema: r.schema,
    table: r.table,
    name: r.name,
    ordinal: r.ordinal,
    dataType: r.data_type,
    udtName: r.udt_name,
    nullable: r.nullable,
    isPrimaryKey: r.is_primary_key,
    description: r.description,
  }));
}

async function fetchForeignKeys(
  client: PoolClient,
): Promise<ForeignKeyEdge[]> {
  const sql = `
    SELECT
      con.conname AS constraint_name,
      ns_from.nspname AS from_schema,
      cls_from.relname AS from_table,
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a
          ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      )::text[] AS from_columns,
      ns_to.nspname AS to_schema,
      cls_to.relname AS to_table,
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a
          ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      )::text[] AS to_columns
    FROM pg_constraint con
    JOIN pg_class cls_from ON cls_from.oid = con.conrelid
    JOIN pg_namespace ns_from ON ns_from.oid = cls_from.relnamespace
    JOIN pg_class cls_to ON cls_to.oid = con.confrelid
    JOIN pg_namespace ns_to ON ns_to.oid = cls_to.relnamespace
    WHERE con.contype = 'f'
    ORDER BY ns_from.nspname, cls_from.relname, con.conname
  `;
  const { rows } = await client.query<{
    constraint_name: string;
    from_schema: string;
    from_table: string;
    from_columns: string[];
    to_schema: string;
    to_table: string;
    to_columns: string[];
  }>(sql);
  return rows.map((r) => ({
    constraintName: r.constraint_name,
    fromSchema: r.from_schema,
    fromTable: r.from_table,
    fromColumns: normalizeStringArray(r.from_columns),
    toSchema: r.to_schema,
    toTable: r.to_table,
    toColumns: normalizeStringArray(r.to_columns),
  }));
}

export function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "{}") return [];
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parsePgArrayLiteral(trimmed);
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map((v) => String(v));
  } catch {
    // fall through
  }
  return [trimmed];
}

function parsePgArrayLiteral(literal: string): string[] {
  const inner = literal.slice(1, -1);
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < inner.length) {
      current += inner[i + 1];
      i += 2;
      continue;
    }
    if (ch === "," && !inQuotes) {
      out.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.length > 0 || inner.endsWith(",")) out.push(current);
  return out.map((v) => v.trim()).filter((v) => v.length > 0);
}

export function summarizeTable(
  database: string,
  table: TableInfo,
  columns: ColumnInfo[],
  outgoingFks: ForeignKeyEdge[],
): string {
  const cols = columns
    .filter((c) => c.schema === table.schema && c.table === table.name)
    .sort((a, b) => a.ordinal - b.ordinal);
  const pkCols = cols.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const colLine = cols
    .slice(0, 40)
    .map((c) => `${c.name}:${c.dataType}${c.nullable ? "?" : ""}`)
    .join(", ");
  const fkLine = outgoingFks
    .filter((fk) => fk.fromSchema === table.schema && fk.fromTable === table.name)
    .map((fk) => {
      const from = normalizeStringArray(fk.fromColumns).join(",");
      const to = normalizeStringArray(fk.toColumns).join(",");
      return `${from}->${fk.toSchema}.${fk.toTable}(${to})`;
    })
    .join("; ");
  const parts: string[] = [
    `db=${database}`,
    `name=${table.schema}.${table.name}`,
    `kind=${table.kind}`,
  ];
  if (table.description) parts.push(`description=${table.description}`);
  if (pkCols.length > 0) parts.push(`pk=${pkCols.join(",")}`);
  if (colLine) parts.push(`columns=${colLine}`);
  if (fkLine) parts.push(`fks=${fkLine}`);
  return parts.join(" | ");
}

export function summarizeDatabase(
  database: string,
  description: string | undefined,
  snapshot: DatabaseSnapshot,
): string {
  const schemas = [...new Set(snapshot.tables.map((t) => t.schema))].sort();
  const topTables = snapshot.tables
    .slice()
    .sort((a, b) => (b.rowEstimate ?? 0) - (a.rowEstimate ?? 0))
    .slice(0, 30)
    .map((t) => `${t.schema}.${t.name}`);
  const themes = snapshot.tables
    .map((t) => t.description)
    .filter((d): d is string => Boolean(d))
    .slice(0, 12);
  const parts = [
    `database=${database}`,
    description ? `purpose=${description}` : "",
    `schemas=${schemas.join(",")}`,
    `tables=${topTables.join(",")}`,
    themes.length > 0 ? `themes=${themes.join(" ; ")}` : "",
  ].filter(Boolean);
  return parts.join(" | ");
}

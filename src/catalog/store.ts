import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import {
  type ColumnInfo,
  type DatabaseSnapshot,
  type ForeignKeyEdge,
  type TableInfo,
  normalizeStringArray,
} from "../introspect.js";

export type EmbeddingKind = "database" | "table";

export interface EmbeddingRow {
  id: string;
  kind: EmbeddingKind;
  database: string;
  schema: string | null;
  table: string | null;
  text: string;
  vector: Float32Array;
}

export interface CatalogMeta {
  version: number;
  embeddingModelId: string | null;
  embeddingDim: number | null;
  builtAt: string | null;
}

export interface DatabaseRow {
  name: string;
  description: string | null;
  builtAt: string;
}

export class CatalogStore {
  private readonly db: Database.Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE IF NOT EXISTS databases (
        name TEXT PRIMARY KEY,
        description TEXT,
        built_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tables (
        database TEXT NOT NULL,
        schema TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        description TEXT,
        row_estimate INTEGER,
        PRIMARY KEY (database, schema, name)
      );
      CREATE TABLE IF NOT EXISTS columns (
        database TEXT NOT NULL,
        schema TEXT NOT NULL,
        "table" TEXT NOT NULL,
        name TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        data_type TEXT NOT NULL,
        udt_name TEXT NOT NULL,
        nullable INTEGER NOT NULL,
        is_primary_key INTEGER NOT NULL,
        description TEXT,
        PRIMARY KEY (database, schema, "table", name)
      );
      CREATE TABLE IF NOT EXISTS foreign_keys (
        database TEXT NOT NULL,
        constraint_name TEXT NOT NULL,
        from_schema TEXT NOT NULL,
        from_table TEXT NOT NULL,
        from_columns TEXT NOT NULL,
        to_schema TEXT NOT NULL,
        to_table TEXT NOT NULL,
        to_columns TEXT NOT NULL,
        PRIMARY KEY (database, from_schema, from_table, constraint_name)
      );
      CREATE TABLE IF NOT EXISTS embeddings (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        database TEXT NOT NULL,
        schema TEXT,
        "table" TEXT,
        text TEXT NOT NULL,
        vector BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS embeddings_kind_database
        ON embeddings (kind, database);
    `);
    if (!this.getMeta("version")) {
      this.setMeta("version", "1");
    }
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare<[string], { value: string }>(
        "SELECT value FROM meta WHERE key = ?",
      )
      .get(key);
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  meta(): CatalogMeta {
    return {
      version: Number(this.getMeta("version") ?? "1"),
      embeddingModelId: this.getMeta("embedding_model_id"),
      embeddingDim: this.getMeta("embedding_dim")
        ? Number(this.getMeta("embedding_dim"))
        : null,
      builtAt: this.getMeta("built_at"),
    };
  }

  replaceDatabaseSnapshot(
    database: string,
    description: string | null,
    snapshot: DatabaseSnapshot,
  ): void {
    const builtAt = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM tables WHERE database = ?")
        .run(database);
      this.db
        .prepare("DELETE FROM columns WHERE database = ?")
        .run(database);
      this.db
        .prepare("DELETE FROM foreign_keys WHERE database = ?")
        .run(database);
      this.db
        .prepare(
          "INSERT INTO databases(name, description, built_at) VALUES(?, ?, ?) ON CONFLICT(name) DO UPDATE SET description = excluded.description, built_at = excluded.built_at",
        )
        .run(database, description, builtAt);
      const insertTable = this.db.prepare(
        "INSERT INTO tables(database, schema, name, kind, description, row_estimate) VALUES(?, ?, ?, ?, ?, ?)",
      );
      for (const t of snapshot.tables) {
        insertTable.run(
          database,
          t.schema,
          t.name,
          t.kind,
          t.description,
          t.rowEstimate,
        );
      }
      const insertColumn = this.db.prepare(
        'INSERT INTO columns(database, schema, "table", name, ordinal, data_type, udt_name, nullable, is_primary_key, description) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const c of snapshot.columns) {
        insertColumn.run(
          database,
          c.schema,
          c.table,
          c.name,
          c.ordinal,
          c.dataType,
          c.udtName,
          c.nullable ? 1 : 0,
          c.isPrimaryKey ? 1 : 0,
          c.description,
        );
      }
      const insertFk = this.db.prepare(
        "INSERT INTO foreign_keys(database, constraint_name, from_schema, from_table, from_columns, to_schema, to_table, to_columns) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const fk of snapshot.foreignKeys) {
        insertFk.run(
          database,
          fk.constraintName,
          fk.fromSchema,
          fk.fromTable,
          JSON.stringify(normalizeStringArray(fk.fromColumns)),
          fk.toSchema,
          fk.toTable,
          JSON.stringify(normalizeStringArray(fk.toColumns)),
        );
      }
    });
    tx();
    this.setMeta("built_at", builtAt);
  }

  replaceEmbeddings(database: string, rows: EmbeddingRow[]): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM embeddings WHERE database = ?")
        .run(database);
      const insert = this.db.prepare(
        'INSERT INTO embeddings(id, kind, database, schema, "table", text, vector) VALUES(?, ?, ?, ?, ?, ?, ?)',
      );
      for (const r of rows) {
        insert.run(
          r.id,
          r.kind,
          r.database,
          r.schema,
          r.table,
          r.text,
          Buffer.from(
            r.vector.buffer,
            r.vector.byteOffset,
            r.vector.byteLength,
          ),
        );
      }
    });
    tx();
  }

  setEmbeddingModel(modelId: string, dim: number): void {
    this.setMeta("embedding_model_id", modelId);
    this.setMeta("embedding_dim", String(dim));
  }

  listDatabases(): DatabaseRow[] {
    return this.db
      .prepare<[], DatabaseRow>(
        "SELECT name, description, built_at AS builtAt FROM databases ORDER BY name",
      )
      .all();
  }

  listTables(database: string): TableInfo[] {
    return this.db
      .prepare<[string], {
        schema: string;
        name: string;
        kind: TableInfo["kind"];
        description: string | null;
        row_estimate: number | null;
      }>(
        "SELECT schema, name, kind, description, row_estimate FROM tables WHERE database = ? ORDER BY schema, name",
      )
      .all(database)
      .map((r) => ({
        schema: r.schema,
        name: r.name,
        kind: r.kind,
        description: r.description,
        rowEstimate: r.row_estimate,
      }));
  }

  getTableOverview(
    database: string,
    schema: string,
    name: string,
  ):
    | {
        table: TableInfo;
        columns: ColumnInfo[];
        outgoing: ForeignKeyEdge[];
        incoming: ForeignKeyEdge[];
      }
    | null {
    const tableRow = this.db
      .prepare<[string, string, string], {
        schema: string;
        name: string;
        kind: TableInfo["kind"];
        description: string | null;
        row_estimate: number | null;
      }>(
        "SELECT schema, name, kind, description, row_estimate FROM tables WHERE database = ? AND schema = ? AND name = ?",
      )
      .get(database, schema, name);
    if (!tableRow) return null;
    const columns = this.db
      .prepare<[string, string, string], {
        schema: string;
        table: string;
        name: string;
        ordinal: number;
        data_type: string;
        udt_name: string;
        nullable: number;
        is_primary_key: number;
        description: string | null;
      }>(
        'SELECT schema, "table" AS "table", name, ordinal, data_type, udt_name, nullable, is_primary_key, description FROM columns WHERE database = ? AND schema = ? AND "table" = ? ORDER BY ordinal',
      )
      .all(database, schema, name)
      .map((c) => ({
        schema: c.schema,
        table: c.table,
        name: c.name,
        ordinal: c.ordinal,
        dataType: c.data_type,
        udtName: c.udt_name,
        nullable: Boolean(c.nullable),
        isPrimaryKey: Boolean(c.is_primary_key),
        description: c.description,
      }));
    const outgoing = this.fetchForeignKeys(database, {
      column: "from",
      schema,
      name,
    });
    const incoming = this.fetchForeignKeys(database, {
      column: "to",
      schema,
      name,
    });
    return {
      table: {
        schema: tableRow.schema,
        name: tableRow.name,
        kind: tableRow.kind,
        description: tableRow.description,
        rowEstimate: tableRow.row_estimate,
      },
      columns,
      outgoing,
      incoming,
    };
  }

  listForeignKeys(database: string): ForeignKeyEdge[] {
    return this.db
      .prepare<[string], {
        constraint_name: string;
        from_schema: string;
        from_table: string;
        from_columns: string;
        to_schema: string;
        to_table: string;
        to_columns: string;
      }>(
        "SELECT constraint_name, from_schema, from_table, from_columns, to_schema, to_table, to_columns FROM foreign_keys WHERE database = ?",
      )
      .all(database)
      .map((r) => ({
        constraintName: r.constraint_name,
        fromSchema: r.from_schema,
        fromTable: r.from_table,
        fromColumns: parseStoredArray(r.from_columns),
        toSchema: r.to_schema,
        toTable: r.to_table,
        toColumns: parseStoredArray(r.to_columns),
      }));
  }

  private fetchForeignKeys(
    database: string,
    target: { column: "from" | "to"; schema: string; name: string },
  ): ForeignKeyEdge[] {
    const schemaCol = target.column === "from" ? "from_schema" : "to_schema";
    const tableCol = target.column === "from" ? "from_table" : "to_table";
    return this.db
      .prepare<[string, string, string], {
        constraint_name: string;
        from_schema: string;
        from_table: string;
        from_columns: string;
        to_schema: string;
        to_table: string;
        to_columns: string;
      }>(
        `SELECT constraint_name, from_schema, from_table, from_columns, to_schema, to_table, to_columns FROM foreign_keys WHERE database = ? AND ${schemaCol} = ? AND ${tableCol} = ?`,
      )
      .all(database, target.schema, target.name)
      .map((r) => ({
        constraintName: r.constraint_name,
        fromSchema: r.from_schema,
        fromTable: r.from_table,
        fromColumns: parseStoredArray(r.from_columns),
        toSchema: r.to_schema,
        toTable: r.to_table,
        toColumns: parseStoredArray(r.to_columns),
      }));
  }

  loadEmbeddings(kind: EmbeddingKind, database?: string): EmbeddingRow[] {
    const sql = database
      ? 'SELECT id, kind, database, schema, "table", text, vector FROM embeddings WHERE kind = ? AND database = ?'
      : 'SELECT id, kind, database, schema, "table", text, vector FROM embeddings WHERE kind = ?';
    const params = database ? [kind, database] : [kind];
    const rows = this.db
      .prepare<unknown[], {
        id: string;
        kind: EmbeddingKind;
        database: string;
        schema: string | null;
        table: string | null;
        text: string;
        vector: Buffer;
      }>(sql)
      .all(...params);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      database: r.database,
      schema: r.schema,
      table: r.table,
      text: r.text,
      vector: bufferToFloat32(r.vector),
    }));
  }

  pruneDatabasesNotIn(allowed: string[]): void {
    if (allowed.length === 0) return;
    const placeholders = allowed.map(() => "?").join(",");
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM databases WHERE name NOT IN (${placeholders})`)
        .run(...allowed);
      this.db
        .prepare(`DELETE FROM tables WHERE database NOT IN (${placeholders})`)
        .run(...allowed);
      this.db
        .prepare(`DELETE FROM columns WHERE database NOT IN (${placeholders})`)
        .run(...allowed);
      this.db
        .prepare(
          `DELETE FROM foreign_keys WHERE database NOT IN (${placeholders})`,
        )
        .run(...allowed);
      this.db
        .prepare(
          `DELETE FROM embeddings WHERE database NOT IN (${placeholders})`,
        )
        .run(...allowed);
    });
    tx();
  }
}

function bufferToFloat32(buf: Buffer): Float32Array {
  return new Float32Array(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  );
}

function parseStoredArray(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === "") return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((v) => String(v));
  } catch {
    // not JSON; try Postgres array literal or comma-separated text
  }
  return normalizeStringArray(raw);
}

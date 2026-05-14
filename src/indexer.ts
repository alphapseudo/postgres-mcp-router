import type { ServerConfig } from "./config.js";
import type { CatalogStore, EmbeddingRow } from "./catalog/store.js";
import type { EmbeddingPipeline } from "./embed/pipeline.js";
import {
  type DatabaseSnapshot,
  introspectDatabase,
  summarizeDatabase,
  summarizeTable,
} from "./introspect.js";
import type { PoolRegistry } from "./pools.js";

export interface IndexResult {
  database: string;
  tables: number;
  columns: number;
  foreignKeys: number;
  embeddings: number;
  durationMs: number;
}

export class Indexer {
  constructor(
    private readonly pools: PoolRegistry,
    private readonly catalog: CatalogStore,
    private readonly embeddings: EmbeddingPipeline,
    private readonly config: ServerConfig,
  ) {}

  async indexAll(databases?: string[]): Promise<IndexResult[]> {
    await this.embeddings.load();
    const targets = databases ?? this.pools.names();
    const results: IndexResult[] = [];
    for (const name of targets) {
      results.push(await this.indexOne(name));
    }
    this.catalog.pruneDatabasesNotIn(this.pools.names());
    if (this.embeddings.dimension > 0) {
      this.catalog.setEmbeddingModel(
        this.embeddings.model,
        this.embeddings.dimension,
      );
    }
    return results;
  }

  async indexOne(name: string): Promise<IndexResult> {
    const started = Date.now();
    const named = this.pools.get(name);
    const snapshot = await this.pools.withReadOnly(name, (client) =>
      introspectDatabase(client, named.entry),
    );
    this.catalog.replaceDatabaseSnapshot(
      name,
      named.entry.description ?? null,
      snapshot,
    );
    const embeddingRows = await this.buildEmbeddings(name, snapshot);
    this.catalog.replaceEmbeddings(name, embeddingRows);
    return {
      database: name,
      tables: snapshot.tables.length,
      columns: snapshot.columns.length,
      foreignKeys: snapshot.foreignKeys.length,
      embeddings: embeddingRows.length,
      durationMs: Date.now() - started,
    };
  }

  private async buildEmbeddings(
    name: string,
    snapshot: DatabaseSnapshot,
  ): Promise<EmbeddingRow[]> {
    const rows: EmbeddingRow[] = [];
    const named = this.pools.get(name);
    const dbSummary = summarizeDatabase(
      name,
      named.entry.description,
      snapshot,
    );
    const dbVector = await this.embeddings.embed(dbSummary);
    rows.push({
      id: `db:${name}`,
      kind: "database",
      database: name,
      schema: null,
      table: null,
      text: dbSummary,
      vector: dbVector,
    });
    for (const table of snapshot.tables) {
      const text = summarizeTable(
        name,
        table,
        snapshot.columns,
        snapshot.foreignKeys,
      );
      const vector = await this.embeddings.embed(text);
      rows.push({
        id: `tbl:${name}:${table.schema}.${table.name}`,
        kind: "table",
        database: name,
        schema: table.schema,
        table: table.name,
        text,
        vector,
      });
    }
    return rows;
  }
}

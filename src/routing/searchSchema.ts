import type { CatalogStore } from "../catalog/store.js";
import { cosineSimilarity, type EmbeddingPipeline } from "../embed/pipeline.js";

export interface SchemaSearchResult {
  database: string;
  schema: string;
  table: string;
  score: number;
  text: string;
}

export class SchemaSearcher {
  constructor(
    private readonly catalog: CatalogStore,
    private readonly embeddings: EmbeddingPipeline,
  ) {}

  async search(
    query: string,
    options: { topK?: number; database?: string } = {},
  ): Promise<SchemaSearchResult[]> {
    const topK = options.topK ?? 10;
    const queryVec = await this.embeddings.embed(query);
    const rows = this.catalog.loadEmbeddings("table", options.database);
    const scored = rows
      .filter((r) => r.schema && r.table)
      .map((r) => ({
        database: r.database,
        schema: r.schema as string,
        table: r.table as string,
        score: cosineSimilarity(queryVec, r.vector),
        text: r.text,
      }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

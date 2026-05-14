import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CatalogStore, type EmbeddingRow } from "../src/catalog/store.js";
import { SchemaRouter } from "../src/routing/router.js";
import type { ServerConfig } from "../src/config.js";
import type { EmbeddingPipeline } from "../src/embed/pipeline.js";

class StaticEmbeddings {
  constructor(private readonly mapping: Record<string, Float32Array>) {}
  readonly model = "test-model";
  readonly dimension = 3;
  async load(): Promise<void> {}
  async embed(text: string): Promise<Float32Array> {
    const direct = this.mapping[text];
    if (direct) return direct;
    return new Float32Array([0, 0, 0]);
  }
  async embedMany(texts: string[]): Promise<Float32Array[]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }
}

function tempCatalog(): CatalogStore {
  const dir = mkdtempSync(join(tmpdir(), "pgmcp-"));
  return new CatalogStore(join(dir, "catalog.sqlite"));
}

function makeRow(partial: Partial<EmbeddingRow> & { id: string; database: string; vector: Float32Array; text: string; kind: EmbeddingRow["kind"] }): EmbeddingRow {
  return {
    schema: null,
    table: null,
    ...partial,
  };
}

const baseConfig: ServerConfig = {
  databases: { sales: { url: "x" }, crm: { url: "y" } },
  catalogPath: ":memory:",
  embeddingModelId: "test",
  statementTimeoutMs: 1000,
  maxRows: 100,
  routing: { minMargin: 0.05, minAbsolute: 0.1, topKCandidates: 5 },
  autoIndexOnStart: false,
};

describe("SchemaRouter", () => {
  it("selects an unambiguous database when margin and absolute thresholds pass", async () => {
    const catalog = tempCatalog();
    catalog.replaceEmbeddings("sales", [
      makeRow({
        id: "db:sales",
        database: "sales",
        kind: "database",
        text: "sales",
        vector: new Float32Array([1, 0, 0]),
      }),
      makeRow({
        id: "tbl:sales:public.orders",
        database: "sales",
        kind: "table",
        schema: "public",
        table: "orders",
        text: "orders",
        vector: new Float32Array([1, 0, 0]),
      }),
    ]);
    catalog.replaceEmbeddings("crm", [
      makeRow({
        id: "db:crm",
        database: "crm",
        kind: "database",
        text: "crm",
        vector: new Float32Array([0, 1, 0]),
      }),
      makeRow({
        id: "tbl:crm:public.customers",
        database: "crm",
        kind: "table",
        schema: "public",
        table: "customers",
        text: "customers",
        vector: new Float32Array([0, 1, 0]),
      }),
    ]);
    const embeddings = new StaticEmbeddings({
      "show me recent orders": new Float32Array([1, 0, 0]),
    }) as unknown as EmbeddingPipeline;
    const router = new SchemaRouter(catalog, embeddings, baseConfig);
    const decision = await router.routeIntent("show me recent orders");
    expect(decision.reason).toBe("selected");
    expect(decision.selected?.database).toBe("sales");
    catalog.close();
  });

  it("returns ambiguous when margins are too small", async () => {
    const catalog = tempCatalog();
    catalog.replaceEmbeddings("sales", [
      makeRow({
        id: "db:sales",
        database: "sales",
        kind: "database",
        text: "sales",
        vector: new Float32Array([1, 1, 0]),
      }),
    ]);
    catalog.replaceEmbeddings("crm", [
      makeRow({
        id: "db:crm",
        database: "crm",
        kind: "database",
        text: "crm",
        vector: new Float32Array([1, 1, 0]),
      }),
    ]);
    const embeddings = new StaticEmbeddings({
      "anything": new Float32Array([1, 1, 0]),
    }) as unknown as EmbeddingPipeline;
    const router = new SchemaRouter(catalog, embeddings, {
      ...baseConfig,
      routing: { ...baseConfig.routing, minMargin: 0.5 },
    });
    const decision = await router.routeIntent("anything");
    expect(decision.reason).toBe("ambiguous");
    expect(decision.selected).toBeNull();
    expect(decision.candidates.length).toBe(2);
    catalog.close();
  });

  it("returns below_threshold when top score is too weak", async () => {
    const catalog = tempCatalog();
    catalog.replaceEmbeddings("sales", [
      makeRow({
        id: "db:sales",
        database: "sales",
        kind: "database",
        text: "sales",
        vector: new Float32Array([1, 0, 0]),
      }),
    ]);
    const embeddings = new StaticEmbeddings({
      "weak": new Float32Array([0.05, 0.05, 1]),
    }) as unknown as EmbeddingPipeline;
    const router = new SchemaRouter(catalog, embeddings, {
      ...baseConfig,
      routing: { ...baseConfig.routing, minAbsolute: 0.9 },
    });
    const decision = await router.routeIntent("weak");
    expect(decision.reason).toBe("below_threshold");
    expect(decision.selected).toBeNull();
    catalog.close();
  });
});

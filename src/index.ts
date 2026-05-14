#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CatalogStore } from "./catalog/store.js";
import { loadConfig } from "./config.js";
import { EmbeddingPipeline } from "./embed/pipeline.js";
import { Indexer } from "./indexer.js";
import { PoolRegistry } from "./pools.js";
import { SchemaRouter } from "./routing/router.js";
import { SchemaSearcher } from "./routing/searchSchema.js";
import { buildServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pools = new PoolRegistry(config);
  const catalog = new CatalogStore(config.catalogPath);
  const embeddings = new EmbeddingPipeline(config.embeddingModelId);
  const indexer = new Indexer(pools, catalog, embeddings, config);
  const router = new SchemaRouter(catalog, embeddings, config);
  const searcher = new SchemaSearcher(catalog, embeddings);

  if (config.autoIndexOnStart) {
    runInitialIndex(indexer, pools.names()).catch((err) => {
      console.error("[indexer] initial index failed:", err);
    });
  }

  const server = buildServer({
    config,
    pools,
    catalog,
    embeddings,
    indexer,
    router,
    searcher,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // ignore
    }
    try {
      catalog.close();
    } catch {
      // ignore
    }
    try {
      await pools.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function runInitialIndex(
  indexer: Indexer,
  databases: string[],
): Promise<void> {
  console.error(
    `[indexer] starting catalog refresh for ${databases.length} database(s)`,
  );
  const results = await indexer.indexAll(databases);
  for (const r of results) {
    console.error(
      `[indexer] ${r.database}: ${r.tables} tables, ${r.columns} columns, ${r.foreignKeys} fks, ${r.embeddings} embeddings (${r.durationMs}ms)`,
    );
  }
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});

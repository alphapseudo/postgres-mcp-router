import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import type { CatalogStore } from "./catalog/store.js";
import type { EmbeddingPipeline } from "./embed/pipeline.js";
import type { Indexer } from "./indexer.js";
import { type PoolRegistry, assertReadOnlySql } from "./pools.js";
import type { SchemaRouter } from "./routing/router.js";
import type { SchemaSearcher } from "./routing/searchSchema.js";

export interface BuildServerOptions {
  config: ServerConfig;
  pools: PoolRegistry;
  catalog: CatalogStore;
  embeddings: EmbeddingPipeline;
  indexer: Indexer;
  router: SchemaRouter;
  searcher: SchemaSearcher;
}

export function buildServer(opts: BuildServerOptions): McpServer {
  const {
    config,
    pools,
    catalog,
    embeddings,
    indexer,
    router,
    searcher,
  } = opts;

  const server = new McpServer(
    { name: "postgres-mcp", version: "0.1.0" },
    {
      capabilities: { tools: {}, resources: {} },
      instructions:
        "Read-only PostgreSQL MCP. Workflow: call match_databases with a natural-language intent → pick a database → search_schema(database, query) → run query(database, sql). All SQL is executed in a READ ONLY transaction against exactly one database; cross-database joins are not supported.",
    },
  );

  registerTools(server, {
    config,
    pools,
    catalog,
    embeddings,
    indexer,
    router,
    searcher,
  });
  registerResources(server, { catalog, pools });

  return server;
}

function registerTools(
  server: McpServer,
  ctx: BuildServerOptions,
): void {
  const dbNames = ctx.pools.names();

  server.registerTool(
    "list_databases",
    {
      title: "List configured databases",
      description:
        "List the logical PostgreSQL databases the server can route to, with descriptions and catalog status.",
      inputSchema: {},
    },
    async () => {
      const meta = ctx.catalog.meta();
      const indexed = new Set(
        ctx.catalog.listDatabases().map((d) => d.name),
      );
      const databases = ctx.pools.list().map((p) => ({
        name: p.name,
        description: p.entry.description ?? null,
        indexed: indexed.has(p.name),
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                databases,
                catalog: meta,
                routing: ctx.config.routing,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "match_databases",
    {
      title: "Route natural-language intent to logical databases",
      description:
        "Score the configured logical databases against a natural-language intent using local embeddings over the database rollup and table summaries. Returns ranked candidates and routing evidence; the host should pick the database name to use with `query`.",
      inputSchema: {
        intent: z
          .string()
          .min(1)
          .describe("Natural-language description of what you want to query."),
        topK: z
          .number()
          .int()
          .positive()
          .max(20)
          .optional()
          .describe("Number of candidates to return (default from config)."),
        restrictTo: z
          .array(z.enum(dbNames as [string, ...string[]]))
          .optional()
          .describe("Optional whitelist of logical databases to score."),
      },
    },
    async ({ intent, topK, restrictTo }) => {
      const decision = await ctx.router.routeIntent(intent, {
        topK,
        restrictTo,
      });
      return {
        content: [
          { type: "text", text: JSON.stringify(decision, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "search_schema",
    {
      title: "Semantic schema search within a database",
      description:
        "Find tables most semantically relevant to a query within a single logical database. Use after `match_databases` to scope embedding search.",
      inputSchema: {
        database: z
          .enum(dbNames as [string, ...string[]])
          .describe("Logical database to search within."),
        query: z.string().min(1).describe("Natural-language description."),
        topK: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ database, query, topK }) => {
      const results = await ctx.searcher.search(query, {
        database,
        topK,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ database, results }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    "describe_table",
    {
      title: "Describe a table from the catalog",
      description:
        "Return columns, primary key, and foreign-key edges (within the same database) for one table from the cached catalog.",
      inputSchema: {
        database: z.enum(dbNames as [string, ...string[]]),
        schema: z.string().min(1),
        table: z.string().min(1),
      },
    },
    async ({ database, schema, table }) => {
      const overview = ctx.catalog.getTableOverview(database, schema, table);
      if (!overview) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: `Table ${schema}.${table} not found in catalog for database '${database}'. Run refresh_catalog if it should exist.`,
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ database, ...overview }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    "query",
    {
      title: "Execute a read-only SQL query",
      description:
        "Run a single read-only SQL statement against one logical database. Either pass `database` explicitly (recommended) or pass `intent` to let the server route automatically when the routing decision is unambiguous.",
      inputSchema: {
        database: z
          .enum(dbNames as [string, ...string[]])
          .optional()
          .describe(
            "Logical database name. Required unless `intent` is provided.",
          ),
        intent: z
          .string()
          .optional()
          .describe(
            "Natural-language description used for auto-routing when `database` is omitted.",
          ),
        sql: z
          .string()
          .min(1)
          .describe(
            "Single read-only SQL statement (SELECT/WITH/SHOW/EXPLAIN/VALUES/TABLE).",
          ),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .optional()
          .describe("Parameters bound positionally as $1, $2, ..."),
        maxRows: z
          .number()
          .int()
          .positive()
          .max(50_000)
          .optional()
          .describe("Cap on rows returned (defaults to server max)."),
      },
    },
    async ({ database, intent, sql, params, maxRows }) => {
      const limit = maxRows ?? ctx.config.maxRows;
      assertReadOnlySql(sql);

      let chosen: string | undefined = database;
      let routing: ReturnType<SchemaRouter["routeIntent"]> extends Promise<infer R>
        ? R | null
        : null = null;
      if (!chosen) {
        if (!intent) {
          return errorResult(
            "Either `database` or `intent` is required.",
          );
        }
        const decision = await ctx.router.routeIntent(intent);
        routing = decision;
        if (decision.reason !== "selected" || !decision.selected) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    error: "Routing did not produce an unambiguous database.",
                    reason: decision.reason,
                    candidates: decision.candidates,
                    thresholds: decision.thresholds,
                    nextStep:
                      "Call this tool again with `database` set explicitly.",
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          };
        }
        chosen = decision.selected.database;
      }

      try {
        const result = await ctx.pools.withReadOnly(chosen, async (client) => {
          const res = await client.query({
            text: sql,
            values: params,
            rowMode: "array",
          });
          const fields = res.fields.map((f) => f.name);
          const rowsArray = res.rows as unknown as unknown[][];
          const truncated = rowsArray.length > limit;
          const cappedRows = truncated ? rowsArray.slice(0, limit) : rowsArray;
          const rows = cappedRows.map((arr) => {
            const obj: Record<string, unknown> = {};
            fields.forEach((name, i) => {
              obj[name] = arr[i];
            });
            return obj;
          });
          return {
            command: res.command,
            rowCount: res.rowCount,
            returnedRows: rows.length,
            truncated,
            fields: res.fields.map((f) => ({
              name: f.name,
              dataTypeID: f.dataTypeID,
            })),
            rows,
          };
        });
        const payload: Record<string, unknown> = { database: chosen, ...result };
        if (routing) payload.routing = routing;
        return {
          content: [
            { type: "text", text: JSON.stringify(payload, null, 2) },
          ],
        };
      } catch (err) {
        return errorResult(
          `Query against '${chosen}' failed: ${(err as Error).message}`,
        );
      }
    },
  );

  server.registerTool(
    "refresh_catalog",
    {
      title: "Reindex the schema catalog",
      description:
        "Re-introspect databases and rebuild the local SQLite catalog plus embeddings. Optionally restrict to a subset of databases.",
      inputSchema: {
        databases: z
          .array(z.enum(dbNames as [string, ...string[]]))
          .optional()
          .describe("Specific databases to reindex (default: all)."),
      },
    },
    async ({ databases }) => {
      const results = await ctx.indexer.indexAll(databases);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { results, catalog: ctx.catalog.meta() },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}

function registerResources(
  server: McpServer,
  ctx: { catalog: CatalogStore; pools: PoolRegistry },
): void {
  server.registerResource(
    "catalog-overview",
    "postgres-mcp://catalog/overview",
    {
      mimeType: "application/json",
      description:
        "All configured databases with descriptions, indexing status, and catalog metadata.",
    },
    async () => {
      const databases = ctx.catalog.listDatabases();
      const meta = ctx.catalog.meta();
      return {
        contents: [
          {
            uri: "postgres-mcp://catalog/overview",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                databases,
                catalog: meta,
                pools: ctx.pools.list().map((p) => ({
                  name: p.name,
                  description: p.entry.description ?? null,
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "database-graph",
    new ResourceTemplate("postgres-mcp://{database}/graph", {
      list: async () => ({
        resources: ctx.pools.list().map((p) => ({
          uri: `postgres-mcp://${p.name}/graph`,
          name: `${p.name} foreign-key graph`,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      mimeType: "application/json",
      description:
        "Foreign-key relationship graph for a single logical database.",
    },
    async (uri, variables) => {
      const database = variables.database as string;
      if (!ctx.pools.has(database)) {
        throw new Error(`Unknown database '${database}'.`);
      }
      const tables = ctx.catalog.listTables(database);
      const edges = ctx.catalog.listForeignKeys(database);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                database,
                nodes: tables.map((t) => ({
                  id: `${t.schema}.${t.name}`,
                  schema: t.schema,
                  name: t.name,
                  kind: t.kind,
                  description: t.description,
                })),
                edges: edges.map((e) => ({
                  constraint: e.constraintName,
                  from: {
                    schema: e.fromSchema,
                    table: e.fromTable,
                    columns: e.fromColumns,
                  },
                  to: {
                    schema: e.toSchema,
                    table: e.toTable,
                    columns: e.toColumns,
                  },
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "table-overview",
    new ResourceTemplate(
      "postgres-mcp://{database}/{schema}.{table}/overview",
      {
        list: async () => {
          const items: Array<{ uri: string; name: string; mimeType: string }> = [];
          for (const p of ctx.pools.list()) {
            for (const t of ctx.catalog.listTables(p.name)) {
              items.push({
                uri: `postgres-mcp://${p.name}/${t.schema}.${t.name}/overview`,
                name: `${p.name}: ${t.schema}.${t.name}`,
                mimeType: "application/json",
              });
            }
          }
          return { resources: items };
        },
      },
    ),
    {
      mimeType: "application/json",
      description:
        "Columns, primary key, and foreign keys for a single table from the cached catalog.",
    },
    async (uri, variables) => {
      const database = variables.database as string;
      const schema = variables.schema as string;
      const table = variables.table as string;
      const overview = ctx.catalog.getTableOverview(database, schema, table);
      if (!overview) {
        throw new Error(
          `Table ${schema}.${table} not found in catalog for '${database}'.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ database, ...overview }, null, 2),
          },
        ],
      };
    },
  );
}

function errorResult(message: string) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify({ error: message }, null, 2) },
    ],
    isError: true,
  };
}

import pg from "pg";
import type { DatabaseEntry, ServerConfig } from "./config.js";

export interface NamedPool {
  name: string;
  entry: DatabaseEntry;
  pool: pg.Pool;
}

export class PoolRegistry {
  private readonly pools = new Map<string, NamedPool>();

  constructor(private readonly config: ServerConfig) {
    for (const [name, entry] of Object.entries(config.databases)) {
      const pool = new pg.Pool({
        connectionString: entry.url,
        max: entry.poolMax ?? 4,
        application_name: `postgres-mcp:${name}`,
        statement_timeout: config.statementTimeoutMs,
        idle_in_transaction_session_timeout: config.statementTimeoutMs,
      });
      pool.on("error", (err) => {
        console.error(`[pool:${name}] idle client error:`, err.message);
      });
      this.pools.set(name, { name, entry, pool });
    }
  }

  list(): NamedPool[] {
    return [...this.pools.values()];
  }

  names(): string[] {
    return [...this.pools.keys()];
  }

  get(name: string): NamedPool {
    const found = this.pools.get(name);
    if (!found) {
      throw new Error(
        `Unknown database '${name}'. Configured: ${this.names().join(", ") || "(none)"}`,
      );
    }
    return found;
  }

  has(name: string): boolean {
    return this.pools.has(name);
  }

  async withReadOnly<T>(
    name: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const named = this.get(name);
    const client = await named.pool.connect();
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      const result = await fn(client);
      await client.query("ROLLBACK");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore secondary rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.pools.values()].map((p) => p.pool.end()),
    );
    this.pools.clear();
  }
}

const FORBIDDEN_TOKENS =
  /\b(insert|update|delete|truncate|drop|alter|create|grant|revoke|comment|copy|vacuum|analyze|reindex|cluster|lock|notify|listen|unlisten|prepare|execute|deallocate|set|reset|begin|commit|rollback|savepoint|release|do)\b/i;

export interface SqlGuardOptions {
  allowMultiple?: boolean;
}

export function assertReadOnlySql(
  sql: string,
  options: SqlGuardOptions = {},
): void {
  const trimmed = sql.trim();
  if (!trimmed) throw new Error("SQL query is empty.");
  if (!options.allowMultiple) {
    const stripped = trimmed.replace(/;\s*$/, "");
    if (stripped.includes(";")) {
      throw new Error("Multi-statement SQL is not allowed.");
    }
  }
  const stripped = stripComments(trimmed).toLowerCase();
  const head = stripped.replace(/^\s*\(*/, "").trim();
  const startsOk =
    head.startsWith("select") ||
    head.startsWith("with") ||
    head.startsWith("show") ||
    head.startsWith("explain") ||
    head.startsWith("values") ||
    head.startsWith("table");
  if (!startsOk) {
    throw new Error(
      "Only SELECT/WITH/SHOW/EXPLAIN/VALUES/TABLE statements are allowed.",
    );
  }
  const match = FORBIDDEN_TOKENS.exec(stripped);
  if (match) {
    throw new Error(
      `Forbidden keyword '${match[0]}' detected in SQL. Use only read-only constructs.`,
    );
  }
}

function stripComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const APP_NAME = "postgres-mcp-router";

function defaultCatalogPath(): string {
  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Caches", APP_NAME, "catalog.sqlite");
  }
  if (process.platform === "win32") {
    const base =
      process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return join(base, APP_NAME, "Cache", "catalog.sqlite");
  }
  const base = process.env.XDG_CACHE_HOME ?? join(home, ".cache");
  return join(base, APP_NAME, "catalog.sqlite");
}

const DatabaseEntrySchema = z.object({
  url: z.string().min(1, "url is required"),
  description: z.string().optional(),
  schemaAllowlist: z.array(z.string()).optional(),
  schemaBlocklist: z.array(z.string()).optional(),
  poolMax: z.number().int().positive().optional(),
});

export type DatabaseEntry = z.infer<typeof DatabaseEntrySchema>;

export interface ServerConfig {
  databases: Record<string, DatabaseEntry>;
  catalogPath: string;
  embeddingModelId: string;
  statementTimeoutMs: number;
  maxRows: number;
  routing: {
    minMargin: number;
    minAbsolute: number;
    topKCandidates: number;
  };
  autoIndexOnStart: boolean;
}

const DEFAULTS = {
  catalogPath: defaultCatalogPath(),
  embeddingModelId: "Xenova/all-MiniLM-L6-v2",
  statementTimeoutMs: 30_000,
  maxRows: 1_000,
  routing: {
    minMargin: 0.05,
    minAbsolute: 0.25,
    topKCandidates: 5,
  },
  autoIndexOnStart: true,
} as const;

const DB_ENV_PREFIX = "POSTGRES_MCP_DB_";

const DB_ENV_FIELDS = {
  URL: "url",
  DESCRIPTION: "description",
  SCHEMA_ALLOWLIST: "schemaAllowlist",
  SCHEMA_BLOCKLIST: "schemaBlocklist",
  POOL_MAX: "poolMax",
} as const;

type EnvFieldKey = keyof typeof DB_ENV_FIELDS;

interface RawDbEntry {
  url?: string;
  description?: string;
  schemaAllowlist?: string;
  schemaBlocklist?: string;
  poolMax?: string;
}

function parseDatabases(): Record<string, DatabaseEntry> {
  const raw = new Map<string, RawDbEntry>();

  for (const [envName, envValue] of Object.entries(process.env)) {
    if (!envName.startsWith(DB_ENV_PREFIX)) continue;
    if (envValue === undefined || envValue === "") continue;
    const remainder = envName.slice(DB_ENV_PREFIX.length);
    const match = matchDbEnv(remainder);
    if (!match) continue;
    const { logicalName, field } = match;
    if (!/^[A-Za-z0-9_-]+$/.test(logicalName)) {
      throw new Error(
        `Invalid logical database name '${logicalName}' in ${envName}. Allowed: [A-Za-z0-9_-]+.`,
      );
    }
    const entry = raw.get(logicalName) ?? {};
    entry[DB_ENV_FIELDS[field]] = envValue;
    raw.set(logicalName, entry);
  }

  if (raw.size === 0) {
    throw new Error(
      `No databases configured. Set per-database env vars, e.g. POSTGRES_MCP_DB_<NAME>_URL=postgresql://... (optional siblings: _DESCRIPTION, _SCHEMA_ALLOWLIST, _SCHEMA_BLOCKLIST, _POOL_MAX). Logical names are lowercased; use underscores in env names.`,
    );
  }

  const entries: Record<string, DatabaseEntry> = {};
  for (const [name, fields] of raw) {
    if (!fields.url) {
      throw new Error(
        `Database '${name}' is missing POSTGRES_MCP_DB_${envSegment(name)}_URL.`,
      );
    }
    const candidate = {
      url: fields.url,
      description: fields.description,
      schemaAllowlist: parseList(fields.schemaAllowlist),
      schemaBlocklist: parseList(fields.schemaBlocklist),
      poolMax: parsePositiveInt(
        fields.poolMax,
        `POSTGRES_MCP_DB_${envSegment(name)}_POOL_MAX`,
      ),
    };
    const result = DatabaseEntrySchema.safeParse(candidate);
    if (!result.success) {
      throw new Error(
        `Invalid configuration for database '${name}': ${result.error.message}`,
      );
    }
    entries[name] = result.data;
  }
  return entries;
}

function matchDbEnv(
  remainder: string,
): { logicalName: string; field: EnvFieldKey } | null {
  const fieldKeys = Object.keys(DB_ENV_FIELDS) as EnvFieldKey[];
  const sortedFields = [...fieldKeys].sort((a, b) => b.length - a.length);
  for (const field of sortedFields) {
    const suffix = `_${field}`;
    if (!remainder.endsWith(suffix)) continue;
    const head = remainder.slice(0, remainder.length - suffix.length);
    if (head.length === 0) continue;
    return {
      logicalName: head.toLowerCase(),
      field,
    };
  }
  return null;
}

function envSegment(name: string): string {
  return name.toUpperCase().replace(/-/g, "_");
}

function parseList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : undefined;
}

function parsePositiveInt(
  raw: string | undefined,
  envName: string,
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${envName} must be a positive integer (got '${raw}').`);
  }
  return parsed;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export function loadConfig(): ServerConfig {
  const databases = parseDatabases();
  return {
    databases,
    catalogPath: process.env.POSTGRES_MCP_CATALOG_PATH ?? DEFAULTS.catalogPath,
    embeddingModelId:
      process.env.POSTGRES_MCP_EMBEDDING_MODEL ?? DEFAULTS.embeddingModelId,
    statementTimeoutMs: envInt(
      "POSTGRES_MCP_STATEMENT_TIMEOUT_MS",
      DEFAULTS.statementTimeoutMs,
    ),
    maxRows: envInt("POSTGRES_MCP_MAX_ROWS", DEFAULTS.maxRows),
    routing: {
      minMargin: envFloat(
        "POSTGRES_MCP_ROUTING_MIN_MARGIN",
        DEFAULTS.routing.minMargin,
      ),
      minAbsolute: envFloat(
        "POSTGRES_MCP_ROUTING_MIN_ABSOLUTE",
        DEFAULTS.routing.minAbsolute,
      ),
      topKCandidates: envInt(
        "POSTGRES_MCP_ROUTING_TOP_K",
        DEFAULTS.routing.topKCandidates,
      ),
    },
    autoIndexOnStart: envBool(
      "POSTGRES_MCP_AUTO_INDEX",
      DEFAULTS.autoIndexOnStart,
    ),
  };
}

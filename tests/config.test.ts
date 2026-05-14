import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const ORIGINAL_ENV = { ...process.env };

function resetEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("POSTGRES_MCP_")) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (key.startsWith("POSTGRES_MCP_") && value !== undefined) {
      process.env[key] = value;
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("POSTGRES_MCP_") && !(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
}

describe("loadConfig", () => {
  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("POSTGRES_MCP_")) delete process.env[key];
    }
  });

  afterEach(() => {
    resetEnv();
  });

  it("parses a single database from per-DB env vars", () => {
    process.env.POSTGRES_MCP_DB_SALES_URL =
      "postgresql://reader:pass@host:5432/sales";
    process.env.POSTGRES_MCP_DB_SALES_DESCRIPTION = "Orders and invoices";
    const cfg = loadConfig();
    expect(cfg.databases.sales).toEqual({
      url: "postgresql://reader:pass@host:5432/sales",
      description: "Orders and invoices",
      schemaAllowlist: undefined,
      schemaBlocklist: undefined,
      poolMax: undefined,
    });
  });

  it("parses multiple databases independently", () => {
    process.env.POSTGRES_MCP_DB_SALES_URL = "postgresql://h/sales";
    process.env.POSTGRES_MCP_DB_CRM_URL = "postgresql://h/crm";
    const cfg = loadConfig();
    expect(Object.keys(cfg.databases).sort()).toEqual(["crm", "sales"]);
  });

  it("parses comma-separated allow/blocklists and pool max", () => {
    process.env.POSTGRES_MCP_DB_SALES_URL = "postgresql://h/sales";
    process.env.POSTGRES_MCP_DB_SALES_SCHEMA_ALLOWLIST =
      "public, billing , reporting";
    process.env.POSTGRES_MCP_DB_SALES_SCHEMA_BLOCKLIST = "internal";
    process.env.POSTGRES_MCP_DB_SALES_POOL_MAX = "8";
    const cfg = loadConfig();
    expect(cfg.databases.sales?.schemaAllowlist).toEqual([
      "public",
      "billing",
      "reporting",
    ]);
    expect(cfg.databases.sales?.schemaBlocklist).toEqual(["internal"]);
    expect(cfg.databases.sales?.poolMax).toBe(8);
  });

  it("rejects when no databases are configured", () => {
    expect(() => loadConfig()).toThrow(/No databases configured/);
  });

  it("rejects when URL is missing for a discovered name", () => {
    process.env.POSTGRES_MCP_DB_SALES_DESCRIPTION = "no url";
    expect(() => loadConfig()).toThrow(/missing POSTGRES_MCP_DB_SALES_URL/);
  });

  it("rejects invalid pool max", () => {
    process.env.POSTGRES_MCP_DB_SALES_URL = "postgresql://h/sales";
    process.env.POSTGRES_MCP_DB_SALES_POOL_MAX = "not-a-number";
    expect(() => loadConfig()).toThrow(/POOL_MAX must be a positive integer/);
  });

  it("lowercases logical names from env vars", () => {
    process.env.POSTGRES_MCP_DB_MyDB_URL = "postgresql://h/x";
    const cfg = loadConfig();
    expect(cfg.databases.mydb).toBeDefined();
  });
});

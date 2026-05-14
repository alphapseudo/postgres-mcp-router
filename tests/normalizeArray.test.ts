import { describe, expect, it } from "vitest";
import { normalizeStringArray } from "../src/introspect.js";

describe("normalizeStringArray", () => {
  it("returns an empty array for null/undefined/empty", () => {
    expect(normalizeStringArray(null)).toEqual([]);
    expect(normalizeStringArray(undefined)).toEqual([]);
    expect(normalizeStringArray("")).toEqual([]);
    expect(normalizeStringArray("{}")).toEqual([]);
  });

  it("passes JS arrays through", () => {
    expect(normalizeStringArray(["id", "tenant"])).toEqual(["id", "tenant"]);
  });

  it("parses simple Postgres array literals", () => {
    expect(normalizeStringArray("{id}")).toEqual(["id"]);
    expect(normalizeStringArray("{id,tenant_id}")).toEqual([
      "id",
      "tenant_id",
    ]);
  });

  it("parses quoted Postgres array literals with embedded commas", () => {
    expect(normalizeStringArray('{"a,b","c"}')).toEqual(["a,b", "c"]);
  });

  it("parses JSON arrays", () => {
    expect(normalizeStringArray('["id","name"]')).toEqual(["id", "name"]);
  });

  it("falls back to single-element string", () => {
    expect(normalizeStringArray("just_a_string")).toEqual(["just_a_string"]);
  });
});

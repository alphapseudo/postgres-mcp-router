import { describe, expect, it } from "vitest";
import { assertReadOnlySql } from "../src/pools.js";

describe("assertReadOnlySql", () => {
  it("accepts plain SELECT", () => {
    expect(() => assertReadOnlySql("SELECT 1")).not.toThrow();
  });

  it("accepts WITH/CTE", () => {
    expect(() =>
      assertReadOnlySql(
        "WITH foo AS (SELECT 1 AS x) SELECT * FROM foo",
      ),
    ).not.toThrow();
  });

  it("accepts EXPLAIN and SHOW", () => {
    expect(() =>
      assertReadOnlySql("EXPLAIN SELECT * FROM users"),
    ).not.toThrow();
    expect(() => assertReadOnlySql("SHOW server_version")).not.toThrow();
  });

  it("strips trailing semicolons", () => {
    expect(() => assertReadOnlySql("SELECT 1;")).not.toThrow();
  });

  it("rejects multi-statement input", () => {
    expect(() => assertReadOnlySql("SELECT 1; SELECT 2")).toThrow(
      /Multi-statement/i,
    );
  });

  it("rejects writes", () => {
    expect(() => assertReadOnlySql("UPDATE users SET name='x'"))
      .toThrow();
    expect(() => assertReadOnlySql("DELETE FROM users")).toThrow();
    expect(() =>
      assertReadOnlySql("INSERT INTO users(id) VALUES(1)"),
    ).toThrow();
  });

  it("rejects DDL", () => {
    expect(() => assertReadOnlySql("DROP TABLE users")).toThrow();
    expect(() => assertReadOnlySql("CREATE TABLE x(id int)")).toThrow();
    expect(() => assertReadOnlySql("ALTER TABLE x ADD c int")).toThrow();
  });

  it("rejects forbidden tokens hidden in comments via stripping", () => {
    expect(() =>
      assertReadOnlySql("/* comment */ DROP TABLE users"),
    ).toThrow();
  });

  it("rejects empty input", () => {
    expect(() => assertReadOnlySql("   ")).toThrow(/empty/i);
  });
});

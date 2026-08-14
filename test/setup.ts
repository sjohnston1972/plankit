// test/setup.ts — runs once per test file, before any test in it.
//
// The test D1 database starts completely empty, so we apply schema.sql to it
// here. That's the same file production uses (`npm run db:init`), which means
// these tests would catch a schema change the code wasn't updated for.

import { env } from "cloudflare:test";
import { beforeAll } from "vitest";
import schema from "../schema.sql?raw";

/**
 * Split a .sql file into individual statements.
 *
 * Comments are stripped first, on purpose: schema.sql has trailing comments
 * that themselves contain semicolons ("-- set when moved to trash; NULL =
 * live"), and splitting before stripping cuts a CREATE TABLE in half.
 */
function statementsOf(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

beforeAll(async () => {
  // D1 wants one statement per call.
  for (const sql of statementsOf(schema)) {
    await env.DB.prepare(sql).run();
  }
});

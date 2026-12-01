import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { inspectControlPlaneDatabaseFile } from "./database-health.js";
import {
  applyControlPlaneMigrations,
  controlPlaneMigrations,
  forwardCompatibleMigrationSql,
  forwardCompatibleMigrations
} from "./migration.js";

/**
 * Bridge release (step B0 of docs/migrations/production-cutover-plan.md). Acceptance: a database that a later
 * release migrated with a reviewed additive migration stays healthy under this release, so rolling the later release
 * back means redeploying this one, without restoring the database. Every other unknown migration row still fails.
 */

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixtureSql(filename: string): string {
  return forwardCompatibleMigrationSql(filename);
}

function migratedDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), "acs-forward-compatible-"));
  directories.push(directory);
  const path = join(directory, "control.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");
  applyControlPlaneMigrations(db);
  db.close();
  return path;
}

/** What the later release does: run the migration SQL and record it. */
function applyLater(
  path: string,
  row: { version: number; name: string; filename: string; checksum: string },
  sql: string
) {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.prepare(
    "INSERT INTO schema_migrations (version, name, filename, checksum, applied_at) VALUES (?, ?, ?, ?, ?)"
  ).run(row.version, row.name, row.filename, row.checksum, new Date().toISOString());
  db.close();
}

/**
 * Split SQL into complete statements. A semicolon ends a statement only outside quotes, comments and
 * BEGIN/CASE ... END blocks, so a trigger body stays one statement and a trailing write becomes its own.
 */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < sql.length; ) {
    const rest = sql.slice(i);
    const comment = /^(--[^\n]*|\/\*[\s\S]*?\*\/)/u.exec(rest);
    if (comment) {
      current += " ";
      i += comment[0].length;
      continue;
    }
    const quoted = /^('(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\])/u.exec(rest);
    if (quoted) {
      current += quoted[0];
      i += quoted[0].length;
      continue;
    }
    const word = /^[A-Za-z_]\w*/u.exec(rest);
    if (word) {
      const upper = word[0].toUpperCase();
      if (upper === "BEGIN" || upper === "CASE") depth += 1;
      if (upper === "END" && depth > 0) depth -= 1;
      current += word[0];
      i += word[0].length;
      continue;
    }
    if (sql[i] === ";" && depth === 0) {
      if (current.trim()) statements.push(current.trim());
      current = "";
    } else {
      current += sql[i];
    }
    i += 1;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`[]?(\w+)/giu;

/** Statements that could change something an earlier release relies on; empty means the SQL is additive. */
function nonAdditiveStatements(sql: string): string[] {
  const statements = splitStatements(sql);
  const created = new Set<string>();
  for (const statement of statements) {
    const table = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+["`[]?(\w+)/iu.exec(statement);
    if (table) created.add(table[1]!.toLowerCase());
  }
  const problems: string[] = [];
  for (const statement of statements) {
    const head = statement.slice(0, 80);
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/iu.test(statement)) {
      // A new table cannot change existing data; trailing writes are split into their own statements above.
      continue;
    }
    if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\b/iu.test(statement)) {
      const target = /\bON\s+["`[]?(\w+)/iu.exec(statement)?.[1]?.toLowerCase() ?? "";
      if (!created.has(target)) problems.push(`index on existing table: ${head}`);
      continue;
    }
    if (/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\b/iu.test(statement)) {
      const beginAt = statement.search(/\bBEGIN\b/iu);
      const header = beginAt >= 0 ? statement.slice(0, beginAt) : statement;
      const body = beginAt >= 0 ? statement.slice(beginAt) : "";
      const target = /\bON\s+["`[]?(\w+)/iu.exec(header)?.[1]?.toLowerCase() ?? "";
      if (!created.has(target)) problems.push(`trigger on existing table: ${head}`);
      for (const write of body.matchAll(WRITE_TARGET)) {
        if (!created.has(write[1]!.toLowerCase())) problems.push(`trigger writes existing table ${write[1]}: ${head}`);
      }
      continue;
    }
    problems.push(`not an additive create: ${head}`);
  }
  return problems;
}

describe("forward-compatible migrations (bridge release B0)", () => {
  it("lists only versions above every shipped migration, with checksums of the reviewed SQL", () => {
    const shipped = controlPlaneMigrations().map((migration) => migration.version);
    for (const entry of forwardCompatibleMigrations()) {
      expect(shipped).not.toContain(entry.version);
      expect(entry.version).toBeGreaterThan(Math.max(...shipped));
      expect(entry.filename).toBe(`${String(entry.version).padStart(3, "0")}_${entry.name}.sql`);
      expect(createHash("sha256").update(fixtureSql(entry.filename)).digest("hex")).toBe(entry.checksum);
    }
  });

  it("lists only additive SQL: new tables, and indexes and triggers on those new tables", () => {
    for (const entry of forwardCompatibleMigrations()) {
      const sql = fixtureSql(entry.filename);
      expect(splitStatements(sql).length, entry.filename).toBeGreaterThan(0);
      expect(nonAdditiveStatements(sql), entry.filename).toEqual([]);
    }
  });

  it.each([
    ["a trailing write to an existing table", "CREATE TABLE IF NOT EXISTS extra (id TEXT); DELETE FROM work_items;"],
    ["a trailing write without a final semicolon", "CREATE TABLE IF NOT EXISTS extra (id TEXT);\nUPDATE work_items SET id = id"],
    ["a write hidden on the same line", "CREATE TABLE IF NOT EXISTS extra (id TEXT); INSERT INTO work_items SELECT * FROM work_items;"],
    ["an index on an existing table", "CREATE TABLE IF NOT EXISTS extra (id TEXT); CREATE INDEX IF NOT EXISTS i ON work_items(id);"],
    ["a trigger on an existing table", "CREATE TABLE IF NOT EXISTS extra (id TEXT);\nCREATE TRIGGER IF NOT EXISTS t AFTER INSERT ON work_items BEGIN SELECT 1; END;"],
    [
      "a trigger on a new table that writes an existing one",
      "CREATE TABLE IF NOT EXISTS extra (id TEXT);\nCREATE TRIGGER IF NOT EXISTS t AFTER INSERT ON extra BEGIN\n  UPDATE work_items SET id = id;\nEND;"
    ],
    ["a statement that is not a create", "CREATE TABLE IF NOT EXISTS extra (id TEXT); DROP TABLE work_items;"]
  ])("rejects %s", (_label, sql) => {
    expect(nonAdditiveStatements(sql).length).toBeGreaterThan(0);
  });

  it("accepts a trigger whose body writes only new tables", () => {
    const sql = [
      "CREATE TABLE IF NOT EXISTS a (id TEXT); CREATE TABLE IF NOT EXISTS b (id TEXT);",
      "CREATE TRIGGER IF NOT EXISTS t AFTER INSERT ON a BEGIN",
      "  INSERT INTO b (id) VALUES (CASE WHEN NEW.id = ';' THEN 'x' ELSE NEW.id END);",
      "END;"
    ].join("\n");
    expect(splitStatements(sql)).toHaveLength(3);
    expect(nonAdditiveStatements(sql)).toEqual([]);
  });

  it("keeps a database with a listed migration healthy", () => {
    const path = migratedDatabase();
    for (const entry of forwardCompatibleMigrations()) applyLater(path, entry, fixtureSql(entry.filename));
    const health = inspectControlPlaneDatabaseFile(path);
    expect(health.checks.migrations).toEqual({ ok: true });
    expect(health.ok).toBe(true);
  });

  it("reopens and re-applies this release's migrations over a database with a listed migration", () => {
    const path = migratedDatabase();
    for (const entry of forwardCompatibleMigrations()) applyLater(path, entry, fixtureSql(entry.filename));
    const db = new DatabaseSync(path);
    applyControlPlaneMigrations(db);
    db.close();
    expect(inspectControlPlaneDatabaseFile(path).ok).toBe(true);
  });

  it.each([
    ["a different checksum", { checksum: "0".repeat(64) }],
    ["a different name", { name: "retry_fence_renamed" }],
    ["a different filename", { filename: "088_other.sql" }],
    ["an unlisted version", { version: 89, filename: "089_retry_fence_cleanup_evidence.sql" }]
  ])("fails on a later migration row with %s", (_label, change) => {
    const path = migratedDatabase();
    const entry = forwardCompatibleMigrations()[0]!;
    applyLater(path, { ...entry, ...change }, fixtureSql(entry.filename));
    expect(inspectControlPlaneDatabaseFile(path).checks.migrations).toEqual({ ok: false, code: "migration_mismatch" });
  });

  it("fails on an unknown row that fills a gap below the highest shipped version", () => {
    const path = migratedDatabase();
    const shipped = new Set(controlPlaneMigrations().map((migration) => migration.version));
    const gap = [...Array(Math.max(...shipped)).keys()]
      .map((index) => index + 1)
      .find((version) => !shipped.has(version));
    expect(gap).toBeDefined();
    applyLater(
      path,
      {
        version: gap!,
        name: "foreign_lineage",
        filename: `${String(gap).padStart(3, "0")}_foreign_lineage.sql`,
        checksum: "1".repeat(64)
      },
      "SELECT 1;"
    );
    expect(inspectControlPlaneDatabaseFile(path).checks.migrations).toEqual({ ok: false, code: "migration_mismatch" });
  });

  it("still reports a missing shipped migration as missing", () => {
    const path = migratedDatabase();
    const db = new DatabaseSync(path);
    db.prepare("DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)").run();
    db.close();
    expect(inspectControlPlaneDatabaseFile(path).checks.migrations).toEqual({ ok: false, code: "migration_missing" });
  });
});

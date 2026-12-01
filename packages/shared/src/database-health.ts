import { DatabaseSync } from "node:sqlite";
import { verifyAuditChain, type AuditChainEvent, type AuditChainVerification } from "./audit-chain.js";
import { controlPlaneMigrations, forwardCompatibleMigrations } from "./migration.js";

export type DatabaseHealthCheck = { ok: true } | { ok: false; code: string };

export interface ControlPlaneDatabaseHealth {
  ok: boolean;
  checks: {
    integrity: DatabaseHealthCheck;
    foreignKeys: DatabaseHealthCheck;
    migrations: DatabaseHealthCheck;
    auditChain: DatabaseHealthCheck;
  };
}

interface AuditEventRow {
  sequence: number;
  id: string;
  name: string;
  time_unix_nano: string;
  attributes: string;
  body: string;
  previous_hash: string;
  event_hash: string;
}

export interface ControlPlaneInspectionOptions {
  /**
   * Second, non-authoritative audit verification. Called only after the TypeScript verification passed, with that
   * verdict. Its result replaces the audit check, so a shadow disagreement fails closed; it can never turn a
   * TypeScript failure into a pass.
   */
  auditShadow?: (authoritative: AuditChainVerification & { ok: true }) => DatabaseHealthCheck;
}

export function inspectControlPlaneDatabase(
  db: DatabaseSync,
  options: ControlPlaneInspectionOptions = {}
): ControlPlaneDatabaseHealth {
  const checks = {
    integrity: integrityHealth(db),
    foreignKeys: foreignKeyHealth(db),
    migrations: migrationHealth(db),
    auditChain: auditChainHealth(db, options.auditShadow)
  };
  return { ok: Object.values(checks).every((check) => check.ok), checks };
}

export function inspectControlPlaneDatabaseFile(path: string): ControlPlaneDatabaseHealth {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    return failedDatabaseHealth("db_open_failed");
  }
  try {
    return inspectControlPlaneDatabase(db);
  } finally {
    db.close();
  }
}

function integrityHealth(db: DatabaseSync): DatabaseHealthCheck {
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    if (rows.length === 0 || rows.some((row) => Object.values(row)[0] !== "ok")) {
      return failed("integrity_check_failed");
    }
    return healthy();
  } catch {
    return failed("integrity_probe_failed");
  }
}

function foreignKeyHealth(db: DatabaseSync): DatabaseHealthCheck {
  try {
    const violations = db.prepare("PRAGMA foreign_key_check").all();
    return violations.length === 0 ? healthy() : failed("foreign_key_violation");
  } catch {
    return failed("foreign_key_probe_failed");
  }
}

function migrationHealth(db: DatabaseSync): DatabaseHealthCheck {
  try {
    const expected = controlPlaneMigrations();
    const rows = db
      .prepare("SELECT version, name, filename, checksum FROM schema_migrations ORDER BY version ASC")
      .all() as Array<{ version: number; name: string; filename: string; checksum: string }>;
    const shipped = new Set(expected.map((migration) => migration.version));
    const known = rows.filter((row) => shipped.has(row.version));
    if (known.length < expected.length) return failed("migration_missing");
    for (let index = 0; index < expected.length; index += 1) {
      const actual = known[index];
      const migration = expected[index];
      if (
        !actual ||
        !migration ||
        actual.version !== migration.version ||
        actual.name !== migration.name ||
        actual.filename !== migration.filename ||
        actual.checksum !== migration.checksum
      ) {
        return failed("migration_mismatch");
      }
    }
    // Rows this release does not ship are accepted only as exact forward-compatible migrations above every shipped
    // version. Anything else (an unknown version, a gap filled by another lineage, a different checksum) is a mismatch.
    const highestShipped = Math.max(0, ...shipped);
    const forwardCompatible = forwardCompatibleMigrations();
    for (const row of rows) {
      if (shipped.has(row.version)) continue;
      const compatible = forwardCompatible.find((entry) => entry.version === row.version);
      if (
        row.version <= highestShipped ||
        !compatible ||
        compatible.name !== row.name ||
        compatible.filename !== row.filename ||
        compatible.checksum !== row.checksum
      ) {
        return failed("migration_mismatch");
      }
    }
    return healthy();
  } catch {
    return failed("migration_probe_failed");
  }
}

function auditChainHealth(
  db: DatabaseSync,
  shadow?: ControlPlaneInspectionOptions["auditShadow"]
): DatabaseHealthCheck {
  let verification: AuditChainVerification;
  try {
    const rows = db.prepare("SELECT * FROM audit_events ORDER BY sequence ASC").all() as unknown as AuditEventRow[];
    verification = verifyAuditChain(rows.map(rowToAuditEvent));
  } catch {
    return failed("audit_chain_probe_failed");
  }
  if (!verification.ok) return failed(`audit_chain_${verification.failure.reason}`);
  if (!shadow) return healthy();
  try {
    return shadow(verification);
  } catch {
    return failed("audit_chain_shadow_failed");
  }
}

/**
 * Compares the authoritative TypeScript verdict with a Rust core verdict over the same committed data. Any
 * difference fails: a Rust failure, an indeterminate Rust verdict, or a different event count or head hash.
 */
export function compareAuditShadowVerdict(
  authoritative: AuditChainVerification & { ok: true },
  shadow: { ok: boolean | null; eventCount: number; headHash: string }
): DatabaseHealthCheck {
  if (shadow.ok === null) return failed("audit_chain_backend_indeterminate");
  if (
    shadow.ok !== true ||
    shadow.eventCount !== authoritative.eventCount ||
    shadow.headHash !== authoritative.headHash
  ) {
    return failed("audit_chain_backend_disagreement");
  }
  return healthy();
}

function rowToAuditEvent(row: AuditEventRow): AuditChainEvent {
  return {
    sequence: row.sequence,
    id: row.id,
    name: row.name,
    timeUnixNano: row.time_unix_nano,
    attributes: JSON.parse(row.attributes) as AuditChainEvent["attributes"],
    body: JSON.parse(row.body) as AuditChainEvent["body"],
    previousHash: row.previous_hash,
    eventHash: row.event_hash
  };
}

function failedDatabaseHealth(code: string): ControlPlaneDatabaseHealth {
  return {
    ok: false,
    checks: {
      integrity: failed(code),
      foreignKeys: failed(code),
      migrations: failed(code),
      auditChain: failed(code)
    }
  };
}

function healthy(): DatabaseHealthCheck {
  return { ok: true };
}

function failed(code: string): DatabaseHealthCheck {
  return { ok: false, code };
}

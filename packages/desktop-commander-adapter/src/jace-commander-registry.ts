import { DatabaseSync } from "node:sqlite";
import { ControlStackError, applyControlPlaneMigrations, createId } from "@agent-control-stack/shared";
import { executionPlanApprovalRequestHash } from "@agent-control-stack/work-items";
import { jaceCommanderNonceHash, jaceCommanderToolPolicy } from "./jace-commander.js";

export interface JaceCommanderIssuanceBinding {
  readonly runtimeId: string;
  readonly toolName: string;
  readonly leaseId: string;
  readonly attemptId: string;
  readonly workItemId: string;
  readonly workerId: string;
  readonly fencingEpoch: number;
  readonly planHash: string;
  readonly actionHash: string;
  readonly invocationHash: string;
  readonly approvalId?: string;
  /**
   * requesterSubject of the work item (the attested actor behind requester
   * "agent"). An approval of ANY approval-gated tool by this actor is
   * self-approval. Required and non-empty for approval-gated tools.
   */
  readonly requesterSubject: string;
  readonly keyId: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

const HASH = /^[a-f0-9]{64}$/u;

/**
 * Durable acs.jc.v1 issuance gate. Must commit BEFORE the capability is
 * signed. Re-derives lease/fencing/plan binding and, for EVERY tool whose
 * manifest entry has `requiresApproval` (privileged_exec, the fs.write tools,
 * start_process/kill_process and git add/commit/fetch/push), requires a
 * consumed approval bound to this exact plan+action. Canonical admin-mode
 * approval is valid for ordinary JC mutations; privileged_exec still requires
 * a human. The requesting actor (requesterSubject) is never a valid approver.
 */
export class SqliteJaceCommanderIssuanceRegistry {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    applyControlPlaneMigrations(this.db);
  }

  close(): void {
    this.db.close();
  }

  catalogHealth(expectedTools: readonly string[]): {
    ok: boolean;
    code?: string;
    missing?: string[];
    unexpected?: string[];
  } {
    try {
      const actual = new Set(
        (this.db.prepare("SELECT tool_name FROM jace_commander_tools").all() as Array<{ tool_name: string }>).map(
          (row) => row.tool_name
        )
      );
      const expected = new Set(expectedTools);
      const missing = [...expected].filter((name) => !actual.has(name)).sort();
      const unexpected = [...actual].filter((name) => !expected.has(name)).sort();
      return missing.length || unexpected.length
        ? { ok: false, code: "jace_commander_catalog_drift", missing, unexpected }
        : { ok: true };
    } catch {
      return { ok: false, code: "jace_commander_catalog_unavailable" };
    }
  }

  recordIssuance(input: JaceCommanderIssuanceBinding): { requestHash: string; approvalId?: string } {
    const policy = jaceCommanderToolPolicy(input.toolName);
    if (!policy) throw new ControlStackError("jace_commander_tool_not_allowlisted", "unknown tool");
    for (const [value, label] of [
      [input.planHash, "planHash"],
      [input.actionHash, "actionHash"],
      [input.invocationHash, "invocationHash"]
    ] as const) {
      if (!HASH.test(value)) throw new ControlStackError("jace_commander_capability_invalid", `${label} is invalid`);
    }
    const issuedMs = Date.parse(input.issuedAt);
    const expiresMs = Date.parse(input.expiresAt);
    if (!(expiresMs > issuedMs) || expiresMs - issuedMs > 30_000) {
      throw new ControlStackError("jace_commander_capability_invalid", "capability expiration is invalid");
    }

    return this.transaction(() => {
      const lease = this.db
        .prepare(
          `SELECT leases.plan_hash, leases.approval_id, leases.expires_at, attempts.current_fencing_epoch, attempts.claimed_by_worker_id, heads.current_plan_hash
          FROM attempt_leases leases
          JOIN execution_attempts attempts ON attempts.attempt_id = leases.attempt_id AND attempts.work_item_id = leases.work_item_id
          JOIN execution_plan_heads heads ON heads.work_item_id = leases.work_item_id
          WHERE leases.lease_id = ? AND leases.attempt_id = ? AND leases.work_item_id = ? AND leases.worker_id = ?
            AND leases.status = 'active' AND leases.expires_at > ?`
        )
        .get(input.leaseId, input.attemptId, input.workItemId, input.workerId, input.issuedAt) as
        | {
            plan_hash: string;
            approval_id: string | null;
            expires_at: string;
            current_fencing_epoch: number;
            claimed_by_worker_id: string | null;
            current_plan_hash: string;
          }
        | undefined;
      if (
        !lease ||
        lease.plan_hash !== input.planHash ||
        lease.expires_at < input.expiresAt ||
        lease.current_plan_hash !== input.planHash ||
        lease.current_fencing_epoch !== input.fencingEpoch ||
        lease.claimed_by_worker_id !== input.workerId
      ) {
        throw new ControlStackError(
          "jace_commander_capability_lease_rejected",
          "lease fencing or plan binding is invalid"
        );
      }

      const requestHash = executionPlanApprovalRequestHash({
        workItemId: input.workItemId,
        planHash: input.planHash,
        actionHash: input.actionHash
      });

      let approvalId: string | undefined;
      let approvedBy: string | undefined;
      if (policy.requiresApproval) {
        if (!input.approvalId || lease.approval_id !== input.approvalId) {
          throw new ControlStackError(
            "jace_commander_approval_rejected",
            "approval does not match the lease-bound approval"
          );
        }
        const approval = this.db
          .prepare(
            `SELECT approval_id, status, request_hash, plan_hash, action_hash, expires_at, consumed_at, approved_by_actor_id
            FROM execution_plan_approvals WHERE work_item_id = ? AND approval_id = ?`
          )
          .get(input.workItemId, lease.approval_id) as
          | {
              approval_id: string;
              status: string;
              request_hash: string;
              plan_hash: string;
              action_hash: string;
              expires_at: string;
              consumed_at: string | null;
              approved_by_actor_id: string;
            }
          | undefined;
        if (
          !approval ||
          approval.status !== "consumed" ||
          !approval.consumed_at ||
          approval.plan_hash !== input.planHash ||
          approval.action_hash !== input.actionHash ||
          approval.request_hash !== requestHash ||
          approval.expires_at < input.expiresAt
        ) {
          throw new ControlStackError(
            "jace_commander_approval_rejected",
            "approval is missing, expired, or mismatched"
          );
        }
        // Fail closed: without a known requester there is no way to rule out
        // self-approval.
        if (typeof input.requesterSubject !== "string" || input.requesterSubject.length === 0) {
          throw new ControlStackError(
            "jace_commander_requester_unknown",
            `${input.toolName} requires a known requester to rule out self-approval`
          );
        }
        if (approval.approved_by_actor_id === input.requesterSubject) {
          throw new ControlStackError(
            "jace_commander_self_approval_denied",
            `${input.toolName} cannot be self-approved`
          );
        }
        if (input.toolName === "gui_action" && approval.approved_by_actor_id === "acs:admin") {
          throw new ControlStackError(
            "jace_commander_gui_admin_approval_denied",
            "native GUI input requires a human approval, not admin auto-approval"
          );
        }
        approvalId = approval.approval_id;
        approvedBy = approval.approved_by_actor_id;
      } else if (lease.approval_id || input.approvalId !== undefined) {
        throw new ControlStackError("jace_commander_approval_rejected", "approval is not permitted for this tool");
      }

      try {
        this.db
          .prepare(
            `INSERT INTO jace_commander_capability_issuances
            (capability_issuance_id, lease_id, attempt_id, work_item_id, runtime_id, tool_name, action_hash, request_hash,
             invocation_hash, approval_id, approved_by_actor_id, key_id, nonce_hash, issued_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            createId("jc_capability"),
            input.leaseId,
            input.attemptId,
            input.workItemId,
            input.runtimeId,
            input.toolName,
            input.actionHash,
            requestHash,
            input.invocationHash,
            approvalId ?? null,
            approvedBy ?? null,
            input.keyId,
            jaceCommanderNonceHash(input.nonce),
            input.issuedAt,
            input.expiresAt
          );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/UNIQUE constraint failed: jace_commander_capability_issuances/u.test(message)) {
          throw new ControlStackError(
            "jace_commander_capability_already_issued",
            "a capability was already issued for this lease/invocation or approval"
          );
        }
        throw error;
      }
      return approvalId ? { requestHash, approvalId } : { requestHash };
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* no active transaction */
      }
      throw error;
    }
  }
}

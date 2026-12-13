import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
  SqliteWorkItemStore,
  defaultExecutionPlanForWorkItem,
  executionActionHash
} from "@agent-control-stack/work-items";
import { afterEach, describe, expect, it } from "vitest";
import { createPolicyEngine } from "./policy.js";
import { createWorkItemTools } from "./tools.js";

const domainTransition = { via: "domain_service" } as const;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function openReleaseFixture(leaseMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), "acs-work-item-release-"));
  dirs.push(dir);
  const dbPath = join(dir, "control.db");
  const store = new SqliteWorkItemStore(dbPath);
  const workItem = store.create({
    title: "Release worker claim",
    requester: "user",
    intent: "verify lease-bound worker release",
    target: {},
    requestedActions: [{ kind: "manual", description: "test release" }],
    risk: "low"
  });
  store.approveWorkItem(workItem.id, domainTransition);
  const claimed = store.claimApprovedWorkItemById(workItem.id, executionActionHash(workItem), "worker-a", {
    allowLegacyClaimForTests: true,
    leaseMs
  });
  if (!claimed) throw new Error("expected approved item to be claimed");
  return { dbPath, store, workItem, claimed, tools: createWorkItemTools(store, createPolicyEngine()) };
}

function expectErrorCode(operation: () => unknown, code: string): void {
  try {
    operation();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

function leaseRows(store: SqliteWorkItemStore, workItemId: string) {
  const db = store as unknown as {
    db: { prepare(sql: string): { all(...values: unknown[]): Array<Record<string, unknown>> } };
  };
  return db.db
    .prepare("SELECT status, worker_id, token_hash, expires_at FROM leases WHERE work_item_id = ?")
    .all(workItemId);
}

describe("work_item.release lease ownership", () => {
  it("uses a stable not-found error code for missing work items", () => {
    const { store, tools } = openReleaseFixture();
    try {
      expectErrorCode(
        () => tools["work_item.release"]({ id: "work_item_missing", workerId: "worker-a", leaseToken: "unused" }),
        "work_item_not_found"
      );
    } finally {
      store.close();
    }
  });

  it("releases only the current worker's valid lease and records an auditable transition", () => {
    const { store, workItem, claimed, tools } = openReleaseFixture();
    try {
      const beforeEvents = store.readEvents().length;
      const result = tools["work_item.release"]({
        id: workItem.id,
        workerId: claimed.workerId,
        leaseToken: claimed.leaseToken
      });
      const after = store.readEvents();
      const leases = leaseRows(store, workItem.id);

      expect(result.ok).toBe(true);
      expect(store.get(workItem.id)?.status).toBe("pending_policy");
      expect(after).toHaveLength(beforeEvents + 1);
      expect(after.at(-1)?.body).toMatchObject({ id: workItem.id, status: "pending_policy", workerId: "worker-a" });
      expect(leases).toHaveLength(1);
      expect(leases[0]).toMatchObject({ status: "revoked", worker_id: "worker-a" });
      expect(JSON.stringify(after)).not.toContain(claimed.leaseToken);
    } finally {
      store.close();
    }
  });

  it("rejects a different worker without mutating the work item or audit chain", () => {
    const { store, workItem, claimed, tools } = openReleaseFixture();
    try {
      const beforeEvents = store.readEvents().length;
      expectErrorCode(
        () => tools["work_item.release"]({ id: workItem.id, workerId: "worker-b", leaseToken: claimed.leaseToken }),
        "worker_lease_actor_mismatch"
      );
      expect(store.get(workItem.id)?.status).toBe("running");
      expect(leaseRows(store, workItem.id)[0]).toMatchObject({ status: "active", worker_id: "worker-a" });
      expect(store.readEvents()).toHaveLength(beforeEvents);
    } finally {
      store.close();
    }
  });

  it("rejects an invalid lease token without mutating the active claim", () => {
    const { store, workItem, tools } = openReleaseFixture();
    try {
      const beforeEvents = store.readEvents().length;
      expectErrorCode(
        () => tools["work_item.release"]({ id: workItem.id, workerId: "worker-a", leaseToken: "A".repeat(43) }),
        "worker_lease_token_mismatch"
      );
      expect(store.get(workItem.id)?.status).toBe("running");
      expect(leaseRows(store, workItem.id)[0]).toMatchObject({ status: "active", worker_id: "worker-a" });
      expect(store.readEvents()).toHaveLength(beforeEvents);
    } finally {
      store.close();
    }
  });

  it("rejects an expired lease token before releasing the claim", async () => {
    const { store, workItem, claimed, tools } = openReleaseFixture(1);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const beforeEvents = store.readEvents().length;
      expectErrorCode(
        () =>
          tools["work_item.release"]({ id: workItem.id, workerId: claimed.workerId, leaseToken: claimed.leaseToken }),
        "worker_lease_expired"
      );
      expect(store.get(workItem.id)?.status).toBe("running");
      expect(leaseRows(store, workItem.id)[0]).toMatchObject({ status: "active", worker_id: "worker-a" });
      expect(store.readEvents()).toHaveLength(beforeEvents);
    } finally {
      store.close();
    }
  });

  it("rejects a stale token after the item has been released and claimed by another worker", () => {
    const { store, workItem, claimed: firstClaim, tools } = openReleaseFixture();
    try {
      expect(
        tools["work_item.release"]({
          id: workItem.id,
          workerId: firstClaim.workerId,
          leaseToken: firstClaim.leaseToken
        }).ok
      ).toBe(true);
      store.approveWorkItem(workItem.id, domainTransition);
      const secondClaim = store.claimApprovedWorkItemById(
        workItem.id,
        executionActionHash(store.get(workItem.id)!),
        "worker-b",
        { allowLegacyClaimForTests: true }
      );
      if (!secondClaim) throw new Error("expected second worker to claim the re-approved item");
      const beforeEvents = store.readEvents().length;

      expectErrorCode(
        () =>
          tools["work_item.release"]({
            id: workItem.id,
            workerId: secondClaim.workerId,
            leaseToken: firstClaim.leaseToken
          }),
        "worker_lease_token_mismatch"
      );
      expect(store.get(workItem.id)?.status).toBe("running");
      expect(leaseRows(store, workItem.id).filter((lease) => lease.status === "active")).toHaveLength(1);
      expect(store.readEvents()).toHaveLength(beforeEvents);
    } finally {
      store.close();
    }
  });

  it("rejects replay after a successful release", () => {
    const { store, workItem, claimed, tools } = openReleaseFixture();
    try {
      expect(
        tools["work_item.release"]({
          id: workItem.id,
          workerId: claimed.workerId,
          leaseToken: claimed.leaseToken
        }).ok
      ).toBe(true);
      const afterFirstRelease = store.readEvents().length;

      expectErrorCode(
        () =>
          tools["work_item.release"]({ id: workItem.id, workerId: claimed.workerId, leaseToken: claimed.leaseToken }),
        "worker_lease_not_active"
      );
      expect(store.get(workItem.id)?.status).toBe("pending_policy");
      expect(store.readEvents()).toHaveLength(afterFirstRelease);
    } finally {
      store.close();
    }
  });

  it("refuses to release attempt-authoritative work through the legacy release tool", () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-work-item-release-attempt-"));
    dirs.push(dir);
    const store = new SqliteWorkItemStore(join(dir, "control.db"));
    const workItem = store.create({
      title: "Attempt-bound claim",
      requester: "user",
      requesterSubject: "actor-user",
      intent: "preserve attempt fencing when a generic release is requested",
      target: { cwd: "/repo" },
      requestedActions: [{ kind: "fs.read", description: "inspect", params: { paths: ["README.md"], write: false } }],
      risk: "low"
    });
    const plan = store.createExecutionPlan({
      workItemId: workItem.id,
      definition: defaultExecutionPlanForWorkItem(workItem),
      createdByActorId: "actor-user"
    });
    const admission = store.admitExecutionPlan(
      {
        workItemId: workItem.id,
        planHash: plan.planHash,
        policyVersion: "acs.policy.v1",
        policyDecisionHash: "1".repeat(64),
        requiresApproval: false,
        admittedByActorId: "policy-gate"
      },
      { via: "policy_gate" }
    );
    try {
      store.approveWorkItem(workItem.id, domainTransition);
      const claimed = store.claimNextApprovedWorkItem("worker-a", {
        attemptAuthority: {
          planHash: plan.planHash,
          admissionId: admission.admissionId,
          policyVersion: admission.policyVersion,
          policyDecisionHash: admission.policyDecisionHash
        }
      });
      if (!claimed?.attemptId) throw new Error("expected an attempt-authoritative claim");
      const tools = createWorkItemTools(store, createPolicyEngine());
      const beforeEvents = store.readEvents().length;

      expectErrorCode(
        () =>
          tools["work_item.release"]({ id: workItem.id, workerId: claimed.workerId, leaseToken: claimed.leaseToken }),
        "attempt_authority_required"
      );
      expect(store.get(workItem.id)?.status).toBe("running");
      expect(store.getAttempt(claimed.attemptId)?.status).toBe("running");
      expect(leaseRows(store, workItem.id).filter((lease) => lease.status === "active")).toHaveLength(1);
      expect(store.readEvents()).toHaveLength(beforeEvents);
    } finally {
      store.close();
    }
  });

  it("serializes concurrent release attempts across independent SQLite connections", async () => {
    const { dbPath, store, workItem, claimed } = openReleaseFixture();
    try {
      const workItemsModuleUrl = pathToFileURL(
        createRequire(import.meta.url).resolve("@agent-control-stack/work-items")
      ).href;
      const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
      const workerSource = `
        const { parentPort, workerData } = require("node:worker_threads");
        (async () => {
          const { SqliteWorkItemStore } = await import(workerData.workItemsModuleUrl);
          const store = new SqliteWorkItemStore(workerData.dbPath);
          try {
            const gate = new Int32Array(workerData.gate);
            const arrival = Atomics.add(gate, 0, 1) + 1;
            if (arrival === 2) {
              Atomics.store(gate, 1, 1);
              Atomics.notify(gate, 1, 2);
            } else {
              const waited = Atomics.wait(gate, 1, 0, 10000);
              if (waited === "timed-out") throw new Error("release race barrier timed out");
            }
            const released = store.releaseWorkItemClaim({
              workItemId: workerData.workItemId,
              workerId: workerData.workerId,
              leaseToken: workerData.leaseToken
            });
            parentPort.postMessage({ ok: true, status: released.status });
          } catch (error) {
            parentPort.postMessage({
              ok: false,
              code: typeof error?.code === "string" ? error.code : "worker_error",
              detail: typeof error?.message === "string" ? error.message.slice(0, 160) : "worker failed"
            });
          } finally {
            store.close();
            parentPort.close();
          }
        })();
      `;
      const runWorker = () =>
        new Promise<{ ok: boolean; status?: string; code?: string }>((resolve, reject) => {
          const worker = new Worker(workerSource, {
            eval: true,
            workerData: {
              dbPath,
              workItemId: workItem.id,
              workerId: claimed.workerId,
              leaseToken: claimed.leaseToken,
              gate,
              workItemsModuleUrl
            }
          });
          let replied = false;
          worker.once("message", (message) => {
            replied = true;
            resolve(message as { ok: boolean; status?: string; code?: string });
          });
          worker.once("error", reject);
          worker.once("exit", (code) => {
            if (!replied) reject(new Error(`release worker exited without reply (${code})`));
          });
        });
      const beforeEvents = store.readEvents().length;
      const results = await Promise.all([runWorker(), runWorker()]);

      expect(
        results.filter((result) => result.ok),
        JSON.stringify(results)
      ).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toHaveLength(1);
      expect(store.get(workItem.id)?.status).toBe("pending_policy");
      expect(store.readEvents()).toHaveLength(beforeEvents + 1);
      expect(leaseRows(store, workItem.id).filter((lease) => lease.status === "active")).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});

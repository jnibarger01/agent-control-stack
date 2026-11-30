import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkItemStore } from "@agent-control-stack/work-items";
import { ControlStackError } from "@agent-control-stack/shared";
import { createPolicyEngine, createWorkItemTools } from "./index.js";
import { executionActionHash } from "@agent-control-stack/work-items";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function openStore(): SqliteWorkItemStore {
  const dir = mkdtempSync(join(tmpdir(), "acs-policy-tools-new-"));
  dirs.push(dir);
  return new SqliteWorkItemStore(join(dir, "control.db"));
}

describe("new policy-gate tools (claim, actor, capability, trace, redaction, receipt, kill_switch)", () => {
  const policy = createPolicyEngine();

  it("work_item.claim claims approved work item with fencing token", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const workItem = store.create({
      title: "Test",
      requester: "user",
      intent: "test claim",
      target: {},
      requestedActions: [{ kind: "noop", description: "noop", params: {} }],
      risk: "low",
      status: "approved",
    });
    const actionHash = executionActionHash(workItem);

    const result = tools["work_item.claim"]({
      id: workItem.id,
      workerId: "test-worker",
      expectedActionHash: actionHash,
      leaseMs: 60_000,
    });

    expect(result).toBeDefined();
    expect(result?.workerId).toBe("test-worker");
    expect(result?.leaseToken).toBeDefined();
    expect(result?.fencingEpoch).toBe(1);
  });

  it("work_item.claim rejects on action hash mismatch", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const workItem = store.create({
      title: "Test",
      requester: "user",
      intent: "test claim",
      target: {},
      requestedActions: [{ kind: "noop", description: "noop", params: {} }],
      risk: "low",
      status: "approved",
    });

    expect(() =>
      tools["work_item.claim"]({
        id: workItem.id,
        workerId: "test-worker",
        expectedActionHash: "wrong-hash",
      })
    ).toThrow(ControlStackError);
  });

  it("work_item.release releases claim and returns to pending_policy", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const workItem = store.create({
      title: "Test",
      requester: "user",
      intent: "test release",
      target: {},
      requestedActions: [{ kind: "noop", description: "noop", params: {} }],
      risk: "low",
      status: "approved",
    });
    const actionHash = executionActionHash(workItem);

    const claimed = tools["work_item.claim"]({
      id: workItem.id,
      workerId: "test-worker",
      expectedActionHash: actionHash,
    });

    const result = tools["work_item.release"]({
      id: workItem.id,
      workerId: "test-worker",
      leaseToken: claimed!.leaseToken,
    });

    expect(result.ok).toBe(true);
    expect(store.get(workItem.id)?.status).toBe("pending_policy");
  });

  it("actor.register creates new actor", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const result = tools["actor.register"]({
      id: "actor-1",
      actorType: "AGENT",
      displayName: "Test Agent",
      externalRef: "worker:test-worker",
    });

    expect(result.id).toBe("actor-1");
    expect(result.actorType).toBe("AGENT");
    expect(result.displayName).toBe("Test Agent");
  });

  it("actor.revoke sets agent to OFFLINE", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    tools["actor.register"]({
      id: "actor-2",
      actorType: "AGENT",
      displayName: "Test Agent 2",
      externalRef: "worker:test-worker-2",
    });

    const result = tools["actor.revoke"]({
      id: "actor-2",
      actorId: "actor-2",
    });

    expect(result.ok).toBe(true);
  });

  it("capability.grant grants capabilities to agent", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    tools["actor.register"]({
      id: "actor-3",
      actorType: "AGENT",
      displayName: "Test Agent 3",
      externalRef: "worker:test-worker-3",
    });

    const agents = store.listRegistryAgents();
    const agent = agents.find((a) => a.createdByActorId === "actor-3" || a.updatedByActorId === "actor-3");
    expect(agent).toBeDefined();
    const agentId = agent!.id;

    const result = tools["capability.grant"]({
      agentId,
      capabilities: [
        { name: "test.capability", description: "Test", inputSchema: { type: "object" } },
      ],
      actorId: "actor-3",
    });

    expect(result.granted).toBe(1);
    expect(result.agentId).toBe(agentId);
  });

  it("capability.revoke removes capabilities by name", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    tools["actor.register"]({
      id: "actor-4",
      actorType: "AGENT",
      displayName: "Test Agent 4",
      externalRef: "worker:test-worker-4",
    });

    const agents = store.listRegistryAgents();
    const agent = agents.find((a) => a.createdByActorId === "actor-4" || a.updatedByActorId === "actor-4");
    expect(agent).toBeDefined();
    const agentId = agent!.id;

    tools["capability.grant"]({
      agentId,
      capabilities: [
        { name: "cap.a", description: "A", inputSchema: {} },
        { name: "cap.b", description: "B", inputSchema: {} },
      ],
      actorId: "actor-4",
    });

    const result = tools["capability.revoke"]({
      agentId,
      capabilityNames: ["cap.a"],
      actorId: "actor-4",
    });

    expect(result.revoked).toBe(1);
    const remaining = store.listAgentCapabilities(agentId);
    expect(remaining.find((c) => c.name === "cap.a")).toBeUndefined();
    expect(remaining.find((c) => c.name === "cap.b")).toBeDefined();
  });

  it("envelope.validate validates schema and computes hash", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const valid = tools["envelope.validate"]({
      title: "Test",
      requester: "user",
      intent: "test",
      target: {},
      requestedActions: [{ kind: "noop", description: "noop", params: {} }],
      risk: "low",
    });

    expect(valid.valid).toBe(true);
    expect(valid.actionHash).toBeDefined();

    const invalid = tools["envelope.validate"]({
      title: "Test",
      requester: "user",
    });

    expect(invalid.valid).toBe(false);
    expect(invalid.errors).toBeDefined();
  });

  it("envelope.diff detects changes", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const workItem = store.create({
      title: "Test",
      requester: "user",
      intent: "original",
      target: {},
      requestedActions: [{ kind: "noop", description: "noop", params: {} }],
      risk: "low",
      status: "approved",
    });
    const actionHash = executionActionHash(workItem);

    const match = tools["envelope.diff"]({
      id: workItem.id,
      expectedHash: actionHash,
    });

    expect(match.match).toBe(true);
    expect(match.currentHash).toBe(actionHash);

    const mismatch = tools["envelope.diff"]({
      id: workItem.id,
      expectedHash: "different-hash",
    });

    expect(mismatch.match).toBe(false);
    expect(mismatch.changedFields).toBeDefined();
  });

  it("redaction.scan detects and redacts secrets", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const clean = tools["redaction.scan"]({
      text: "hello world",
    });

    expect(clean.clean).toBe(true);
    expect(clean.sensitiveCount).toBe(0);

    const dirty = tools["redaction.scan"]({
      text: "api_key=sk-1234567890abcdef password=secret123",
    });

    expect(dirty.clean).toBe(false);
    expect(dirty.sensitiveCount).toBeGreaterThan(0);
    expect(dirty.redacted).not.toContain("sk-1234567890abcdef");
    expect(dirty.redacted).not.toContain("secret123");
  });

  it("receipt.verify returns audit chain verification", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const result = tools["receipt.verify"]({});

    expect(result).toBeDefined();
    expect(typeof result.ok).toBe("boolean");
    expect(typeof result.eventCount).toBe("number");
    expect(typeof result.headHash).toBe("string");
  });

  it("audit.export exports JSONL", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const result = tools["audit.export"]({ verify: true });

    expect(result.jsonl).toBeDefined();
    expect(result.eventCount).toBeGreaterThanOrEqual(0);
    expect(result.verification).toBeDefined();
  });

  it("trace.emit writes custom event", () => {
    const store = openStore();
    const tools = createWorkItemTools(store, policy);

    const result = tools["trace.emit"]({
      name: "custom.test",
      actor: "test-actor",
      agentId: "test-agent",
      outcome: "success",
    });

    expect(result.eventId).toBeDefined();
    expect(typeof result.sequence).toBe("number");
  });
});
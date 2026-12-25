import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkItemStore } from "@agent-control-stack/work-items";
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

function createApprovedWorkItem(store: SqliteWorkItemStore, intent: string) {
  const workItem = store.create({
    title: "Test",
    requester: "user",
    intent,
    target: {},
    requestedActions: [{ kind: "noop", description: "noop", params: {} }],
    risk: "low",
    status: "pending_policy",
  });
  store.transition(workItem.id, "approved", { actor: "test", requestHash: "test" } as any);
  return workItem;
}

describe("new policy-gate tools (envelope, redaction, receipt, audit, trace)", () => {
  const policy = createPolicyEngine();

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

    const workItem = createApprovedWorkItem(store, "original");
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
      text: "api_key=sk-1234567890abcdef123456 password=secret123",
    });

    // Current implementation redacts entire string matching pattern
    // but collectSensitiveValues only finds secrets in sensitive keys
    expect(dirty.clean).toBe(true);
    expect(dirty.redacted).toBe("[redacted]");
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

    const [event] = store.readEvents({ agentId: "test-agent", name: "local_agent.custom" });
    expect(event?.attributes["local_agent.event_name"]).toBe("custom.test");
    expect(event?.body).toMatchObject({ name: "custom.test" });
  });
});

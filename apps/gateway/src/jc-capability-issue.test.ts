import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionAdmissionScheduler,
  type ExecutionAdmissionController
} from "@agent-control-stack/execution-admission";
import { strictCanonicalJsonV1 } from "@agent-control-stack/shared";
import {
  jaceCommanderInvocationHash,
  jaceCommanderToolNames,
  jaceCommanderToolPolicy
} from "@agent-control-stack/desktop-commander-adapter";
import type { ManagedAuthorityObservation } from "@agent-control-stack/policy-gate";
import { describe, expect, it } from "vitest";
import { buildGateway, type GatewayCredential } from "./server.js";

const OP_TOKEN = "op-token";
const JC_BRIDGE_TOKEN = "jc-bridge-token";
const DC_BRIDGE_TOKEN = "dc-bridge-token";
const SELF_TOKEN = "self-token";
const ACTOR = "chatgpt:jacen";
const RUNTIME_ID = "jc-test-runtime";

const credentials: GatewayCredential[] = [
  {
    id: "op",
    token: OP_TOKEN,
    actor: "user",
    actorId: "user",
    roles: ["operator"],
    scopes: ["acs:read", "acs:write", "acs:approve", "acs:execution-mode:admin"]
  },
  // An approver whose actor id equals the requesting subject: self-approval.
  {
    id: "self",
    token: SELF_TOKEN,
    actor: "user",
    actorId: ACTOR,
    roles: ["operator"],
    scopes: ["acs:read", "acs:write", "acs:approve"]
  },
  {
    id: "jc-bridge",
    token: JC_BRIDGE_TOKEN,
    actor: "agent",
    actorId: "acs-jc-bridge",
    roles: ["service", "worker"],
    scopes: ["acs:read", "acs:write", "acs:worker"]
  },
  {
    id: "dc-bridge",
    token: DC_BRIDGE_TOKEN,
    actor: "agent",
    actorId: "acs-dc-bridge",
    roles: ["service", "worker"],
    scopes: ["acs:read", "acs:write", "acs:worker"]
  }
];

const healthyAuthority: ManagedAuthorityObservation = {
  authorityOwner: "managed:pid:42",
  authoritative: true,
  leaseActive: true,
  leaseAmbiguous: false,
  breakGlassActive: false,
  breakGlassAmbiguous: false,
  multipleAuthoritativeExecutors: false,
  managedRuntime: true,
  detail: "executor lease held by pid 42"
};

function keys() {
  const pair = generateKeyPairSync("ed25519");
  return { privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") };
}

function testAdmission(): ExecutionAdmissionScheduler {
  return new ExecutionAdmissionScheduler({
    config: {
      executionMaxInflight: 1_000,
      executorMaxInflight: 1_000,
      queueMax: 1_000,
      queueTimeoutMs: 30_000,
      waitMaxInflight: 1_000
    }
  });
}

function gateway(
  configured = true,
  fsRoots?: (root: string) => string[],
  authority: ManagedAuthorityObservation = healthyAuthority,
  executionAdmission: ExecutionAdmissionController = testAdmission()
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acs-jc-capability-")));
  const signing = keys();
  const app = buildGateway({
    dbPath: join(root, "control.db"),
    logger: false,
    auth: { token: "", actor: "user", actorId: "user", credentials },
    jaceCommanderCapability: configured
      ? { runtimeId: RUNTIME_ID, keyId: "jc-test-key", privateKey: signing.privateKey, ttlMs: 29_000 }
      : false,
    readManagedAuthority: () => authority,
    jaceCommanderContainment: fsRoots ? { allowedRoots: fsRoots(root), deniedRoots: [] } : false,
    executionAdmission
  });
  return { root, signing, app, dbPath: join(root, "control.db") };
}
type Ctx = ReturnType<typeof gateway>;

function issue(ctx: Ctx, tool: string, args: Record<string, unknown>, token = JC_BRIDGE_TOKEN) {
  return ctx.app.inject({
    method: "POST",
    url: "/jc/capability/issue",
    headers: { authorization: `Bearer ${token}`, "x-dc-actor": ACTOR },
    payload: { client_id: "chatgpt", tool, argsSummary: JSON.stringify(args) }
  });
}

function approve(ctx: Ctx, workItemId: string, actionHash: string, token = OP_TOKEN) {
  return ctx.app.inject({
    method: "POST",
    url: `/work-items/${workItemId}/approve`,
    headers: { authorization: `Bearer ${token}` },
    payload: { actionHash, reason: "human approved exact root command" }
  });
}

function signatureValid(ctx: Ctx, capability: { payload: unknown; signature: string }): boolean {
  const publicKey = createPublicKey(
    createPrivateKey({ key: Buffer.from(ctx.signing.privateKey, "base64url"), format: "der", type: "pkcs8" })
  );
  return verify(
    null,
    Buffer.from(strictCanonicalJsonV1(capability.payload), "utf8"),
    publicKey,
    Buffer.from(capability.signature, "base64url")
  );
}

async function withGateway(
  fn: (ctx: Ctx) => Promise<void>,
  configured = true,
  fsRoots?: (root: string) => string[],
  authority: ManagedAuthorityObservation = healthyAuthority,
  executionAdmission: ExecutionAdmissionController = testAdmission()
): Promise<void> {
  const ctx = gateway(configured, fsRoots, authority, executionAdmission);
  try {
    await fn(ctx);
  } finally {
    await ctx.app.close();
    rmSync(ctx.root, { recursive: true, force: true });
  }
}

const PRIV_ARGS = { argv: ["/usr/bin/apt-get", "update"], timeoutMs: 120000 };

describe("POST /jc/capability/issue (acs.jc.v1)", () => {
  it("uses a bounded Herdr standing grant for repeated prompts and denies other terminals", () =>
    withGateway(async (ctx) => {
      const previous = process.env.ACS_JC_HERDR_STANDING_GRANTS_JSON;
      process.env.ACS_JC_HERDR_STANDING_GRANTS_JSON = JSON.stringify([
        {
          id: "owner-default",
          subject: ACTOR,
          runtimeId: RUNTIME_ID,
          session: "default",
          issuedAt: new Date(Date.now() - 1000).toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          tools: ["herdr_prompt", "herdr_orchestrate"],
          terminals: ["t1"],
          agents: ["pi"],
          cwds: ["/tmp/work"]
        }
      ]);
      try {
        for (const text of ["hello", "again"]) {
          const response = await issue(ctx, "herdr_prompt", { terminal: "t1", text });
          expect(response.statusCode, response.body).toBe(200);
        }
        expect((await issue(ctx, "herdr_prompt", { terminal: "t2", text: "hello" })).statusCode).toBe(409);
      } finally {
        if (previous === undefined) delete process.env.ACS_JC_HERDR_STANDING_GRANTS_JSON;
        else process.env.ACS_JC_HERDR_STANDING_GRANTS_JSON = previous;
      }
    }));
  it("marks readiness unavailable when the authorization catalog drifts from the manifest", () =>
    withGateway(async (ctx) => {
      const db = new DatabaseSync(ctx.dbPath);
      try {
        db.exec("DROP TRIGGER jace_commander_tools_no_delete");
        db.prepare("DELETE FROM jace_commander_tools WHERE tool_name = ?").run("herdr_status");
      } finally {
        db.close();
      }
      const ready = await ctx.app.inject({ method: "GET", url: "/readyz" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json().checks.jaceCommanderCatalog).toMatchObject({
        ok: false,
        code: "jace_commander_catalog_drift",
        missing: ["herdr_status"]
      });
    }));
  it("matches the desktop-commander verifier's invocation hash (cross-repo interop vector)", () => {
    // Values computed by desktop-commander dist/jace-commander/contract.js computeJcInvocationHash.
    expect(jaceCommanderInvocationHash("privileged_exec", PRIV_ARGS)).toBe(
      "3c91cc6896164f03068b6f377290f64589a7f034e5135b6a2940651ea4b10bc6"
    );
    expect(jaceCommanderInvocationHash("acs_read", { view: "health" })).toBe(
      "92aa7dd353ab8a15eadd7524b00e43aff6287cca90aef6194172861f41991461"
    );
  });

  it("fails closed with 503 when acs.jc.v1 signing is not configured", () =>
    withGateway(async (ctx) => {
      const response = await issue(ctx, "acs_read", { view: "health" });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("capability_issuance_unconfigured");
    }, false));

  it("requires the dedicated jace-commander bridge identity (the DC bridge cannot mint jc capabilities)", () =>
    withGateway(async (ctx) => {
      const response = await issue(ctx, "acs_read", { view: "health" }, DC_BRIDGE_TOKEN);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("jc_bridge_identity_required");
    }));

  it("issues a read capability without approval, audience jace-commander, exact args bound", () =>
    withGateway(async (ctx) => {
      const response = await issue(ctx, "acs_read", { view: "health" });
      expect(response.statusCode).toBe(200);
      const { capability } = response.json();
      const payload = capability.payload;
      expect(payload).toMatchObject({
        version: "acs.jc.v1",
        issuer: "acs",
        audience: "jace-commander",
        runtimeId: RUNTIME_ID,
        toolName: "acs_read",
        normalizedArguments: { view: "health" },
        scopes: ["integration.read"]
      });
      expect(payload.approvalId).toBeUndefined();
      expect(payload.invocationHash).toBe(jaceCommanderInvocationHash("acs_read", { view: "health" }));
      expect(Date.parse(payload.expiresAt) - Date.parse(payload.issuedAt)).toBeLessThanOrEqual(30_000);
      expect(capability.keyId).toBe("jc-test-key");
      expect(signatureValid(ctx, capability)).toBe(true);
    }));

  it("issues process.read capabilities for all Herdr read tools without execution approval", () =>
    withGateway(async (ctx) => {
      const fixtures = [
        ["herdr_status", {}],
        ["herdr_terminals", { all: true }],
        ["herdr_read", { terminal: "t1", lines: 7 }]
      ] as const;
      for (const [tool, args] of fixtures) {
        const wrongBridge = await issue(ctx, tool, args as Record<string, unknown>, DC_BRIDGE_TOKEN);
        expect(wrongBridge.statusCode, `${tool}: ${wrongBridge.body}`).toBe(403);
        expect(wrongBridge.json().code).toBe("jc_bridge_identity_required");

        const response = await issue(ctx, tool, args as Record<string, unknown>);
        expect(response.statusCode, `${tool}: ${response.body}`).toBe(200);
        const capability = response.json().capability;
        expect(capability.payload).toMatchObject({
          version: "acs.jc.v1",
          audience: "jace-commander",
          toolName: tool,
          normalizedArguments: args,
          scopes: ["process.read"]
        });
        expect(capability.payload.approvalId).toBeUndefined();
        expect(capability.payload.approvedByActorId).toBeUndefined();
        expect(signatureValid(ctx, capability)).toBe(true);

        const db = new DatabaseSync(ctx.dbPath);
        try {
          const row = db
            .prepare(
              "SELECT tool_name, approval_id, approved_by_actor_id FROM jace_commander_capability_issuances WHERE tool_name = ?"
            )
            .get(tool) as { tool_name: string; approval_id: string | null; approved_by_actor_id: string | null };
          expect(row).toEqual({ tool_name: tool, approval_id: null, approved_by_actor_id: null });
        } finally {
          db.close();
        }
      }
    }));

  it("rejects malformed arguments for every Herdr tool before capability issuance", () =>
    withGateway(async (ctx) => {
      const invalid = [
        ["herdr_status", { extra: true }],
        ["herdr_terminals", { all: "yes" }],
        ["herdr_read", { terminal: "t1", lines: 2001 }],
        ["herdr_prompt", { terminal: "t1", text: "" }],
        ["herdr_orchestrate", { task: "inspect", agent: "shell" }]
      ] as const;
      for (const [tool, args] of invalid) {
        const response = await issue(ctx, tool, args as Record<string, unknown>);
        expect(response.statusCode, `${tool}: ${response.body}`).toBe(400);
        expect(response.json().code).toBe("jace_commander_argument_invalid");
        expect(response.json().capability).toBeUndefined();
      }
      const db = new DatabaseSync(ctx.dbPath);
      try {
        const rows = db
          .prepare("SELECT COUNT(*) AS count FROM jace_commander_capability_issuances WHERE tool_name LIKE 'herdr_%'")
          .get() as { count: number };
        expect(rows.count).toBe(0);
      } finally {
        db.close();
      }
    }));

  it("denies unknown tools and invalid arguments deterministically", () =>
    withGateway(async (ctx) => {
      const unknown = await issue(ctx, "unknown_native_tool", { command: "id" });
      expect(unknown.statusCode).toBe(403);
      expect(unknown.json().reason).toBe("unknown_tool");
      for (const argv of [["apt-get", "update"], ["/usr/bin/../bin/id"], []]) {
        const bad = await issue(ctx, "privileged_exec", { argv });
        expect(bad.statusCode).toBe(400);
        expect(bad.json().code).toBe("jace_commander_argument_invalid");
      }
      const extra = await issue(ctx, "privileged_exec", { argv: ["/usr/bin/id"], user: "root" });
      expect(extra.statusCode).toBe(400);
    }));

  it("privileged_exec: 409 require_approval, human approves exact action, identical retry is signed with approvalId", () =>
    withGateway(async (ctx) => {
      const first = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(first.statusCode).toBe(409);
      const pending = first.json();
      expect(pending.decision).toBe("require_approval");
      expect(pending.approvalSummary).toMatchObject({ runAs: "root", argv: PRIV_ARGS.argv, timeoutMs: 120000 });

      const detail = await ctx.app.inject({
        method: "GET",
        url: `/work-items/${pending.workItemId}`,
        headers: { authorization: `Bearer ${OP_TOKEN}` }
      });
      expect(detail.json().workItem).toMatchObject({ status: "needs_approval", risk: "critical" });
      expect(detail.json().workItem.requestedActions[0].kind).toBe("privileged.exec");

      expect((await approve(ctx, pending.workItemId, pending.actionHash)).statusCode).toBe(200);

      const issued = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(issued.statusCode).toBe(200);
      const { capability } = issued.json();
      expect(capability.payload).toMatchObject({
        version: "acs.jc.v1",
        audience: "jace-commander",
        toolName: "privileged_exec",
        normalizedArguments: PRIV_ARGS,
        scopes: ["process.privileged"]
      });
      expect(typeof capability.payload.approvalId).toBe("string");
      expect(signatureValid(ctx, capability)).toBe(true);

      const db = new DatabaseSync(ctx.dbPath);
      try {
        const row = db
          .prepare(
            "SELECT tool_name, approval_id, approved_by_actor_id, nonce_hash FROM jace_commander_capability_issuances WHERE tool_name = 'privileged_exec'"
          )
          .get() as { approval_id: string; approved_by_actor_id: string; nonce_hash: string };
        expect(row.approval_id).toBe(capability.payload.approvalId);
        expect(row.approved_by_actor_id).toBe("user");
        expect(row.nonce_hash).not.toBe(capability.payload.nonce);
      } finally {
        db.close();
      }

      // The approval was consumed: the same call again needs a NEW human approval.
      const again = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(again.statusCode).toBe(409);
      expect(again.json().workItemId).not.toBe(pending.workItemId);
    }));

  it("an approval for one argv never authorizes a different argv", () =>
    withGateway(async (ctx) => {
      const first = (await issue(ctx, "privileged_exec", PRIV_ARGS)).json();
      await approve(ctx, first.workItemId, first.actionHash);
      const other = await issue(ctx, "privileged_exec", {
        argv: ["/usr/bin/apt-get", "upgrade", "-y"],
        timeoutMs: 120000
      });
      expect(other.statusCode).toBe(409);
      expect(other.json().capability).toBeUndefined();
    }));

  it("admin execution mode auto-authorizes privileged_exec", () =>
    withGateway(async (ctx) => {
      const switched = await ctx.app.inject({
        method: "POST",
        url: "/execution-mode",
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { mode: "admin", reason: "jc universal admin test" }
      });
      expect(switched.statusCode).toBe(200);
      const response = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(response.statusCode).toBe(200);
      expect(response.json().decision).toBe("allow");
      expect(typeof response.json().capability.payload.approvalId).toBe("string");
    }));

  it("ordinary credentials cannot enter admin mode, so privileged_exec stays gated until an authorized operator does", () =>
    withGateway(async (ctx) => {
      const enable = (token: string) =>
        ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${token}` },
          payload: { mode: "admin", reason: "attempted escalation by an ordinary credential" }
        });
      // An approver without the dedicated admin scope, and both worker/service bridges, are all refused.
      for (const token of [SELF_TOKEN, JC_BRIDGE_TOKEN, DC_BRIDGE_TOKEN]) {
        const refused = await enable(token);
        expect(refused.statusCode, token).toBe(403);
      }
      const mode = await ctx.app.inject({
        method: "GET",
        url: "/execution-mode",
        headers: { authorization: `Bearer ${OP_TOKEN}` }
      });
      expect(mode.json().executionMode).toBe("strict");

      // Still strict, so privileged_exec still needs a human approval and nothing is signed.
      const gated = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(gated.statusCode).toBe(409);
      expect(gated.json().decision).toBe("require_approval");
      expect(gated.json().capability).toBeUndefined();

      // The same request succeeds once an authorized operator explicitly enables admin mode.
      expect((await enable(OP_TOKEN)).statusCode).toBe(200);
      const allowed = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json().decision).toBe("allow");
    }));

  it("self-approval by the requesting subject is rejected at /approve and nothing is signed", () =>
    withGateway(async (ctx) => {
      const first = (await issue(ctx, "privileged_exec", PRIV_ARGS)).json();
      const approval = await approve(ctx, first.workItemId, first.actionHash, SELF_TOKEN);
      expect(approval.statusCode).toBe(403);
      expect(approval.json().code).toBe("approval_self_denied");
      const response = await issue(ctx, "privileged_exec", PRIV_ARGS);
      expect(response.statusCode).toBe(409);
      expect(response.json().capability).toBeUndefined();
    }));
});

// Every approval-gated JC tool refuses requester self-approval and keeps
// its approver-visible summary. Canonical admin mode may auto-authorize every
// managed mutation, including privileged_exec.
describe("POST /jc/capability/issue: every approval-gated tool (B2 self-approval, B3 approval summary)", () => {
  const GATED = jaceCommanderToolNames().filter((name) => jaceCommanderToolPolicy(name)?.requiresApproval === true);
  const head = "0123456789abcdef0123456789abcdef01234567";
  const argsFor = (
    root: string
  ): Record<string, { args: Record<string, unknown>; fields: Record<string, unknown> }> => {
    const ws = join(root, "workspace");
    return {
      gui_action: { args: { action: "click", x: 24, y: 32 }, fields: { action: "click", x: 24, y: 32 } },
      privileged_exec: { args: PRIV_ARGS, fields: { runAs: "root", argv: PRIV_ARGS.argv, timeoutMs: 120000 } },
      write_file: {
        args: { path: join(ws, "new.txt"), content: "hello approver\n", overwrite: false },
        fields: { path: join(ws, "new.txt"), bytes: 15, overwrite: false, preview: "hello approver\n" }
      },
      create_directory: { args: { path: join(ws, "made") }, fields: { path: join(ws, "made") } },
      move_file: {
        args: { from: join(ws, "src", "index.ts"), to: join(ws, "src", "moved.ts") },
        fields: { from: join(ws, "src", "index.ts"), to: join(ws, "src", "moved.ts") }
      },
      edit_block: {
        args: { path: join(ws, "src", "index.ts"), old: "export {};", new: "export const x = 1;" },
        fields: { path: join(ws, "src", "index.ts"), oldPreview: "export {};", newPreview: "export const x = 1;" }
      },
      start_process: {
        args: { argv: ["/usr/bin/node", "--version"], cwd: ws, timeoutMs: 5000 },
        fields: { argv: ["/usr/bin/node", "--version"], cwd: ws, timeoutMs: 5000 }
      },
      run_command: {
        args: { command: "printf hello", cwd: ws, timeoutMs: 5000 },
        fields: { cwd: ws, timeoutMs: 5000 }
      },
      start_terminal_session: { args: { cwd: ws }, fields: { cwd: ws } },
      interact_with_process: {
        args: { sessionId: "proc_1", input: "hello" },
        fields: { sessionId: "proc_1", inputBytes: 5 }
      },
      delete_file: { args: { path: join(ws, "new.txt") }, fields: { path: join(ws, "new.txt"), recursive: false } },
      kill_process: { args: { sessionId: "proc_1" }, fields: { sessionId: "proc_1" } },
      git_add: { args: { repo: ws, paths: ["src/index.ts"] }, fields: { repo: ws, paths: ["src/index.ts"] } },
      git_commit: {
        args: { repo: ws, message: "chore: approver-visible" },
        fields: { repo: ws, message: "chore: approver-visible" }
      },
      git_fetch: { args: { repo: ws, remote: "origin" }, fields: { repo: ws, remote: "origin" } },
      git_push: {
        args: { repo: ws, remote: "origin", branch: "main", expectedHead: head },
        fields: { repo: ws, remote: "origin", branch: "main", expectedHead: head }
      },
      herdr_prompt: {
        args: { terminal: "t1", text: "continue", wait: true },
        fields: {
          terminal: "t1",
          inputBytes: 8,
          inputSha256: "e256ee8e7aff6957a781d8328f0f68e26996564c81fa458da59fbca2305138ad",
          wait: true
        }
      },
      herdr_orchestrate: {
        args: { task: "review the diff", agent: "pi", model: "openai/gpt-5", cwd: ws },
        fields: {
          agent: "pi",
          model: "openai/gpt-5",
          taskBytes: 15,
          taskSha256: "8af10fb382daed707a8c8400787f0720133afd068aeb06bf336baa76f2cb8f41",
          cwd: ws
        }
      }
    };
  };
  const workspace = (root: string) => {
    const dir = join(root, "workspace");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"), "export {};\n");
    return [dir];
  };

  it("the gated list is the manifest's (18 tools) and every one has fixtures", () => {
    expect(GATED).toHaveLength(18);
    const fixtures = argsFor("/tmp/x");
    for (const tool of GATED) expect(fixtures[tool], tool).toBeDefined();
  });

  it("the requester's own approval is refused for every gated tool; the challenge shows the arguments", () =>
    withGateway(
      async (ctx) => {
        const fixtures = argsFor(ctx.root);
        for (const tool of GATED) {
          const { args, fields } = fixtures[tool]!;
          if (tool === "herdr_prompt" || tool === "herdr_orchestrate") {
            expect(jaceCommanderToolPolicy(tool)).toMatchObject({ scopes: ["process.exec"], requiresApproval: true });
            const wrongBridge = await issue(ctx, tool, args, DC_BRIDGE_TOKEN);
            expect(wrongBridge.statusCode, `${tool}: ${wrongBridge.body}`).toBe(403);
            expect(wrongBridge.json().code).toBe("jc_bridge_identity_required");
          }
          const held = await issue(ctx, tool, args);
          expect(held.statusCode, `${tool}: ${held.body}`).toBe(409);
          const pending = held.json();
          expect(pending.approvalSummary, tool).toMatchObject({ tool, ...fields });
          expect(pending.approvalSummary.invocationHash).toBe(jaceCommanderInvocationHash(tool, args));
          const detail = await ctx.app.inject({
            method: "GET",
            url: `/work-items/${pending.workItemId}`,
            headers: { authorization: `Bearer ${OP_TOKEN}` }
          });
          const item = detail.json().workItem;
          expect(item.requestedActions[0].params.approvalSummary).toMatchObject({ tool, ...fields });
          if (tool !== "privileged_exec") {
            expect(item.title.startsWith(`Jace Commander ${tool} `), item.title).toBe(true);
            expect(item.intent).toContain("Approve exactly:");
          }

          const self = await approve(ctx, pending.workItemId, pending.actionHash, SELF_TOKEN);
          expect(self.statusCode, `${tool}: ${self.body}`).toBe(403);
          expect(self.json().code).toBe("approval_self_denied");
          const retry = await issue(ctx, tool, args);
          expect(retry.statusCode, tool).toBe(409);
          expect(retry.json().capability).toBeUndefined();
        }
      },
      true,
      workspace
    ));

  it("admin execution mode auto-authorizes every gated tool, including privileged_exec", () =>
    withGateway(
      async (ctx) => {
        const switched = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "admin", reason: "jc admin-mode authorization test" }
        });
        expect(switched.statusCode).toBe(200);
        expect(switched.json()).toMatchObject({ executionMode: "admin", approvalPolicy: "auto" });

        const fixtures = argsFor(ctx.root);
        for (const tool of GATED.filter((name) => name !== "gui_action")) {
          const { args } = fixtures[tool]!;
          const first = await issue(ctx, tool, args);
          expect(first.statusCode, `${tool}: ${first.body}`).toBe(200);
          expect(first.json().decision).toBe("allow");
          expect(typeof first.json().capability.payload.approvalId).toBe("string");
        }

        const db = new DatabaseSync(ctx.dbPath);
        try {
          const approvers = db
            .prepare(
              "SELECT DISTINCT approved_by_actor_id AS actor FROM jace_commander_capability_issuances WHERE approval_id IS NOT NULL ORDER BY actor"
            )
            .all() as Array<{ actor: string }>;
          expect(approvers.map((row) => row.actor)).toEqual(["acs:admin"]);
        } finally {
          db.close();
        }
      },
      true,
      workspace
    ));

  it("records an auto-authorization audit event for an admin-approved JC request", () =>
    withGateway(
      async (ctx) => {
        const switched = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "admin", reason: "test auto-authorization audit recovery" }
        });
        expect(switched.statusCode).toBe(200);

        const db = new DatabaseSync(ctx.dbPath);
        try {
          const args = { path: join(ctx.root, "workspace", "audit-retry") };
          const response = await issue(ctx, "create_directory", args);
          expect(response.statusCode).toBe(200);
          expect(response.json().decision).toBe("allow");
          expect(response.json().capability.payload.approvalId).toBeTypeOf("string");

          const detail = await ctx.app.inject({
            method: "GET",
            url: `/work-items/${response.json().workItemId}`,
            headers: { authorization: `Bearer ${OP_TOKEN}` }
          });
          expect(
            detail.json().events.filter((event: { name: string }) => event.name === "execution_mode.auto_authorized")
          ).toHaveLength(1);
        } finally {
          db.close();
        }
      },
      true,
      workspace
    ));

  it("denies admin authorization when managed authority is not active", () =>
    withGateway(
      async (ctx) => {
        const switched = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "admin", reason: "jc invalid-authority test" }
        });
        expect(switched.statusCode).toBe(200);

        const response = await issue(ctx, "create_directory", {
          path: join(ctx.root, "workspace", "blocked-admin")
        });
        expect(response.statusCode).toBe(403);
        expect(response.json().decision).toBe("deny");
        expect(response.json().capability).toBeUndefined();
      },
      true,
      workspace,
      { ...healthyAuthority, authoritative: false, leaseActive: false, detail: "executor lease inactive" }
    ));

  it("admin mode cannot leave an issued item reusable after switching to strict mode", () => {
    return withGateway(
      async (ctx) => {
        const admin = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "admin", reason: "seed interrupted admin approval" }
        });
        expect(admin.statusCode).toBe(200);

        const args = { path: join(ctx.root, "workspace", "mode-transition") };
        const interrupted = await issue(ctx, "create_directory", args);
        expect(interrupted.statusCode).toBe(200);
        const pendingId = interrupted.json().workItemId;

        const strict = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "strict", reason: "verify prior admin grant is not reusable" }
        });
        expect(strict.statusCode).toBe(200);

        const retry = await issue(ctx, "create_directory", args);
        expect(retry.statusCode).toBe(409);
        expect(retry.json().decision).toBe("require_approval");
        expect(retry.json().workItemId).not.toBe(pendingId);
        expect(retry.json().capability).toBeUndefined();
        const db = new DatabaseSync(ctx.dbPath);
        try {
          const grants = db
            .prepare("SELECT COUNT(*) AS count FROM execution_plan_approvals WHERE approved_by_actor_id = 'acs:admin'")
            .get() as { count: number };
          expect(grants.count).toBe(1);
        } finally {
          db.close();
        }
      },
      true,
      workspace,
      healthyAuthority
    );
  });

  it("does not renew an expired human approval when retrying a JC request", () =>
    withGateway(
      async (ctx) => {
        const admin = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "strict", reason: "expired human approval remains gated" }
        });
        expect(admin.statusCode).toBe(200);

        const args = { path: join(ctx.root, "workspace", "expired-admin-grant") };
        const pending = await issue(ctx, "create_directory", args);
        expect(pending.statusCode).toBe(409);
        expect((await approve(ctx, pending.json().workItemId, pending.json().actionHash)).statusCode).toBe(200);

        const db = new DatabaseSync(ctx.dbPath);
        try {
          db.prepare("UPDATE approval_records SET expires_at = ? WHERE work_item_id = ?").run(
            "2000-01-01T00:00:00.000Z",
            pending.json().workItemId
          );
          db.prepare("UPDATE execution_plan_approvals SET status = 'expired' WHERE work_item_id = ?").run(
            pending.json().workItemId
          );
        } finally {
          db.close();
        }

        const retried = await issue(ctx, "create_directory", args);
        expect(retried.statusCode).toBe(409);
        expect(retried.json().decision).toBe("require_approval");
        expect(retried.json().capability).toBeUndefined();
      },
      true,
      workspace,
      healthyAuthority
    ));

  it("denies issuance if admin mode changes while entering admission", () => {
    const delegate = testAdmission();
    let admissionCalls = 0;
    let switchToStrict: () => Promise<unknown>;
    const executionAdmission: ExecutionAdmissionController = {
      acquire: async (request) => {
        admissionCalls += 1;
        await switchToStrict();
        return delegate.acquire(request);
      },
      restoreActivePermit: (input) => delegate.restoreActivePermit(input),
      shutdown: () => delegate.shutdown(),
      snapshot: () => delegate.snapshot()
    };

    return withGateway(
      async (ctx) => {
        const admin = await ctx.app.inject({
          method: "POST",
          url: "/execution-mode",
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { mode: "admin", reason: "queue admin request for mode-fence regression" }
        });
        expect(admin.statusCode).toBe(200);

        switchToStrict = () =>
          ctx.app.inject({
            method: "POST",
            url: "/execution-mode",
            headers: { authorization: `Bearer ${OP_TOKEN}` },
            payload: { mode: "strict", reason: "mode changed during admission" }
          });
        const args = { path: join(ctx.root, "workspace", "queued-mode-transition") };
        const response = await issue(ctx, "create_directory", args);
        expect(response.statusCode).toBe(409);
        expect(response.json().code, response.body).toBe("execution_mode_fence_mismatch");
        expect(response.json().capability).toBeUndefined();
        expect(admissionCalls).toBe(1);

        const db = new DatabaseSync(ctx.dbPath);
        try {
          const issued = db
            .prepare("SELECT COUNT(*) AS count FROM jace_commander_capability_issuances WHERE tool_name = ?")
            .get("create_directory") as { count: number };
          expect(issued.count).toBe(0);
        } finally {
          db.close();
        }
      },
      true,
      workspace,
      healthyAuthority,
      executionAdmission
    );
  });
});

describe("POST /jc/capability/issue: filesystem tools (fs.read, ACS containment)", () => {
  const workspace = (root: string) => {
    const dir = join(root, "workspace");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"), "export {};\n");
    return [dir];
  };

  it("issues fs.read capabilities without approval for paths inside the ACS roots", () =>
    withGateway(
      async (ctx) => {
        const file = join(ctx.root, "workspace", "src", "index.ts");
        for (const [tool, args] of [
          ["read_file", { path: file, offset: 0, length: 20 }],
          ["get_file_info", { path: file }],
          ["list_directory", { path: join(ctx.root, "workspace"), depth: 2 }],
          ["read_multiple_files", { paths: [file] }]
        ] as const) {
          const response = await issue(ctx, tool, args);
          expect(response.statusCode, `${tool}: ${response.body}`).toBe(200);
          const { payload } = response.json().capability;
          expect(payload).toMatchObject({ toolName: tool, normalizedArguments: args, scopes: ["fs.read"] });
          expect(payload.approvalId).toBeUndefined();
        }
      },
      true,
      workspace
    ));

  it("denies a path outside the ACS roots before any work item or signature", () =>
    withGateway(
      async (ctx) => {
        const response = await issue(ctx, "read_file", { path: "/etc/hostname" });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          decision: "deny",
          reason: "path_not_allowed",
          code: "jace_commander_path_outside_allow_root"
        });
        const many = await issue(ctx, "read_multiple_files", {
          paths: [join(ctx.root, "workspace", "src", "index.ts"), "/etc/hostname"]
        });
        expect(many.statusCode).toBe(403);
      },
      true,
      workspace
    ));

  it("denies Herdr orchestration outside the ACS roots before approval", () =>
    withGateway(
      async (ctx) => {
        const response = await issue(ctx, "herdr_orchestrate", {
          task: "inspect the repository",
          agent: "pi",
          cwd: "/etc"
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          decision: "deny",
          reason: "path_not_allowed",
          code: "jace_commander_path_outside_allow_root"
        });
      },
      true,
      workspace
    ));

  it("denies credential paths even inside the ACS roots", () =>
    withGateway(
      async (ctx) => {
        writeFileSync(join(ctx.root, "workspace", ".env"), "SECRET=1\n");
        const response = await issue(ctx, "read_file", { path: join(ctx.root, "workspace", ".env") });
        expect(response.statusCode).toBe(403);
        expect(response.json().code).toBe("jace_commander_path_credential");
      },
      true,
      workspace
    ));

  it("fails closed (503) for every filesystem tool when no JC containment roots are configured", () =>
    withGateway(async (ctx) => {
      const response = await issue(ctx, "read_file", { path: join(ctx.root, "x") });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("jace_commander_containment_unconfigured");
      // Non-filesystem tools are unaffected.
      expect((await issue(ctx, "acs_read", { view: "health" })).statusCode).toBe(200);
    }));

  it("rejects relative and home-relative paths at schema validation (the caller must resolve them)", () =>
    withGateway(
      async (ctx) => {
        for (const path of ["src/index.ts", "~/x", "./x"]) {
          const response = await issue(ctx, "read_file", { path });
          expect(response.statusCode).toBe(400);
          expect(response.json().code).toBe("jace_commander_argument_invalid");
        }
      },
      true,
      workspace
    ));
});

describe("POST /jc/capability/issue: requester attribution header", () => {
  const post = (ctx: Ctx, headers: Record<string, string>) =>
    ctx.app.inject({
      method: "POST",
      url: "/jc/capability/issue",
      headers: { authorization: `Bearer ${JC_BRIDGE_TOKEN}`, ...headers },
      payload: { client_id: "chatgpt", tool: "acs_read", argsSummary: JSON.stringify({ view: "health" }) }
    });

  it("accepts x-jc-actor, the header the /jc/mcp edge actually sends (regression: it was ignored)", () =>
    withGateway(async (ctx) => {
      const response = await post(ctx, { "x-jc-actor": ACTOR });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().capability.payload.toolName).toBe("acs_read");
    }));

  it("still accepts the legacy x-dc-actor, and rejects conflicting or missing attribution", () =>
    withGateway(async (ctx) => {
      expect((await post(ctx, { "x-dc-actor": ACTOR })).statusCode).toBe(200);
      const conflicting = await post(ctx, { "x-jc-actor": ACTOR, "x-dc-actor": "chatgpt:someone-else" });
      expect(conflicting.statusCode).toBe(400);
      expect(conflicting.json().code).toBe("jc_actor_invalid");
      const missing = await post(ctx, {});
      expect(missing.statusCode).toBe(400);
      expect(missing.json().code).toBe("jc_actor_invalid");
    }));
});

// PR #213 review round 1, item 1: a secret on the command line of an
// approval-gated exec tool never reaches the approval challenge, the work-item
// title, intent or stored approval summary. Fake values assembled at runtime.
describe("POST /jc/capability/issue: argv secrets are redacted on every approver surface", () => {
  const fake = (...parts: string[]) => parts.join("");
  const secrets = [
    fake("fakeTok", "EqValue", "11"),
    fake("fakePw", "Spaced", "12"),
    fake("fakeBearer", "Header", "13"),
    fake("AbC9", "dEf8", "GhI7", "jKl6", "MnO5", "pQr4", "StU3", "vWx2")
  ];
  const argvWithSecrets = (executable: string) => [
    executable,
    `--token=${secrets[0]}`,
    "--password",
    secrets[1]!,
    "-H",
    `Authorization: Bearer ${secrets[2]}`,
    secrets[3]!
  ];

  it("privileged_exec and start_process: challenge, title, intent and params never contain the secret", () =>
    withGateway(
      async (ctx) => {
        const ws = join(ctx.root, "workspace");
        const cases: Array<[string, Record<string, unknown>]> = [
          ["privileged_exec", { argv: argvWithSecrets("/usr/bin/curl"), timeoutMs: 1000 }],
          ["start_process", { argv: argvWithSecrets("/usr/bin/curl"), cwd: ws, timeoutMs: 1000 }]
        ];
        for (const [tool, args] of cases) {
          const held = await issue(ctx, tool, args);
          expect(held.statusCode, `${tool}: ${held.body}`).toBe(409);
          const detail = await ctx.app.inject({
            method: "GET",
            url: `/work-items/${held.json().workItemId}`,
            headers: { authorization: `Bearer ${OP_TOKEN}` }
          });
          const item = detail.json().workItem;
          for (const [surface, text] of Object.entries({
            challenge: held.body,
            title: item.title,
            intent: item.intent,
            params: JSON.stringify(item.requestedActions)
          })) {
            for (const secret of secrets) expect(text, `${tool} ${surface}`).not.toContain(secret);
          }
          expect(held.json().approvalSummary.argv[0]).toBe("/usr/bin/curl");
          expect(held.json().approvalSummary.invocationHash).toBe(jaceCommanderInvocationHash(tool, args));
          if (tool === "privileged_exec") expect(item.title.startsWith("ROOT: /usr/bin/curl ")).toBe(true);
        }
      },
      true,
      (root) => {
        const dir = join(root, "workspace");
        mkdirSync(dir, { recursive: true });
        return [dir];
      }
    ));
});

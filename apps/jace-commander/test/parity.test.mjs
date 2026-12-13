#!/usr/bin/env node
/**
 * ADR 0026 parity gate. A golden matrix, derived from the manifest and NOT from
 * the provider/authorizer code under change, that pins today's behavior for the
 * `managed` and `standalone` presets across all 36 tools. Every rollout slice
 * must keep this file green: new authorizers may add rows, never change these.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadJcConfig } from "../dist/config.js";
import { JC_MANIFEST } from "../dist/manifest.generated.js";
import { createJcServer } from "../dist/server.js";
import { makeIssuer, authorityFetch } from "./fixtures/jc-mint.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jc-parity-")));
const issuer = makeIssuer();
const config = loadJcConfig({
  JC_ACS_AUTHORITY_TOKEN: "test-authority-read-token",
  HOME: root,
  JC_STATE_DIR: path.join(root, ".jc"),
  JC_FS_ROOTS: root,
  JC_RUNTIME_ID: "jc-test-runtime",
  JC_ACS_PUBLIC_KEY: issuer.publicKeyB64,
  JC_ACS_KEY_ID: issuer.keyId,
  JC_ACS_URL: 'http://127.0.0.1:9',
  JC_GATEWAY_META_TRUSTED: '1',
  JC_HERDR_OWNER_SUBJECT: 'alice',
});
const helperCalls = [];
async function connect(mode) {
  const server = createJcServer(config, mode, {
    helperAvailable: async () => false,
    invokeHelper: async (request) => { helperCalls.push(request); return { ok: true }; },
    fetchImpl: authorityFetch(issuer),
    // The parity test covers capability authorization, not host Herdr installation.
    herdrHandlers: { status: async () => ({ ok: true, reachable: true, version: 'test-hc', terminalCount: 0 }) },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  return client;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const all = JC_MANIFEST.tools;
const names = all.map((tool) => tool.name);
// Golden standalone set, from the manifest alone (not the code under change).
const standaloneAllowed = all.filter((tool) => !tool.requiresApproval && tool.scopes.every((scope) => scope.endsWith('.read')) && !tool.name.startsWith('herdr_')).map((tool) => tool.name);
const standaloneRefused = names.filter((name) => !standaloneAllowed.includes(name));

const managed = await connect('managed');
const standalone = await connect('standalone');
const secondManagedSession = await connect('managed');

await test('golden: 47 tools, 24 standalone-allowed, 23 refused (Herdr is capability-only)', () => {
  assert.equal(names.length, 47);
  assert.equal(standaloneAllowed.length, 24);
  assert.equal(standaloneRefused.length, 23);
  for (const name of ['herdr_status', 'herdr_terminals', 'herdr_read', 'herdr_prompt', 'herdr_orchestrate']) assert.ok(standaloneRefused.includes(name), name);
});

await test("managed: tools/list is the whole manifest", async () => {
  assert.deepEqual((await managed.listTools()).tools.map((tool) => tool.name).sort(), [...names].sort());
});

await test("managed: with no capability EVERY tool is denied before its handler runs (including liveness tools)", async () => {
  for (const name of names) {
    const result = await managed.callTool({ name, arguments: {}, _meta: { gateway: { sub: 'alice', client_id: 'client' } } });
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.error.code, "JC_CAPABILITY_MISSING", name);
  }
  assert.equal(helperCalls.length, 0);
});

await test("managed: unknown tool and malformed capability keep their codes", async () => {
  const unknown = await managed.callTool({ name: "no_such_tool", arguments: {} });
  assert.equal(unknown.structuredContent.error.code, "unknown_tool");
  const malformed = await managed.callTool({ name: "ping", arguments: {}, _meta: { acsCapability: "nope" } });
  assert.equal(malformed.structuredContent.error.code, "JC_CAPABILITY_MALFORMED");
});

await test("managed: a valid capability for a non-approval tool runs, is single-use, and reports its authorization", async () => {
  const capability = issuer.mint("ping", {});
  const first = await managed.callTool({ name: "ping", arguments: {}, _meta: { acsCapability: capability } });
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  assert.equal(first._meta.jaceCommanderMode, "managed");
  assert.equal(first._meta.acsAuthorization.decision, "granted");
  assert.equal(first._meta.acsAuthorization.version, "acs.jc.v1");
  const replay = await managed.callTool({ name: "ping", arguments: {}, _meta: { acsCapability: capability } });
  assert.equal(replay.structuredContent.error.code, "JC_CAPABILITY_NONCE_REPLAY");
});

await test('managed: a capability replayed from a second MCP session is denied', async () => {
  const args = {};
  const capability = issuer.mint('herdr_status', args);
  const firstSession = await managed.callTool({ name: 'herdr_status', arguments: args, _meta: { gateway: { sub: 'alice', client_id: 'client' }, acsCapability: capability } });
  assert.equal(firstSession.isError, undefined, JSON.stringify(firstSession.structuredContent));
  const secondSession = await secondManagedSession.callTool({ name: 'herdr_status', arguments: args, _meta: { gateway: { sub: 'alice', client_id: 'client' }, acsCapability: capability } });
  assert.equal(secondSession.isError, true);
  assert.equal(secondSession.structuredContent.error.code, 'JC_CAPABILITY_NONCE_REPLAY');
  assert.equal(secondSession._meta.acsAuthorization.decision, 'denied');
});

await test('managed: privileged_exec without a capability never reaches the helper; with one it is delegated to it', async () => {
  const denied = await managed.callTool({ name: 'privileged_exec', arguments: { argv: ['/usr/bin/id'] } });
  assert.equal(denied.structuredContent.error.code, 'JC_CAPABILITY_MISSING');
  assert.equal(denied._meta.acsAuthorization.decision, 'denied');
  assert.equal(helperCalls.length, 0);
  const args = { argv: ["/usr/bin/id"] };
  const delegated = await managed.callTool({
    name: "privileged_exec",
    arguments: args,
    _meta: { acsCapability: issuer.mint("privileged_exec", args) }
  });
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated.structuredContent));
  assert.equal(helperCalls.length, 1);
});

await test("standalone: lists exactly the 24 read-only tools", async () => {
  assert.deepEqual((await standalone.listTools()).tools.map((tool) => tool.name).sort(), [...standaloneAllowed].sort());
});

await test("standalone: every refused tool returns JC_STANDALONE_TOOL_REFUSED, with or without a capability", async () => {
  for (const name of standaloneRefused) {
    for (const meta of [undefined, { acsCapability: issuer.mint(name, {}) }]) {
      const result = await standalone.callTool({ name, arguments: {}, ...(meta ? { _meta: meta } : {}) });
      assert.equal(result.structuredContent.error.code, "JC_STANDALONE_TOOL_REFUSED", name);
      assert.equal(result._meta.acsAuthorization.decision, "refused-standalone", name);
    }
  }
});

await test('standalone: allowed tools need no capability and report not-required', async () => {
  for (const name of ['ping', 'get_config', 'jc_status', 'list_processes']) {
    const result = await standalone.callTool({ name, arguments: {}, _meta: { gateway: { sub: 'alice', client_id: 'client' } } });
    assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(result.structuredContent)}`);
    assert.equal(result._meta.acsAuthorization.decision, "not-required", name);
    assert.equal(result._meta.jaceCommanderMode, "standalone");
  }
});

await managed.close();
await secondManagedSession.close();
await standalone.close();
fs.rmSync(root, { recursive: true, force: true });
console.log(`\njace-commander parity: ${passed} passed`);

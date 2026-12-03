import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProcessRegistry } from '../dist/processes.js';
import { sandboxPolicyFromEnv } from '../dist/sandbox.js';

// read_process_output publishes UTF-16 code-unit cursors and skipped counts (manifest contract).
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-contract-'));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-contract-state-'));
const policy = { roots: [root], deniedRoots: [], workload: {
  policy: sandboxPolicyFromEnv({ homeDir: os.homedir(), stateDir, fsRoots: [root], fsDeniedRoots: [], managed: true }, {}),
  homeDir: os.homedir(), stateDir } };
const registry = createProcessRegistry();
try {
  // U+1F600 is four UTF-8 bytes but two UTF-16 code units.
  const emoji = await registry.run({ command: "printf '\\360\\237\\230\\200'", cwd: root, waitMs: 2000 }, policy, 'alice');
  assert.equal(emoji.stdout, '\u{1F600}');
  assert.equal(emoji.stdoutNextOffset, 2, 'the cursor counts UTF-16 units, not bytes');
  assert.equal(emoji.stdoutSkipped, 0);
  assert.equal(emoji.stdoutNextOffset, emoji.nextStdoutOffset, 'deprecated alias carries the same value');

  // 300000 ASCII units exceed the 262144-unit retention: the reader is told how many were lost.
  const big = await registry.run({ command: "head -c 300000 /dev/zero | tr '\\0' a", cwd: root, waitMs: 5000 }, policy, 'alice');
  assert.equal(big.stdoutNextOffset, 300000);
  assert.equal(big.stdoutSkipped, 300000 - 262144);
  assert.equal(big.stdout.length, 262144);
  assert.equal(big.truncated, true);
  // Finished sessions stay readable for ten minutes, then expire (vendor parity). The clock is moved forward, not waited on.
  const kept = registry.list('alice').processes.filter((p) => p.sessionId === emoji.sessionId);
  assert.equal(kept.length, 1, 'a finished session is listed inside its retention window');
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60_000;
  try {
    assert.equal(registry.list('alice').processes.some((p) => p.sessionId === emoji.sessionId), false, 'expired after retention');
    await assert.rejects(registry.read({ sessionId: emoji.sessionId }, 'alice'), /not found|session/i);
  } finally {
    Date.now = realNow;
  }
  console.log('output contract: UTF-16 cursors and skipped counts PASS');
} finally {
  registry.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
}

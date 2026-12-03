import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHerdrHandlers } from '../dist/jace-commander/herdr.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jc-herdr-test-'));
const bin = path.join(tmp, 'bin');
await fs.mkdir(bin);
const script = path.join(bin, 'hc');
async function fake(body, exit = 0, delay = 0, useStderr = false) {
  const stream = useStderr ? 'process.stderr' : 'process.stdout';
  const bodyJson = body;
  await fs.writeFile(script, `#!${process.execPath}\nconst fs=require('fs'); const out=process.argv[2]==='--version'?'hc 1.2.3':${JSON.stringify(bodyJson)}; fs.writeFileSync(${JSON.stringify(path.join(tmp,'argv.json'))}, JSON.stringify(process.argv.slice(2))); fs.writeFileSync(${JSON.stringify(path.join(tmp,'env.json'))}, JSON.stringify({keys:Object.keys(process.env).sort(),hasSecret:Boolean(process.env.HC_SECRET_TOKEN),socket:process.env.HC_SOCKET})); fs.writeFileSync(${JSON.stringify(path.join(tmp,'pid.json'))}, String(process.pid)); setTimeout(()=>{${stream}.end(out,()=>process.exit(${exit}));},${delay});\n`);
  await fs.chmod(script, 0o700);
}
// A listening herdr-core socket where herdr-core itself would put it: JC never runs hc against a missing core.
const runDir = path.join(tmp, 'run');
const socketPath = path.join(runDir, 'herdr-core', 'default.sock');
await fs.mkdir(path.dirname(socketPath), { recursive: true });
const core = net.createServer();
await new Promise((resolve) => core.listen(socketPath, resolve));
const envFor = (extra = {}) => ({ PATH: bin, XDG_RUNTIME_DIR: runDir, ...extra });
const handlers = createHerdrHandlers({
  env: envFor({ HOME: tmp, XDG_CONFIG_HOME: tmp, HC_TEST_OK: 'yes', HC_AUTH: 'nope', HC_CREDENTIALS: 'nope', HC_TERMINAL_ID: 't9', HC_SECRET_TOKEN: 'never-return-this' }),
  timeoutMs: 15000,
  fsPolicy: { roots: [tmp], deniedRoots: [] }
});
try {
  await fake('{"terminals":[{"id":"t1"}]}');
  const happy = await handlers.terminals({});
  assert.equal(happy.ok, true);
  assert.deepEqual(happy.result, { terminals: [{ id: 't1' }] });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['ls','--json']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'env.json'),'utf8')), {
    // An explicit allowlist: every other HC_* name (HC_AUTH, HC_CREDENTIALS, ...) is dropped,
    // and the socket JC checked is the one hc is told to use.
    keys: ['HC_SESSION', 'HC_SOCKET', 'HOME', 'PATH', 'XDG_CONFIG_HOME'], hasSecret: false, socket: socketPath
  });
  const all = await handlers.terminals({ all: true });
  assert.equal(all.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['ls','--all','--json']);

  const missing = await createHerdrHandlers({ env: envFor({ PATH: '' }) }).terminals({});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.kind, 'hc_missing');

  await fake('{"error":{"kind":"not_found","message":"terminal not found","hint":""}}', 3, 0, true);
  const mapped = await handlers.read({ terminal: 't1' });
  assert.equal(mapped.ok, false);
  assert.equal(mapped.error.kind, 'not_found');

  await fake('{"error":{"kind":"needs_target","message":"choose a terminal"}}', 7, 0, true);
  const needsTarget = await handlers.read({ terminal: 't1' });
  assert.equal(needsTarget.ok, false);
  assert.equal(needsTarget.error.kind, 'needs_target');

  await fake('{"error":{"kind":"core_unreachable","message":"core unavailable"}}', 1, 0, true);
  const unreachable = await handlers.terminals({});
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.error.kind, 'core_unreachable');

  await fake('{"screen":"sample"}');
  const read = await handlers.read({ terminal: 'machine/t1', lines: 0 });
  assert.equal(read.ok, true);
  assert.deepEqual(read.result, { screen: 'sample' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['read','machine/t1','--lines','0','--json']);
  const delivered = { terminal: 't1' };
  const defaulted = await handlers.read(delivered);
  assert.equal(defaulted.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['read','t1','--lines','100','--json']);
  assert.deepEqual(delivered, { terminal: 't1' }, 'the handler must not mutate signed arguments');
  const bounded = await handlers.read({ terminal: 't1', lines: 2000 });
  assert.equal(bounded.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['read','t1','--lines','2000','--json']);

  await fake('not-json-output');
  const malformedList = await handlers.terminals({});
  assert.equal(malformedList.ok, false);
  assert.equal(malformedList.error.kind, 'invalid_output');
  const textRead = await handlers.read({ terminal: 't1' });
  assert.equal(textRead.ok, true, 'read treats stdout as untrusted text when JSON parsing fails');
  assert.equal(textRead.result, 'not-json-output');

  await fake('', 0, 1000);
  const timed = await createHerdrHandlers({ env: envFor(), timeoutMs: 40 }).terminals({});
  assert.equal(timed.ok, false);
  assert.equal(timed.error.kind, 'timeout');
  const timedPid = Number(await fs.readFile(path.join(tmp,'pid.json'),'utf8'));
  assert.throws(() => process.kill(timedPid, 0), { code: 'ESRCH' });

  await fake('x'.repeat(300 * 1024));
  const large = await handlers.terminals({});
  assert.equal(large.ok, true);
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(large.result)) <= 256 * 1024 + 100);

  let spawned = false;
  const injected = createHerdrHandlers({ env: envFor(), onSpawn: () => { spawned = true; } });
  const rejected = await injected.read({ terminal: 't1; rm -rf /' });
  assert.equal(rejected.ok, false);
  assert.equal(spawned, false);
  assert.equal(rejected.error.kind, 'invalid_argument');

  await fake('{"sent":true}');
  const promptArgs = { terminal: 't1', text: 'continue', wait: true, timeoutMs: 3000 };
  const prompt = await handlers.prompt(promptArgs);
  assert.equal(prompt.ok, true);
  assert.deepEqual(prompt.result, { sent: true });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['send','--json','--wait','--timeout','3','--','t1','continue']);
  assert.equal((await handlers.prompt({ terminal: 't1', text: '--help' })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['send','--json','--','t1','--help']);
  assert.deepEqual(promptArgs, { terminal: 't1', text: 'continue', wait: true, timeoutMs: 3000 });

  await fake('{"terminal":"t7"}');
  const orchestrate = await handlers.orchestrate({ task: 'review the diff', agent: 'codex', name: 'jc-review', cwd: tmp, noParent: true, outliveParent: true });
  assert.equal(orchestrate.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['run','--bg','--json','--name','jc-review','--cwd',tmp,'--no-parent','--outlive-parent','--','codex','review the diff']);
  const orchestrateModel = await handlers.orchestrate({ task: 'refactor', agent: 'pi', model: 'openai/gpt-5', cwd: tmp });
  assert.equal(orchestrateModel.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['run','--bg','--json','--cwd',tmp,'--model','openai/gpt-5','--','pi','refactor']);
  assert.equal((await handlers.orchestrate({ task: '--help', agent: 'pi', cwd: tmp })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['run','--bg','--json','--cwd',tmp,'--','pi','--help']);
  const inside = path.join(tmp, 'inside');
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'jc-herdr-outside-'));
  const selected = path.join(tmp, 'selected');
  await fs.mkdir(inside);
  await fs.symlink(inside, selected);
  assert.equal((await handlers.orchestrate({ task: 'review', agent: 'pi', cwd: selected })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['run','--bg','--json','--cwd',inside,'--','pi','review']);
  await fs.rm(selected);
  await fs.symlink(outside, selected);
  await fs.rm(path.join(tmp,'argv.json'));
  const escaped = await handlers.orchestrate({ task: 'review', agent: 'pi', cwd: selected });
  assert.equal(escaped.error?.kind, 'path_not_allowed');
  await assert.rejects(fs.access(path.join(tmp,'argv.json')));
  await fs.rm(outside, { recursive: true, force: true });
  const badModel = await handlers.orchestrate({ task: 'refactor', agent: 'pi', model: 'bad model' });
  assert.equal(badModel.ok, false);
  assert.equal(badModel.error.kind, 'invalid_argument');
  assert.equal((await handlers.orchestrate({ task: 'review', agent: 'pi' })).error?.kind, 'invalid_argument', 'orchestration must bind cwd');

  let orchestrationSpawned = false;
  const guarded = createHerdrHandlers({ env: envFor(), onSpawn: () => { orchestrationSpawned = true; } });
  const badOrchestrate = await guarded.orchestrate({ task: 'review', parent: 't1', noParent: true });
  assert.equal(badOrchestrate.ok, false);
  assert.equal(badOrchestrate.error.kind, 'invalid_argument');
  assert.equal(orchestrationSpawned, false);

  await fake('{"terminals":[]}');
  const status = await handlers.status({});
  assert.equal(status.ok, true);
  assert.equal(status.reachable, true);
  assert.equal(status.version, 'hc 1.2.3');
  assert.equal(status.terminalCount, 0);

  // A waiting prompt with no timeout gets the documented default, passed to hc explicitly.
  await fake('{"sent":true}');
  const defaultWait = await handlers.prompt({ terminal: 't1', text: 'go', wait: true });
  assert.equal(defaultWait.ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmp,'argv.json'),'utf8')), ['send','--json','--wait','--timeout','120','--','t1','go']);

  // The outer kill follows the requested wait, not the short default for other calls.
  await fake('{"sent":true}', 0, 600);
  const shortDefault = createHerdrHandlers({ env: envFor(), timeoutMs: 200 });
  const longTurn = await shortDefault.prompt({ terminal: 't1', text: 'go', wait: true, timeoutMs: 1000 });
  assert.equal(longTurn.ok, true, 'a waiting prompt must not be killed before its own timeout');
  const notWaiting = await shortDefault.terminals({});
  assert.equal(notWaiting.ok, false);
  assert.equal(notWaiting.error.kind, 'timeout');

  // No socket: refuse without starting hc (hc would auto-start a second core).
  let coreSpawned = false;
  const noCore = createHerdrHandlers({ env: envFor({ XDG_RUNTIME_DIR: path.join(tmp, 'empty') }), onSpawn: () => { coreSpawned = true; } });
  const unreachableCore = await noCore.terminals({});
  assert.equal(unreachableCore.ok, false);
  assert.equal(unreachableCore.error.kind, 'core_unreachable');
  assert.equal(coreSpawned, false);

  // HC_SESSION must be folder-safe; HC_SOCKET must be absolute.
  const badSession = await createHerdrHandlers({ env: envFor({ HC_SESSION: '../x' }) }).terminals({});
  assert.equal(badSession.ok, false);
  assert.equal(badSession.error.kind, 'invalid_config');
  const badSocket = await createHerdrHandlers({ env: envFor({ HC_SOCKET: 'relative.sock' }) }).terminals({});
  assert.equal(badSocket.ok, false);
  assert.equal(badSocket.error.kind, 'invalid_config');
  console.log('herdr_argv_never_uses_shell: 22 checks passed');
} finally {
  await new Promise((resolve) => core.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
}

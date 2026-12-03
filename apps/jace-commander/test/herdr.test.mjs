// Herdr handlers: canonical argument checks, explicit env allowlist, socket
// pre-check (JC never starts herdr-core), workload sandbox, and wait timeouts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHerdrHandlers, resolveHerdrSocket, HERDR_DEFAULT_PROMPT_WAIT_MS } from '../dist/herdr.js';
import { validateJcHerdrArguments } from '../dist/herdr-arguments.generated.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jc-herdr-'));
const bin = path.join(tmp, 'bin');
const stateDir = path.join(tmp, 'state');
await fs.mkdir(bin);
await fs.mkdir(stateDir);
const record = (name) => path.join(tmp, name);
const readJson = async (name) => JSON.parse(await fs.readFile(record(name), 'utf8'));

// Fake hc: records argv and env, then prints `body` after `delay` ms.
async function fakeHc(body, { exit = 0, delay = 0 } = {}) {
  const script = path.join(bin, 'hc');
  await fs.writeFile(script, `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(record('argv.json'))}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(record('env.json'))}, JSON.stringify(process.env));
const out = process.argv[2] === '--version' ? 'hc 1.2.3' : ${JSON.stringify(body)};
setTimeout(() => process.stdout.end(out, () => process.exit(${exit})), ${delay});
`);
  await fs.chmod(script, 0o700);
}

// Fake bubblewrap: passes JC's sandbox self-test probe, records the argv JC
// built for a real call, then runs the command after `--` (outside any
// namespace: this checks composition, not isolation).
const fakeBwrap = path.join(tmp, 'fake-bwrap');
await fs.writeFile(fakeBwrap, `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
if (args.includes('jc-probe')) { process.stdout.write('ok\\n'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(record('bwrap.json'))}, JSON.stringify(args));
const inner = args.slice(args.indexOf('--') + 1);
const result = spawnSync(inner[0], inner.slice(1), { stdio: 'inherit', env: process.env });
process.exit(result.status ?? 1);
`);
await fs.chmod(fakeBwrap, 0o700);

const runDir = path.join(tmp, 'run');
const socketPath = path.join(runDir, 'herdr-core', 'default.sock');
await fs.mkdir(path.dirname(socketPath), { recursive: true });
const core = net.createServer();
await new Promise((resolve) => core.listen(socketPath, resolve));

const policy = (overrides = {}) => ({ isolation: 'none', network: 'none', bwrapPath: '/nonexistent/bwrap', hidden: [], readOnly: [], writable: [], ...overrides });
const workload = (overrides = {}) => ({ policy: policy(overrides), homeDir: tmp, stateDir });
const envFor = (extra = {}) => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, XDG_RUNTIME_DIR: runDir, ...extra });

try {
  // 1. Explicit env allowlist: unlisted HC_* names never reach hc; HC_SOCKET is the checked socket.
  await fakeHc('{"terminals":[]}');
  const handlers = createHerdrHandlers({
    env: envFor({ XDG_CONFIG_HOME: tmp, HC_AUTH: 'a', HC_CREDENTIALS: 'c', HC_SCOPE: 's', HC_TERMINAL_ID: 't', HC_TOKEN: 'x', SECRET: 'y' }),
    workload: workload(),
    fsPolicy: { roots: [tmp], deniedRoots: [] }
  });
  const listed = await handlers.terminals({});
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const env = await readJson('env.json');
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith('HC_')).sort(), ['HC_SESSION', 'HC_SOCKET']);
  assert.equal(env.HC_SOCKET, socketPath);
  assert.equal(env.HC_SESSION, 'default');
  for (const key of ['SECRET', 'XDG_RUNTIME_DIR']) assert.equal(env[key], undefined, `${key} must not reach hc`);
  assert.equal(env.XDG_CONFIG_HOME, tmp);

  // 2. Without a workload sandbox nothing runs.
  await fs.rm(record('argv.json'), { force: true });
  const unsandboxed = await createHerdrHandlers({ env: envFor() }).terminals({});
  assert.equal(unsandboxed.ok, false);
  assert.equal(unsandboxed.error.kind, 'JC_SANDBOX_UNAVAILABLE');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run without a sandbox');

  // 3. bwrap configured but unavailable: typed refusal, nothing runs.
  const noBwrap = await createHerdrHandlers({ env: envFor(), workload: workload({ isolation: 'bwrap' }) }).terminals({});
  assert.equal(noBwrap.ok, false);
  assert.equal(noBwrap.error.kind, 'JC_SANDBOX_UNAVAILABLE');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run when the sandbox self-test fails');

  // 4. With bwrap, hc runs under sandboxArgv: no network, cwd /, only the core socket at private /tmp.
  const sandboxed = createHerdrHandlers({ env: envFor(), workload: workload({ isolation: 'bwrap', bwrapPath: fakeBwrap }) });
  const viaBwrap = await sandboxed.read({ terminal: 't1' });
  assert.equal(viaBwrap.ok, true, JSON.stringify(viaBwrap));
  const bwrapArgs = await readJson('bwrap.json');
  assert.ok(bwrapArgs.includes('--unshare-net'), 'hc runs without network');
  assert.ok(bwrapArgs.includes('--unshare-pid'), 'hc runs in its own pid namespace');
  const bind = bwrapArgs.lastIndexOf('--ro-bind');
  assert.ok(bind >= 0 && bwrapArgs[bind + 1] === socketPath && bwrapArgs[bind + 2] === '/tmp/herdr-core/default.sock', 'only the socket is exposed at private /tmp');
  assert.ok(bwrapArgs.includes('--dir') && bwrapArgs[bwrapArgs.indexOf('--dir') + 1] === '/tmp/herdr-core');
  assert.deepEqual(bwrapArgs.slice(bwrapArgs.indexOf('--chdir'), bwrapArgs.indexOf('--chdir') + 2), ['--chdir', '/']);
  assert.deepEqual(bwrapArgs.slice(bwrapArgs.indexOf('--') + 1), ['hc', 'read', 't1', '--lines', '100', '--json']);
  assert.equal((await readJson('env.json')).TMPDIR, '/tmp');
  assert.equal((await readJson('env.json')).HC_SOCKET, '/tmp/herdr-core/default.sock');
  assert.equal((await readJson('env.json')).XDG_RUNTIME_DIR, '/tmp');

  // 5. No socket: refuse without running hc (hc would auto-start a second core).
  await fs.rm(record('argv.json'), { force: true });
  const noCore = await createHerdrHandlers({ env: envFor({ XDG_RUNTIME_DIR: path.join(tmp, 'empty') }), workload: workload() }).terminals({});
  assert.equal(noCore.ok, false);
  assert.equal(noCore.error.kind, 'core_unreachable');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run without a core socket');
  const notASocket = path.join(tmp, 'plain-file.sock');
  await fs.writeFile(notASocket, '');
  const plain = await createHerdrHandlers({ env: envFor({ HC_SOCKET: notASocket }), workload: workload() }).terminals({});
  assert.equal(plain.error?.kind, 'core_unreachable', 'a regular file is not a herdr-core socket');
  const link = path.join(tmp, 'linked.sock');
  await fs.symlink(socketPath, link);
  const linked = await createHerdrHandlers({ env: envFor({ HC_SOCKET: link }), workload: workload() }).terminals({});
  assert.equal(linked.error?.kind, 'core_unreachable', 'a symlink cannot substitute for the checked socket');

  // 6. Invalid HC_SESSION / HC_SOCKET are typed config errors.
  assert.equal((await createHerdrHandlers({ env: envFor({ HC_SESSION: '../x' }), workload: workload() }).terminals({})).error.kind, 'invalid_config');
  assert.equal((await createHerdrHandlers({ env: envFor({ HC_SOCKET: 'rel.sock' }), workload: workload() }).terminals({})).error.kind, 'invalid_config');

  // 7. A missing session socket never falls back to the default session, and a socket owned by another OS uid is refused.
  await fs.rm(record('argv.json'), { force: true });
  const otherSession = await createHerdrHandlers({ env: envFor({ HC_SESSION: 'other' }), workload: workload() }).terminals({});
  assert.equal(otherSession.error?.kind, 'core_unreachable', 'a different session cannot fall back to default.sock');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run without the requested session socket');

  // A second live core session is not interchangeable with the first one.
  // Each session has its own socket and handler, and hc receives only the
  // explicitly selected session and socket.
  const secondSocketPath = path.join(runDir, 'herdr-core', 'second.sock');
  const secondCore = net.createServer();
  await new Promise((resolve) => secondCore.listen(secondSocketPath, resolve));
  try {
    await fakeHc('{"terminals":[{"id":"second-only"}]}');
    const secondSession = createHerdrHandlers({ env: envFor({ HC_SESSION: 'second' }), workload: workload() });
    const secondResult = await secondSession.terminals({});
    assert.equal(secondResult.ok, true, JSON.stringify(secondResult));
    assert.deepEqual(await readJson('argv.json'), ['ls', '--json']);
    assert.equal((await readJson('env.json')).HC_SESSION, 'second');
    assert.equal((await readJson('env.json')).HC_SOCKET, secondSocketPath);
  } finally {
    await new Promise((resolve, reject) => secondCore.close((error) => error ? reject(error) : resolve()));
  }

  const otherUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;
  await fs.rm(record('argv.json'), { force: true });
  const wrongOwner = await createHerdrHandlers({ env: envFor(), workload: workload(), uid: otherUid }).terminals({});
  assert.equal(wrongOwner.error?.kind, 'core_unreachable', 'a socket owned by another OS uid is refused');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run for a socket owned by another OS uid');

  // 8. Socket resolution mirrors herdr-core.
  assert.deepEqual(resolveHerdrSocket({ HC_SOCKET: '/s/x.sock', HC_SESSION: 'w' }, 1000), { ok: true, socket: '/s/x.sock', session: 'w' });
  assert.deepEqual(resolveHerdrSocket({ XDG_RUNTIME_DIR: '/r', HC_SESSION: 'w' }, 1000), { ok: true, socket: '/r/herdr-core/w.sock', session: 'w' });
  assert.deepEqual(resolveHerdrSocket({ HOME: '/h' }, 1000, () => true), { ok: true, socket: '/run/user/1000/herdr-core/default.sock', session: 'default' });
  assert.deepEqual(resolveHerdrSocket({ HOME: '/h' }, 1000, () => false), { ok: true, socket: '/h/.local/state/herdr-core/default/default.sock', session: 'default' });
  assert.deepEqual(resolveHerdrSocket({ HOME: '/h', XDG_STATE_HOME: '/st' }, 1000, () => false), { ok: true, socket: '/st/herdr-core/default/default.sock', session: 'default' });

  // 8. Waiting prompts: explicit --timeout (default applied after validation) and a matching outer kill.
  await fakeHc('{"sent":true}');
  const promptArgs = { terminal: 't1', text: 'go', wait: true };
  assert.equal((await handlers.prompt(promptArgs)).ok, true);
  assert.deepEqual(await readJson('argv.json'), ['send', '--json', '--wait', '--timeout', String(HERDR_DEFAULT_PROMPT_WAIT_MS / 1000), '--', 't1', 'go']);
  assert.equal((await handlers.prompt({ terminal: 't1', text: '--help' })).ok, true);
  assert.deepEqual(await readJson('argv.json'), ['send', '--json', '--', 't1', '--help']);
  assert.equal((await handlers.orchestrate({ task: '--help', agent: 'pi', cwd: tmp })).ok, true);
  assert.deepEqual(await readJson('argv.json'), ['run', '--bg', '--json', '--cwd', tmp, '--', 'pi', '--help']);
  assert.deepEqual(promptArgs, { terminal: 't1', text: 'go', wait: true }, 'signed arguments are never mutated');
  await fakeHc('{"sent":true}', { delay: 600 });
  const shortDefault = createHerdrHandlers({ env: envFor(), workload: workload(), timeoutMs: 200 });
  const longTurn = await shortDefault.prompt({ terminal: 't1', text: 'go', wait: true, timeoutMs: 1000 });
  assert.equal(longTurn.ok, true, 'a waiting prompt is not killed before its own timeout');
  const quick = await shortDefault.terminals({});
  assert.equal(quick.error?.kind, 'timeout', 'calls that do not wait keep the short timeout');
  const sentOnly = await shortDefault.prompt({ terminal: 't1', text: 'go' });
  assert.equal(sentOnly.error?.kind, 'timeout', 'a prompt that does not wait keeps the short timeout');

  // 9. Arguments are checked with the canonical generated validator before anything runs.
  await fs.rm(record('argv.json'), { force: true });
  assert.equal((await handlers.read({ terminal: 't1; rm -rf /' })).error.kind, 'invalid_argument');
  assert.equal((await handlers.orchestrate({ task: 'x', parent: 't1', noParent: true })).error.kind, 'invalid_argument');
  await assert.rejects(fs.access(record('argv.json')));
  assert.equal(validateJcHerdrArguments('herdr_read', { terminal: 't1', lines: 2000 })?.terminal, 't1');
  assert.equal(validateJcHerdrArguments('herdr_read', { terminal: 't1', lines: 2001 }), undefined);
  assert.equal(validateJcHerdrArguments('herdr_orchestrate', { task: 'review', agent: 'pi' }), undefined, 'orchestration must bind a cwd');
  assert.equal(validateJcHerdrArguments('jc_status', {}), undefined);

  // A cwd approved earlier can be swapped before dispatch. Resolve it again
  // under JC roots and pass hc the canonical path, never the swappable link.
  const allowed = path.join(tmp, 'allowed');
  const inside = path.join(allowed, 'inside');
  const outside = path.join(tmp, 'outside');
  await fs.mkdir(inside, { recursive: true });
  await fs.mkdir(outside);
  const selected = path.join(allowed, 'selected');
  await fs.symlink(inside, selected);
  const confined = createHerdrHandlers({ env: envFor(), workload: workload(), fsPolicy: { roots: [allowed], deniedRoots: [] } });
  await fakeHc('{"started":true}');
  assert.equal((await confined.orchestrate({ task: 'review', agent: 'pi', cwd: selected })).ok, true);
  assert.deepEqual(await readJson('argv.json'), ['run', '--bg', '--json', '--cwd', inside, '--', 'pi', 'review']);
  await fs.rm(selected);
  await fs.symlink(outside, selected);
  await fs.rm(record('argv.json'));
  const swapped = await confined.orchestrate({ task: 'review', agent: 'pi', cwd: selected });
  assert.equal(swapped.error?.kind, 'path_not_allowed');
  await assert.rejects(fs.access(record('argv.json')), 'hc must not run after cwd escapes its root');

  console.log('herdr handlers: env allowlist, socket pre-check, sandbox, wait timeouts, canonical validation PASS');
} finally {
  await new Promise((resolve) => core.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
}

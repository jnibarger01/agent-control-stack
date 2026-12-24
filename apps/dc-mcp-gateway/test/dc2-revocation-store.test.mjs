import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ORIGIN = 'https://cachyos-x8664.tailaa6d41.ts.net';
const serverPath = new URL('../server.js', import.meta.url).pathname;

function makeEnv(dir) {
  const keyFile = path.join(dir, 'api-key');
  fs.writeFileSync(keyFile, 'dc2-test-api-key-0123456789\n', { mode: 0o600 });
  return {
    PATH: process.env.PATH,
    GATEWAY_PORT: '0',
    DATA_DIR: dir,
    PUBLIC_ORIGIN: ORIGIN,
    CONSENT_PASSPHRASE: 'secret',
    SIGNING_KEY: 's'.repeat(48),
    DC2_ENABLED: '1',
    DC2_API_KEY_FILE: keyFile,
    DC2_ALLOWED_REDIRECT_URIS: 'https://chatgpt.com/connector_platform_oauth_redirect',
    DC2_ATTESTATION_KEY: 'a'.repeat(48),
  };
}

function refuseStart(dir) {
  return spawnSync(process.execPath, [serverPath], {
    env: makeEnv(dir),
    encoding: 'utf8',
    timeout: 5000,
  });
}

async function startUntilHealthy(dir) {
  const env = makeEnv(dir);
  const probePort = 23000 + Math.floor(Math.random() * 10000);
  env.GATEWAY_PORT = String(probePort);
  const child = spawn(process.execPath, [serverPath], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  let ready = false;
  for (let i = 0; i < 40 && !ready; i += 1) {
    if (child.exitCode !== null) break;
    try { ready = (await fetch(`http://127.0.0.1:${probePort}/healthz`)).ok; }
    catch {
      // Gateway is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { child, ready, output };
}

test('missing revoked-families.json is treated as first-time empty state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-revoke-missing-'));
  const started = await startUntilHealthy(dir);
  try {
    assert.equal(started.ready, true, started.output);
    assert.equal(fs.existsSync(path.join(dir, 'revoked-families.json')), false);
  } finally {
    started.child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valid existing revoked-families.json still loads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-revoke-valid-'));
  fs.writeFileSync(path.join(dir, 'revoked-families.json'), JSON.stringify({
    fam1: { revoked_at: 1, client_id: 'client-1' },
  }), { mode: 0o600 });
  const started = await startUntilHealthy(dir);
  try {
    assert.equal(started.ready, true, started.output);
  } finally {
    started.child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed existing revoked-families.json refuses startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-revoke-malformed-'));
  try {
    fs.writeFileSync(path.join(dir, 'revoked-families.json'), '{not-json', { mode: 0o600 });
    const result = refuseStart(dir);
    assert.equal(result.signal, null, 'gateway must exit instead of hanging after a malformed store');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /revoked-families\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-object existing revoked-families.json refuses startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-revoke-array-'));
  try {
    fs.writeFileSync(path.join(dir, 'revoked-families.json'), '[]', { mode: 0o600 });
    const result = refuseStart(dir);
    assert.equal(result.signal, null, 'gateway must exit instead of hanging after a non-object store');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /revoked-families\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable existing revoked-families.json refuses startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-revoke-unreadable-'));
  try {
    fs.mkdirSync(path.join(dir, 'revoked-families.json'));
    const result = refuseStart(dir);
    assert.equal(result.signal, null, 'gateway must exit instead of hanging after an unreadable store');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /revoked-families\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

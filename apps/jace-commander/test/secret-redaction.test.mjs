#!/usr/bin/env node
import assert from 'node:assert/strict';
import { redactSecrets } from '../dist/secret-redaction.js';

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await test('redactSecrets masks JWTs, Authorization/DPoP headers, PEM keys, and known secrets', () => {
  // Built at runtime so secret scanners do not flag a literal token in the source.
  const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwt = `${b64url({ alg: 'EdDSA' })}.${b64url({ sub: 'u1' })}.c2lnbmF0dXJlLXg`;
  const pemLabel = ['PRIVATE', 'KEY'].join(' ');
  const pem = `-----BEGIN ${pemLabel}-----\nMC4CAQAwBQYDK2VwBCIEINsecretkeybytes\n-----END ${pemLabel}-----`;
  const raw = [
    `Authorization: DPoP ${jwt}`,
    `DPoP: ${jwt}`,
    `refresh_token=rt_secret_12345&code_verifier=cv_secret_987`,
    `{"access_token":"at_1","refresh_token":"rt_2","refresh_proof":"rp_3"}`,
    pem,
    'explicit=my-runtime-secret',
  ].join('\n');

  const redacted = redactSecrets(raw, ['my-runtime-secret']);
  assert.equal(redacted.includes(jwt), false);
  assert.equal(redacted.includes('rt_secret_12345'), false);
  assert.equal(redacted.includes('cv_secret_987'), false);
  assert.equal(redacted.includes('at_1'), false);
  assert.equal(redacted.includes('rt_2'), false);
  assert.equal(redacted.includes('rp_3'), false);
  assert.equal(redacted.includes('MC4CAQAwBQYDK2VwBCIEINsecretkeybytes'), false);
  assert.equal(redacted.includes('my-runtime-secret'), false);
});

console.log(`\njace-commander secret-redaction: ${passed} passed`);

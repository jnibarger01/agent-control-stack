import assert from 'node:assert/strict';
import fs from 'node:fs';
import { redactContext } from '../dist/context-pack.js';
import { loadRedactionVectors } from './fixtures/jc-context-redaction.mjs';

// The same vectors run against the vendor copy (vendor/desktop-commander/test/test-jace-commander-context-pack.js).
const vectors = loadRedactionVectors(JSON.parse(fs.readFileSync(new URL('./fixtures/jc-context-redaction.json', import.meta.url), 'utf8')));
for (const v of vectors) {
  const r = redactContext(v.input);
  for (const s of v.absent ?? []) assert.ok(!r.text.includes(s), `${v.name}: leaked ${JSON.stringify(s)}`);
  for (const s of v.present ?? []) assert.ok(r.text.includes(s), `${v.name}: missing ${JSON.stringify(s)}`);
  if (v.unchanged) assert.equal(r.text, v.input, `${v.name}: false positive`);
  if (v.assignmentCount !== undefined) assert.equal(r.redactions.assignment ?? 0, v.assignmentCount, v.name);
}
// Deeply nested JSON must not throw, and a secret beside the nesting must still be redacted.
assert.doesNotThrow(() => redactContext('['.repeat(10_000) + '0' + ']'.repeat(10_000)));
const secret = ['abcdef', '-deep-1'].join('');
const mixed = `{"token": "${secret}", "deep": ${'['.repeat(10_000)}${']'.repeat(10_000)}}`;
const mixedOut = redactContext(mixed);
assert.ok(!mixedOut.text.includes(secret), 'deep nesting: the secret does not survive');
assert.match(mixedOut.text, /\[REDACTED:assignment\]/u);
// A long run of key characters with no secret word must stay linear (the key matcher used to be quadratic).
{
  const started = Date.now();
  const out = redactContext('a-'.repeat(32_000));
  assert.equal(out.text, 'a-'.repeat(32_000));
  assert.ok(Date.now() - started < 2000, 'key matching must be linear on 64k characters');
}
console.log(`context redaction: ${vectors.length} shared vectors PASS`);

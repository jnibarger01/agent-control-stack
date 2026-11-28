import assert from 'node:assert/strict';
import fs from 'node:fs';
import { redactContext } from '../dist/context-pack.js';
import { loadRedactionVectors } from '../../../tests/fixtures/jc-context-redaction.mjs';

// The same vectors run against the vendor copy (vendor/desktop-commander/test/test-jace-commander-context-pack.js).
const vectors = loadRedactionVectors(JSON.parse(fs.readFileSync(new URL('../../../tests/fixtures/jc-context-redaction.json', import.meta.url), 'utf8')));
for (const v of vectors) {
  const r = redactContext(v.input);
  for (const s of v.absent ?? []) assert.ok(!r.text.includes(s), `${v.name}: leaked ${JSON.stringify(s)}`);
  for (const s of v.present ?? []) assert.ok(r.text.includes(s), `${v.name}: missing ${JSON.stringify(s)}`);
  if (v.unchanged) assert.equal(r.text, v.input, `${v.name}: false positive`);
  if (v.assignmentCount !== undefined) assert.equal(r.redactions.assignment ?? 0, v.assignmentCount, v.name);
}
console.log(`context redaction: ${vectors.length} shared vectors PASS`);

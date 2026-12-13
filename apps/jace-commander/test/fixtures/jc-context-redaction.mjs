// Shared loader for jc-context-redaction.json, used by the vendor and app test suites.
//
// The vectors refer to secret-shaped values by {{name}}. The values are assembled here from
// fragments, so no credential-looking literal is committed. The redaction rules see the same
// text either way.
const SECRETS = {
  horse: ["correct", "-horse-9"].join(""),
  apiKey: ["sk", "-abcdefghijklmnop"].join(""),
  escaped: ["pa", '\\"', "ss-word-99"].join(""),
  escapedTail: ["ss", "-word-99"].join(""),
  nested: ["tok", "-value-12345"].join(""),
  numeric: ["1234", "56789"].join(""),
  assign: ["hunter", "22-xyz"].join(""),
  escapedAssign: ["abcdef", "-secret"].join(""),
  yaml: ["hunter", "22-long"].join(""),
  longCred: ["long-", "credential-value"].join(""),
  firstCred: ["first-", "credential"].join(""),
  secondCred: ["second-", "credential"].join("")
};

export function materialize(text) {
  return text.replace(/\{\{(\w+)\}\}/gu, (_match, name) => {
    if (!(name in SECRETS)) throw new Error(`unknown redaction fixture placeholder: ${name}`);
    return SECRETS[name];
  });
}

export function loadRedactionVectors(json) {
  return json.vectors.map((vector) => ({
    ...vector,
    input: materialize(vector.input),
    absent: (vector.absent ?? []).map(materialize),
    present: (vector.present ?? []).map(materialize)
  }));
}

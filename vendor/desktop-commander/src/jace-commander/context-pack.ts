/**
 * Deterministic context packs (read-only). The same sources and budget always
 * produce the same packHash, so a pack can be replayed and compared.
 *
 * Pipeline, in order:
 *  1. Resolve: file sources are contained to the filesystem roots, read with a
 *     size cap, hashed (sourceSha256), and checked against expectedSha256. A
 *     mismatch is dropped as `stale`: the caller asked for a version that no
 *     longer exists, so it is not silently replaced by the current one.
 *  2. Order: priority descending, then id ascending. Ids are unique.
 *  3. Redact: common secret shapes become [REDACTED:<name>]. Best effort: it
 *     reduces accidental leakage, it is not a data-loss-prevention guarantee.
 *  4. Fence and budget: each item is wrapped in a <context> element carrying its
 *     provenance. Non-operator text has `</context` escaped so it cannot close the
 *     wrapper. An item that does not fit is cut at the largest length that still
 *     fits (marked truncated) if at least MIN_PARTIAL_TOKENS remain; otherwise it
 *     is dropped with reason `budget`.
 *  5. Hash: packHash covers provenance and drop decisions, not wall-clock time.
 *
 * Token counts are estimates (ceil(characters / 4)), not a model tokenizer. The
 * budget is an upper bound on the estimate, which is what keeps it deterministic.
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { openContained, type JcFsPolicy, type OpenedPath } from "./filesystem.js";
import { IntegrationError } from "./integrations.js";

export const CONTEXT_PACK_VERSION = "jc.context-pack.v1";
export const CONTEXT_TRUST_LEVELS = Object.freeze(["operator", "repo", "tool-output", "external"] as const);
export type ContextTrust = (typeof CONTEXT_TRUST_LEVELS)[number];

const CHARS_PER_TOKEN = 4;
/** Characters the `\n\n` join adds between items; reserved per item so `usedTokens` never exceeds the budget. */
const SEPARATOR_CHARS = 2;
const DEFAULT_BUDGET_TOKENS = 8_000;
const MIN_PARTIAL_TOKENS = 64;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SOURCES = 16;

export type DropReason =
  | "missing"
  | "stale"
  | "binary"
  | "oversize"
  | "path_not_allowed"
  | "path_denied"
  | "fs_roots_unconfigured"
  | "read_failed"
  | "budget";

/** One source as the caller described it. */
export interface ContextSourceSpec {
  id: string;
  kind: "file" | "inline";
  path?: string;
  text?: string;
  trust: ContextTrust;
  priority?: number;
  expectedSha256?: string;
}

/** A source after resolution: either usable text, or a drop decision made before budgeting. */
export type ResolvedSource =
  | {
      status: "ok";
      id: string;
      kind: "file" | "inline";
      location: string;
      trust: ContextTrust;
      priority: number;
      text: string;
      sourceSha256: string;
    }
  | {
      status: "dropped";
      id: string;
      kind: "file" | "inline";
      location: string;
      trust: ContextTrust;
      priority: number;
      reason: DropReason;
      sourceSha256?: string;
    };

export interface ContextPackItem {
  id: string;
  kind: "file" | "inline";
  trust: ContextTrust;
  location: string;
  priority: number;
  sourceSha256: string;
  emittedSha256: string;
  redactions: Record<string, number>;
  truncated: boolean;
  tokens: number;
}

export interface ContextPackDrop {
  id: string;
  location: string;
  reason: DropReason;
  sourceSha256?: string;
}

export interface ContextPack {
  version: typeof CONTEXT_PACK_VERSION;
  packHash: string;
  budgetTokens: number;
  usedTokens: number;
  items: ContextPackItem[];
  dropped: ContextPackDrop[];
  rendered: string;
}

const REDACTIONS: ReadonlyArray<{ name: string; pattern: RegExp; replace?: (match: string, ...groups: string[]) => string }> = [
  { name: 'private_key', pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/gu },
  { name: 'bearer', pattern: /Bearer\s+[A-Za-z0-9._~+/-]{8,4096}=*/giu },
  { name: 'openai_key', pattern: /\bsk-[A-Za-z0-9_-]{12,}/gu },
  { name: 'github_token', pattern: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/gu },
  { name: 'slack_token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu },
  { name: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu },
  {
    name: 'url_credentials',
    pattern: /(\b[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s/:@]{1,256}:)[^\s/@]{1,256}@/gu,
    replace: (_match, prefix) => `${prefix}[REDACTED:url_credentials]@`,
  },
  {
    // The secret word must end the key, so `tokenizer = ...` and `password_hint: ...` are not matched. Quoted
    // and backslash-escaped keys and values (JSON inside a larger text) are matched; the value may not be empty.
    name: 'assignment',
    pattern: /(\\?["']?)(\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key))\1(\s*[:=]\s*)(\\?["']?)((?:\\.|[^\\\s"',;]){6,})\4/giu,
    replace: (match, quote, key, separator, valueQuote, value) => {
      // A value that is already a placeholder came from the structured pass; leave it, and do not count it again.
      if (value.startsWith('[REDACTED:')) return match;
      return `${quote}${key}${quote}${separator}${valueQuote}[REDACTED:assignment]${valueQuote}`;
    },
  },
];

/** Keys whose string values are secrets, matched on the normalized key: `auth_token` and `authToken` match, `tokenizer` does not. */
const SECRET_KEY = /(?:password|passwd|secret|token|apikey|accesskey|privatekey)$/u;

function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/**
 * Structured pass over parsed JSON: string values under secret-like keys become placeholders, and string values
 * that are themselves JSON documents are walked too. Other values are returned unchanged.
 */
function redactJsonValue(value: unknown, redactions: Record<string, number>): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const trimmed = value.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const nested = parseJson(trimmed);
      if (nested) {
        const walked = redactJsonValue(nested.value, redactions);
        if (walked.changed) return { value: JSON.stringify(walked.value), changed: true };
      }
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const walked = redactJsonValue(item, redactions);
      changed ||= walked.changed;
      return walked.value;
    });
    return { value: items, changed };
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && child.length > 0 && SECRET_KEY.test(key.toLowerCase().replace(/[^a-z0-9]/gu, ''))) {
        out[key] = '[REDACTED:assignment]';
        redactions.assignment = (redactions.assignment ?? 0) + 1;
        changed = true;
      } else {
        const walked = redactJsonValue(child, redactions);
        out[key] = walked.value;
        changed ||= walked.changed;
      }
    }
    return { value: out, changed };
  }
  return { value, changed: false };
}

/** Redacts known secret shapes; returns the text and how many of each shape were replaced. */
export function redactContext(text: string): { text: string; redactions: Record<string, number> } {
  const redactions: Record<string, number> = {};
  let out = text;
  // A whole-text JSON document is redacted structurally; it is re-serialized only when something was redacted.
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = parseJson(trimmed);
    if (parsed) {
      const walked = redactJsonValue(parsed.value, redactions);
      if (walked.changed) out = JSON.stringify(walked.value, null, 2);
    }
  }
  for (const rule of REDACTIONS) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      // String.replace passes (match, ...groups, offset, input); the last two are not groups.
      const [match = '', ...groups] = args.slice(0, -2) as string[];
      const replacement = rule.replace ? rule.replace(match, ...groups) : `[REDACTED:${rule.name}]`;
      if (replacement !== match) redactions[rule.name] = (redactions[rule.name] ?? 0) + 1;
      return replacement;
    });
  }
  return { text: out, redactions };
}

export function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Estimated tokens: ceil(characters / 4). A budget bound, not a model tokenizer count. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** A cut at `length` must not separate the two halves of an astral character. */
function safeCut(text: string, length: number): number {
  const code = length > 0 ? text.charCodeAt(length - 1) : 0;
  return code >= 0xd800 && code <= 0xdbff ? length - 1 : length;
}

/** `</context` in content would close the wrapper early; escape it in every item, operator included. */
function escapeBody(text: string): string {
  return text.replace(/<(\/?)context/giu, "<\\$1context");
}

/** Attribute values come from callers and file paths; escape them so none can end the attribute. */
function attr(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function wrap(
  item: {
    id: string;
    trust: ContextTrust;
    location: string;
    sourceSha256: string;
    emittedSha256: string;
    truncated: boolean;
  },
  body: string
): string {
  const attrs = [
    `id="${attr(item.id)}"`,
    `trust="${attr(item.trust)}"`,
    `location="${attr(item.location)}"`,
    `source_sha256="${item.sourceSha256}"`,
    `emitted_sha256="${item.emittedSha256}"`,
    ...(item.truncated ? ['truncated="true"'] : [])
  ];
  return `<context ${attrs.join(" ")}>\n${body}\n</context>`;
}

function truncationMarker(omitted: number, total: number): string {
  return `\n[truncated: ${omitted} of ${total} characters omitted]`;
}

/**
 * Pure assembly: the same resolved inputs and budget always give the same pack.
 * Throws only on structural errors (duplicate ids, bad budget); every per-source
 * problem becomes a `dropped` entry.
 */
export function assembleContextPack(
  sources: readonly ResolvedSource[],
  budgetTokens: number = DEFAULT_BUDGET_TOKENS
): ContextPack {
  if (!Number.isInteger(budgetTokens) || budgetTokens < 1)
    throw new IntegrationError("invalid_argument", "budgetTokens must be a positive integer");
  const seen = new Set<string>();
  for (const source of sources) {
    if (seen.has(source.id)) throw new IntegrationError("invalid_argument", `duplicate source id: ${source.id}`);
    seen.add(source.id);
  }

  const ordered = [...sources].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const budgetChars = budgetTokens * CHARS_PER_TOKEN;
  const items: ContextPackItem[] = [];
  const dropped: ContextPackDrop[] = [];
  const parts: string[] = [];
  let usedChars = 0;

  for (const source of ordered) {
    if (source.status === "dropped") {
      dropped.push({
        id: source.id,
        location: source.location,
        reason: source.reason,
        ...(source.sourceSha256 ? { sourceSha256: source.sourceSha256 } : {})
      });
      continue;
    }
    const redacted = redactContext(source.text);
    const fullBody = escapeBody(redacted.text);
    // A separator is charged only between emitted items; parts.join adds none before the first or after the last.
    const separator = parts.length > 0 ? SEPARATOR_CHARS : 0;
    const remaining = budgetChars - usedChars - separator;

    const build = (body: string, truncated: boolean): { wrapped: string; item: ContextPackItem } => {
      const meta = {
        id: source.id,
        trust: source.trust,
        location: source.location,
        sourceSha256: source.sourceSha256,
        emittedSha256: sha256Hex(body),
        truncated
      };
      const wrapped = wrap(meta, body);
      return {
        wrapped,
        item: {
          id: source.id,
          kind: source.kind,
          trust: source.trust,
          location: source.location,
          priority: source.priority,
          sourceSha256: source.sourceSha256,
          emittedSha256: meta.emittedSha256,
          redactions: redacted.redactions,
          truncated,
          tokens: estimateTokens(wrapped)
        }
      };
    };

    let chosen = build(fullBody, false);
    if (chosen.wrapped.length > remaining) {
      // Largest prefix whose wrapped, marked form still fits. Binary search over a monotone size.
      const minTokens = MIN_PARTIAL_TOKENS * CHARS_PER_TOKEN;
      let best: { wrapped: string; item: ContextPackItem } | undefined;
      if (remaining >= minTokens) {
        let lo = 0;
        let hi = fullBody.length;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const cut = safeCut(fullBody, mid);
          const candidate = build(
            fullBody.slice(0, cut) + truncationMarker(fullBody.length - cut, fullBody.length),
            true
          );
          if (candidate.wrapped.length <= remaining) {
            best = candidate;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
      }
      if (!best) {
        dropped.push({ id: source.id, location: source.location, reason: "budget", sourceSha256: source.sourceSha256 });
        continue;
      }
      chosen = best;
    }
    usedChars += chosen.wrapped.length + separator;
    items.push(chosen.item);
    parts.push(chosen.wrapped);
  }

  const rendered = parts.join("\n\n");
  const packHash = sha256Hex(
    JSON.stringify({
      version: CONTEXT_PACK_VERSION,
      budgetTokens,
      items: items.map((item) => [
        item.id,
        item.kind,
        item.trust,
        item.location,
        item.priority,
        item.sourceSha256,
        item.emittedSha256,
        item.truncated,
        item.redactions
      ]),
      dropped: dropped.map((item) => [item.id, item.location, item.reason, item.sourceSha256 ?? null])
    })
  );
  return {
    version: CONTEXT_PACK_VERSION,
    packHash,
    budgetTokens,
    usedTokens: estimateTokens(rendered),
    items,
    dropped,
    rendered
  };
}

function dropReasonOf(error: unknown): DropReason {
  if (error instanceof IntegrationError) {
    if (error.code === "not_found") return "missing";
    if (error.code === "path_not_allowed") return "path_not_allowed";
    if (error.code === "path_denied") return "path_denied";
    if (error.code === "fs_roots_unconfigured") return "fs_roots_unconfigured";
    if (error.code === "permission_denied") return "read_failed";
  }
  return "read_failed";
}

/** Resolves one spec: contains and reads file sources, takes hashes, applies the freshness check. */
/**
 * Uses openContained, not a separate containment check and read: the path is opened once without
 * following symlinks, and the inode actually opened is re-contained. A symlink swapped in after the
 * check is refused rather than read.
 */
export async function resolveContextSource(spec: ContextSourceSpec, policy: JcFsPolicy): Promise<ResolvedSource> {
  const priority = spec.priority ?? 50;
  const base = { id: spec.id, kind: spec.kind, trust: spec.trust, priority };
  if (spec.kind === "inline") {
    const text = spec.text ?? "";
    return { status: "ok", ...base, location: "inline", text, sourceSha256: sha256Hex(text) };
  }
  let opened: OpenedPath;
  try {
    opened = await openContained(spec.path, policy);
  } catch (error) {
    return { status: "dropped", ...base, location: String(spec.path), reason: dropReasonOf(error) };
  }
  const real = opened.real;
  let content: Buffer;
  try {
    if (!opened.stats.isFile()) return { status: "dropped", ...base, location: real, reason: "read_failed" };
    if (opened.stats.size > MAX_FILE_BYTES) return { status: "dropped", ...base, location: real, reason: "oversize" };
    // Bounded read: the file can grow after stat, so count bytes as they arrive and stop at the cap.
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_FILE_BYTES) return { status: "dropped", ...base, location: real, reason: "oversize" };
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    content = Buffer.concat(chunks);
  } catch {
    return { status: "dropped", ...base, location: real, reason: "read_failed" };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
  const sourceSha256 = sha256Hex(content);
  if (content.includes(0)) return { status: "dropped", ...base, location: real, reason: "binary", sourceSha256 };
  if (spec.expectedSha256 !== undefined && spec.expectedSha256 !== sourceSha256) {
    return { status: "dropped", ...base, location: real, reason: "stale", sourceSha256 };
  }
  // Strict decode: bytes that are not UTF-8 are binary for this purpose, not silently replaced with U+FFFD.
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return { status: "dropped", ...base, location: real, reason: "binary", sourceSha256 };
  }
  return { status: "ok", ...base, location: real, text, sourceSha256 };
}

export interface ContextInlineSpec {
  id: string;
  text: string;
  trust: ContextTrust;
  priority?: number;
}

/**
 * The tool's request shape. File sources are a flat `files` list (ACS can contain each path, as it
 * does for every other path argument); `pins` gives expected hashes by path. Inline sources carry
 * their own id and trust.
 */
export interface ContextPackRequest {
  files?: readonly string[];
  pins?: Readonly<Record<string, string>>;
  fileTrust?: ContextTrust;
  inline?: readonly ContextInlineSpec[];
  budgetTokens?: number;
}

/** The read-only tool entry point: resolve every source, then assemble. */
/** Mirrors the canonical ABSOLUTE schema: an absolute path of at most 4096 characters with no NUL. */
function isCanonicalAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") && isAbsolute(value)
  );
}

/** Rejects anything outside the canonical request shape before it reaches assembly or attributes. */
const REQUEST_KEYS = new Set(["files", "pins", "fileTrust", "inline", "budgetTokens"]);
const INLINE_KEYS = new Set(["id", "text", "trust", "priority"]);

function assertContextRequest(request: ContextPackRequest): void {
  for (const key of Object.keys(request)) {
    if (!REQUEST_KEYS.has(key)) throw new IntegrationError("invalid_argument", `unknown field: ${key}`);
  }
  const isTrust = (value: unknown) => (CONTEXT_TRUST_LEVELS as readonly unknown[]).includes(value);
  // Shape before content: the ids below spread and map these fields, so a malformed value must be invalid_argument, not a TypeError.
  if (
    request.files !== undefined &&
    (!Array.isArray(request.files) || request.files.some((file) => !isCanonicalAbsolutePath(file)))
  ) {
    throw new IntegrationError(
      "invalid_argument",
      "files must be a list of absolute paths (at most 4096 characters, no NUL)"
    );
  }
  if (
    request.inline !== undefined &&
    (!Array.isArray(request.inline) || request.inline.some((item) => typeof item !== "object" || item === null))
  ) {
    throw new IntegrationError("invalid_argument", "inline must be a list of source objects");
  }
  if (
    request.pins !== undefined &&
    (typeof request.pins !== "object" || request.pins === null || Array.isArray(request.pins))
  ) {
    throw new IntegrationError("invalid_argument", "pins must be an object of path to sha256 digest");
  }
  const ids = [...(request.files ?? []), ...(request.inline ?? []).map((item) => item.id)];
  if (new Set(ids).size !== ids.length)
    throw new IntegrationError("invalid_argument", "source ids must be unique across files and inline");
  const total = (request.files?.length ?? 0) + (request.inline?.length ?? 0);
  if (total < 1 || total > MAX_SOURCES)
    throw new IntegrationError("invalid_argument", `files and inline must hold 1 to ${MAX_SOURCES} sources in total`);
  if (
    request.budgetTokens !== undefined &&
    (!Number.isInteger(request.budgetTokens) || request.budgetTokens < 1 || request.budgetTokens > 200_000)
  ) {
    throw new IntegrationError("invalid_argument", "budgetTokens must be an integer from 1 to 200000");
  }
  for (const [pinned, digest] of Object.entries(request.pins ?? {})) {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
      throw new IntegrationError("invalid_argument", `pin for ${pinned} must be a sha256 hex digest`);
    if (!(request.files ?? []).includes(pinned))
      throw new IntegrationError("invalid_argument", `pins names a path that is not in files: ${pinned}`);
  }
  if (request.fileTrust !== undefined && !isTrust(request.fileTrust))
    throw new IntegrationError("invalid_argument", "fileTrust is not a known trust level");
  for (const item of request.inline ?? []) {
    for (const key of Object.keys(item)) {
      if (!INLINE_KEYS.has(key)) throw new IntegrationError("invalid_argument", `unknown inline field: ${key}`);
    }
    if (
      typeof item.id !== "string" ||
      item.id.length === 0 ||
      item.id.length > 64 ||
      typeof item.text !== "string" ||
      !isTrust(item.trust)
    ) {
      throw new IntegrationError(
        "invalid_argument",
        "inline entries need an id of 1 to 64 characters, text, and a known trust level"
      );
    }
    if (item.text.length > 65_536)
      throw new IntegrationError("invalid_argument", "inline text is limited to 65536 characters");
    if (item.priority !== undefined && (!Number.isInteger(item.priority) || item.priority < 0 || item.priority > 100)) {
      throw new IntegrationError("invalid_argument", "inline priority must be an integer from 0 to 100");
    }
  }
}

export async function buildContextPack(request: ContextPackRequest, policy: JcFsPolicy): Promise<ContextPack> {
  assertContextRequest(request);
  const files = request.files ?? [];
  const inline = request.inline ?? [];
  const total = files.length + inline.length;
  if (total < 1 || total > MAX_SOURCES) {
    throw new IntegrationError("invalid_argument", `files and inline must hold 1 to ${MAX_SOURCES} sources in total`);
  }
  const pins = request.pins ?? {};
  for (const pinned of Object.keys(pins)) {
    if (!files.includes(pinned))
      throw new IntegrationError("invalid_argument", `pins names a path that is not in files: ${pinned}`);
  }
  const trust = request.fileTrust ?? "repo";
  const resolved = await Promise.all([
    ...files.map((file) =>
      resolveContextSource(
        {
          id: file,
          kind: "file",
          path: file,
          trust,
          priority: 50,
          ...(pins[file] !== undefined ? { expectedSha256: pins[file] } : {})
        },
        policy
      )
    ),
    ...inline.map((item) =>
      resolveContextSource(
        { id: item.id, kind: "inline", text: item.text, trust: item.trust, priority: item.priority },
        policy
      )
    )
  ]);
  return assembleContextPack(resolved, request.budgetTokens ?? DEFAULT_BUDGET_TOKENS);
}

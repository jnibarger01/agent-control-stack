import { isAbsolute, normalize } from "node:path";
import { z } from "zod";
import { jcHerdrArgumentsIssue, type JcHerdrToolName } from "./herdr-arguments.js";

/**
 * Strict per-tool argument schemas for the Jace Commander (`acs.jc.v1`) tool
 * surface. Canonical source: this file. Both ACS
 * (`packages/desktop-commander-adapter`) and Jace Commander itself
 * (`apps/jace-commander`, the independent JC runtime) must validate identical
 * shapes; the root drift test enforces it.
 *
 * Unknown keys are rejected (`z.strictObject`). No defaults or coercion:
 * whatever the caller sends is exactly what gets hashed and signed.
 */

const ID = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u);
// A configured remote name; never a URL, path, or option.
const GIT_REMOTE = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u);
const ABSOLUTE = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value) && !value.includes("\0"), "must be an absolute path");

const CONTEXT_ID = z.string().min(1).max(64);
const CONTEXT_TRUST = z.enum(["operator", "repo", "tool-output", "external"]);
const CONTEXT_PRIORITY = z.number().int().min(0).max(100);
const SHA256_HEX = z.string().regex(/^[a-f0-9]{64}$/u);

// An environment variable name a caller may set for a governed command.
const ENV_NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u);
const ENV_MAP = z
  .record(
    ENV_NAME,
    z
      .string()
      .max(4096)
      .refine((value) => !value.includes("\0"), "env values must not contain NUL")
  )
  .refine((value) => Object.keys(value).length <= 32, "at most 32 environment variables");
function herdrSchema(name: JcHerdrToolName): z.ZodType<Record<string, unknown>> {
  // Same rules the runtimes run (herdr-arguments.ts), reported with the field
  // that broke them so ACS rejects with a usable message.
  return z.custom<Record<string, unknown>>().superRefine((value, ctx) => {
    const found = jcHerdrArgumentsIssue(name, value);
    if (!found) return;
    if (found.unknownKeys) {
      // Same issue shape z.strictObject reports, so unknown keys read as rejected, never stripped.
      ctx.addIssue({ code: "unrecognized_keys", keys: found.unknownKeys, input: value, message: found.message });
    } else {
      ctx.addIssue({ code: "custom", path: found.path ? [found.path] : [], message: found.message });
    }
  });
}
const WAIT_MS = z.number().int().min(0).max(60_000);
const NORMALIZED_ABSOLUTE = ABSOLUTE.refine(
  (value) => normalize(value) === value,
  "must be a normalized absolute path"
);

/** Terminal bounds shared by schema validation and the JC terminal engine. */
export const JC_TERMINAL_LIMITS = Object.freeze({
  maxCommandBytes: 16 * 1024,
  maxInputBytes: 64 * 1024,
  maxCommandTimeoutMs: 600_000,
  maxSessionTimeoutMs: 3_600_000,
  maxWaitMs: 60_000
});

/** Upper bounds shared by schema validation and the JC runtime's own output caps. */
export const JC_FS_LIMITS = Object.freeze({
  /** Max lines one read_file call may return. */
  maxReadLines: 10_000,
  /** Largest positive line offset; negative offsets read from the end (tail). */
  maxReadOffset: 10_000_000,
  /** Max files one read_multiple_files call may read. */
  maxMultipleFiles: 20,
  /** Max recursion depth for list_directory. */
  maxListDepth: 5,
  /** Max entries list_directory returns before truncating. */
  maxListEntries: 2_000
});

export const JC_TOOL_NAMES = Object.freeze([
  "jc_status",
  "acs_read",
  "acs_submit_mission",
  "swarm_read",
  "visualizer_read",
  "mission_router_list",
  "looptrace_verify",
  "privileged_exec",
  "gui_screenshot",
  "gui_action",
  "list_directory",
  "get_file_info",
  "read_file",
  "read_multiple_files",
  "start_search",
  "get_more_search_results",
  "list_searches",
  "stop_search",
  "context_pack",
  "write_file",
  "create_directory",
  "move_file",
  "edit_block",
  "start_process",
  "read_process_output",
  "kill_process",
  "list_processes",
  "run_command",
  "start_terminal_session",
  "interact_with_process",
  "delete_file",
  "git_status",
  "git_diff",
  "git_log",
  "git_branch",
  "git_show",
  "git_add",
  "git_commit",
  "git_fetch",
  "git_push",
  "jc_doctor",
  "ping",
  "get_config",
  "herdr_status",
  "herdr_terminals",
  "herdr_read",
  "herdr_prompt",
  "herdr_orchestrate"
] as const);
export type JcToolName = (typeof JC_TOOL_NAMES)[number];

export const JC_TOOL_ARGUMENT_SCHEMAS: Readonly<Record<JcToolName, z.ZodType>> = Object.freeze({
  jc_status: z.strictObject({}),
  acs_read: z.strictObject({
    view: z.enum(["health", "work-items", "work-item"]),
    id: ID.optional(),
    status: z.string().min(1).max(64).optional()
  }),
  acs_submit_mission: z.strictObject({
    title: z.string().min(1).max(200),
    intent: z.string().min(1).max(8000),
    target: z.record(z.string(), z.unknown()),
    requestedActions: z.array(z.record(z.string(), z.unknown())).max(32).optional(),
    risk: z.enum(["low", "medium", "high", "critical"]).optional(),
    correlationId: ID.optional()
  }),
  swarm_read: z.strictObject({
    view: z.enum(["health", "mission-control", "runs", "status", "task"]),
    taskId: ID.optional()
  }),
  visualizer_read: z.strictObject({
    view: z.enum(["system-status", "runtimes", "executions", "approvals", "alerts", "agents"])
  }),
  mission_router_list: z.strictObject({}),
  looptrace_verify: z.strictObject({ path: ABSOLUTE }),
  privileged_exec: z.strictObject({
    argv: z
      .array(
        z
          .string()
          .max(8192)
          .refine((value) => !value.includes("\0"), "argv entries must not contain NUL")
      )
      .min(1)
      .max(256)
      .refine(
        (argv) => isAbsolute(argv[0]!) && normalize(argv[0]!) === argv[0],
        "argv[0] must be a normalized absolute path"
      ),
    cwd: ABSOLUTE.optional(),
    timeoutMs: z.number().int().min(1).max(600_000).optional(),
    stdin: z
      .string()
      .max(64 * 1024)
      .optional()
  }),
  gui_screenshot: z.strictObject({}),
  gui_action: z
    .strictObject({
      action: z.enum(["click", "move", "drag", "type", "key", "scroll"]),
      x: z.number().int().min(0).max(8191).optional(),
      y: z.number().int().min(0).max(8191).optional(),
      toX: z.number().int().min(0).max(8191).optional(),
      toY: z.number().int().min(0).max(8191).optional(),
      text: z
        .string()
        .min(1)
        .max(2048)
        .refine((v) => !v.includes("\0"))
        .optional(),
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      amount: z.number().int().min(1).max(15).optional()
    })
    .superRefine((value, ctx) => {
      const required: Record<string, string[]> = {
        click: ["x", "y"],
        move: ["x", "y"],
        drag: ["x", "y", "toX", "toY"],
        type: ["text"],
        key: ["text"],
        scroll: ["direction", "amount"]
      };
      const provided = Object.keys(value)
        .filter((name) => name !== "action")
        .sort();
      const expected = required[value.action]!.slice().sort();
      if (provided.join(",") !== expected.join(","))
        ctx.addIssue({ code: "custom", message: "arguments must match the exact GUI action" });
      if (value.action === "key" && value.text !== undefined && !/^[A-Za-z0-9_+]{1,48}$/.test(value.text))
        ctx.addIssue({ code: "custom", message: "invalid key chord" });
    }),
  // Filesystem (read-only, fs.read). Paths must already be absolute: the
  // caller (CLI or MCP client) resolves `~` and relative paths before the
  // call, so the exact string ACS signs is the exact string JC contains and
  // reads. ACS and JC both check containment; neither trusts the other.
  list_directory: z.strictObject({
    path: ABSOLUTE,
    depth: z.number().int().min(1).max(JC_FS_LIMITS.maxListDepth).optional()
  }),
  get_file_info: z.strictObject({ path: ABSOLUTE }),
  read_file: z.strictObject({
    path: ABSOLUTE,
    offset: z.number().int().min(-JC_FS_LIMITS.maxReadOffset).max(JC_FS_LIMITS.maxReadOffset).optional(),
    length: z.number().int().min(1).max(JC_FS_LIMITS.maxReadLines).optional()
  }),
  read_multiple_files: z.strictObject({
    paths: z.array(ABSOLUTE).min(1).max(JC_FS_LIMITS.maxMultipleFiles)
  }),
  start_search: z.strictObject({
    path: ABSOLUTE,
    pattern: z.string().min(1).max(256),
    mode: z.enum(["filename", "content"]),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    fileFilter: z.string().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(100).optional()
  }),
  get_more_search_results: z.strictObject({
    searchId: ID,
    limit: z.number().int().min(1).max(100).optional()
  }),
  list_searches: z.strictObject({}),
  stop_search: z.strictObject({ searchId: ID }),
  write_file: z.strictObject({
    path: ABSOLUTE,
    content: z.string().max(256 * 1024),
    overwrite: z.boolean().optional(),
    encoding: z.enum(["utf8", "base64"]).optional()
  }),
  delete_file: z.strictObject({ path: ABSOLUTE, recursive: z.boolean().optional() }),
  create_directory: z.strictObject({ path: ABSOLUTE, recursive: z.boolean().optional() }),
  move_file: z.strictObject({ from: ABSOLUTE, to: ABSOLUTE }),
  edit_block: z.strictObject({
    path: ABSOLUTE,
    old: z.string().min(1).max(8192),
    new: z.string().max(8192)
  }),
  start_process: z.strictObject({
    argv: z.array(z.string().min(1).max(1024)).min(1).max(32),
    cwd: ABSOLUTE,
    timeoutMs: z.number().int().min(1).max(600_000).optional()
  }),
  context_pack: z
    .strictObject({
      files: z.array(ABSOLUTE).max(16).optional(),
      pins: z.record(z.string(), SHA256_HEX).optional(),
      fileTrust: CONTEXT_TRUST.optional(),
      inline: z
        .array(
          z.strictObject({
            id: CONTEXT_ID,
            text: z.string().max(65_536),
            trust: CONTEXT_TRUST,
            priority: CONTEXT_PRIORITY.optional()
          })
        )
        .max(16)
        .optional(),
      budgetTokens: z.number().int().min(1).max(200_000).optional()
    })
    .refine((args) => {
      const total = (args.files?.length ?? 0) + (args.inline?.length ?? 0);
      return total >= 1 && total <= 16;
    }, "files and inline must hold 1 to 16 sources in total")
    .refine((args) => {
      const ids = [...(args.files ?? []), ...(args.inline ?? []).map((item) => item.id)];
      return new Set(ids).size === ids.length;
    }, "source ids must be unique across files and inline")
    .refine(
      (args) => Object.keys(args.pins ?? {}).every((pinned) => (args.files ?? []).includes(pinned)),
      "pins may only name paths listed in files"
    ),
  read_process_output: z.strictObject({
    sessionId: ID,
    offset: z.number().int().min(0).optional(),
    stdoutOffset: z.number().int().min(0).optional(),
    stderrOffset: z.number().int().min(0).optional(),
    waitMs: WAIT_MS.optional()
  }),
  run_command: z.strictObject({
    command: z
      .string()
      .min(1)
      .max(16 * 1024)
      .refine((value) => !value.includes("\0"), "command must not contain NUL"),
    cwd: ABSOLUTE,
    shell: NORMALIZED_ABSOLUTE.optional(),
    timeoutMs: z.number().int().min(1).max(600_000).optional(),
    env: ENV_MAP.optional(),
    pty: z.boolean().optional(),
    waitMs: WAIT_MS.optional()
  }),
  start_terminal_session: z.strictObject({
    cwd: ABSOLUTE,
    shell: NORMALIZED_ABSOLUTE.optional(),
    timeoutMs: z.number().int().min(1).max(3_600_000).optional(),
    env: ENV_MAP.optional()
  }),
  interact_with_process: z.strictObject({
    sessionId: ID,
    input: z.string().max(64 * 1024),
    waitMs: WAIT_MS.optional()
  }),
  list_processes: z.strictObject({}),
  kill_process: z.strictObject({ sessionId: ID.optional(), pid: z.number().int().positive().optional() }),
  git_status: z.strictObject({ repo: ABSOLUTE }),
  git_diff: z.strictObject({
    repo: ABSOLUTE,
    staged: z.boolean().optional(),
    path: z.string().min(1).max(1024).optional()
  }),
  git_log: z.strictObject({ repo: ABSOLUTE, limit: z.number().int().min(1).max(100).optional() }),
  git_branch: z.strictObject({ repo: ABSOLUTE }),
  git_show: z.strictObject({
    repo: ABSOLUTE,
    rev: z.union([z.literal("HEAD"), z.string().regex(/^[a-f0-9]{40}$/u)]).optional()
  }),
  git_add: z.strictObject({ repo: ABSOLUTE, paths: z.array(z.string().min(1).max(1024)).min(1).max(50) }),
  git_commit: z.strictObject({ repo: ABSOLUTE, message: z.string().min(1).max(500) }),
  git_fetch: z.strictObject({ repo: ABSOLUTE, remote: GIT_REMOTE.optional() }),
  git_push: z.strictObject({
    repo: ABSOLUTE,
    expectedHead: z.string().regex(/^[a-f0-9]{40}$/u),
    remote: GIT_REMOTE.optional(),
    branch: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u)
      .optional()
  }),
  jc_doctor: z.strictObject({}),
  ping: z.strictObject({}),
  get_config: z.strictObject({}),
  // Herdr rules live in one dependency-free file that both JC runtimes embed
  // byte-for-byte (scripts/jc-tool-manifest.ts); these schemas only wrap it.
  herdr_status: herdrSchema("herdr_status"),
  herdr_terminals: herdrSchema("herdr_terminals"),
  herdr_read: herdrSchema("herdr_read"),
  herdr_prompt: herdrSchema("herdr_prompt"),
  herdr_orchestrate: herdrSchema("herdr_orchestrate")
});

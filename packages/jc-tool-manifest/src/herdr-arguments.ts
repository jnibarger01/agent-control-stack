/**
 * Canonical argument rules for the capability-only Herdr tools.
 *
 * This file is the single definition. It has no imports on purpose:
 * scripts/jc-tool-manifest.ts copies it byte-for-byte into both Jace Commander
 * runtimes (herdr-arguments.generated.ts), and JC_TOOL_ARGUMENT_SCHEMAS wraps
 * the same function, so ACS can never sign Herdr arguments that a runtime
 * rejects, or the other way round. `npm run jc-contracts:check` fails on drift.
 *
 * The validator never adds defaults: the signed argument set must stay exactly
 * what the caller delivered. Handlers apply defaults after verification.
 */

export const JC_HERDR_TOOL_NAMES = Object.freeze([
  "herdr_status",
  "herdr_terminals",
  "herdr_read",
  "herdr_prompt",
  "herdr_orchestrate"
] as const);

export type JcHerdrToolName = (typeof JC_HERDR_TOOL_NAMES)[number];

export const JC_HERDR_AGENTS = Object.freeze(["claude", "codex", "gemini", "opencode", "hermes", "pi"] as const);

export const JC_HERDR_LIMITS = Object.freeze({
  textMaxLength: 8000,
  readMaxLines: 2000,
  promptTimeoutMinMs: 1000,
  promptTimeoutMaxMs: 600_000,
  cwdMaxLength: 4096
});

const TERMINAL = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}|[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/u;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/u;

type Args = Record<string, unknown>;

function isRecord(value: unknown): value is Args {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function terminal(value: unknown): boolean {
  return typeof value === "string" && TERMINAL.test(value);
}

function text(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= JC_HERDR_LIMITS.textMaxLength &&
    !value.includes("\0")
  );
}

function integerIn(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** True when `name` is one of the Herdr tools these rules govern. */
export function isJcHerdrToolName(name: string): name is JcHerdrToolName {
  return (JC_HERDR_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The first rule a Herdr argument set breaks: the field ("" for the whole set)
 * and why. `unknownKeys` is set, with every key not in the tool's contract,
 * when that is the rule broken.
 */
export interface JcHerdrArgumentIssue {
  path: string;
  message: string;
  unknownKeys?: string[];
}

function issue(path: string, message: string): JcHerdrArgumentIssue {
  return { path, message };
}

function unknownKey(args: Args, allowed: readonly string[]): JcHerdrArgumentIssue | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length === 0) return undefined;
  return { path: "", message: `unrecognized arguments: ${extra.join(", ")}`, unknownKeys: extra };
}

function checkOptionalBoolean(args: Args, key: string): JcHerdrArgumentIssue | undefined {
  return optionalBoolean(args[key]) ? undefined : issue(key, "must be a boolean");
}

function checkTerminal(args: Args, key: string, optional: boolean): JcHerdrArgumentIssue | undefined {
  if (optional && args[key] === undefined) return undefined;
  return terminal(args[key]) ? undefined : issue(key, "must be a herdr terminal id");
}

function checkText(args: Args, key: string): JcHerdrArgumentIssue | undefined {
  return text(args[key])
    ? undefined
    : issue(key, `must be 1 to ${JC_HERDR_LIMITS.textMaxLength} characters with no NUL`);
}

function checkOptionalInteger(args: Args, key: string, min: number, max: number): JcHerdrArgumentIssue | undefined {
  if (args[key] === undefined || integerIn(args[key], min, max)) return undefined;
  return issue(key, `must be an integer from ${min} to ${max}`);
}

/**
 * Returns the first rule the arguments break, or undefined when they satisfy
 * the tool's contract. A name that is not a Herdr tool is itself an issue.
 */
export function jcHerdrArgumentsIssue(name: string, args: unknown): JcHerdrArgumentIssue | undefined {
  if (!isJcHerdrToolName(name)) return issue("", `${name} is not a herdr tool`);
  if (!isRecord(args)) return issue("", "arguments must be a plain object");
  switch (name) {
    case "herdr_status":
      return unknownKey(args, []);
    case "herdr_terminals":
      return unknownKey(args, ["all"]) ?? checkOptionalBoolean(args, "all");
    case "herdr_read":
      return (
        unknownKey(args, ["terminal", "lines"]) ??
        checkTerminal(args, "terminal", false) ??
        checkOptionalInteger(args, "lines", 0, JC_HERDR_LIMITS.readMaxLines)
      );
    case "herdr_prompt":
      return (
        unknownKey(args, ["terminal", "text", "wait", "timeoutMs"]) ??
        checkTerminal(args, "terminal", false) ??
        checkText(args, "text") ??
        checkOptionalBoolean(args, "wait") ??
        checkOptionalInteger(
          args,
          "timeoutMs",
          JC_HERDR_LIMITS.promptTimeoutMinMs,
          JC_HERDR_LIMITS.promptTimeoutMaxMs
        )
      );
    case "herdr_orchestrate": {
      const allowed = ["task", "agent", "model", "name", "cwd", "parent", "noParent", "outliveParent"];
      const first =
        unknownKey(args, allowed) ??
        checkText(args, "task") ??
        (args.agent === undefined || (JC_HERDR_AGENTS as readonly unknown[]).includes(args.agent)
          ? undefined
          : issue("agent", `must be one of ${JC_HERDR_AGENTS.join(", ")}`)) ??
        (args.model === undefined || (typeof args.model === "string" && MODEL.test(args.model))
          ? undefined
          : issue("model", "must be a herdr model id")) ??
        (args.name === undefined || (typeof args.name === "string" && NAME.test(args.name))
          ? undefined
          : issue("name", "must be a lowercase herdr agent name")) ??
        (args.cwd === undefined ||
        (typeof args.cwd === "string" &&
          args.cwd.length >= 1 &&
          args.cwd.length <= JC_HERDR_LIMITS.cwdMaxLength &&
          args.cwd.startsWith("/") &&
          !args.cwd.includes("\0"))
          ? undefined
          : issue("cwd", `must be an absolute path of at most ${JC_HERDR_LIMITS.cwdMaxLength} characters with no NUL`)) ??
        checkTerminal(args, "parent", true) ??
        checkOptionalBoolean(args, "noParent") ??
        checkOptionalBoolean(args, "outliveParent");
      if (first) return first;
      return args.parent !== undefined && args.noParent === true
        ? issue("", "parent and noParent are mutually exclusive")
        : undefined;
    }
  }
}

/**
 * Returns the arguments unchanged when they satisfy the tool's contract, or
 * undefined when they do not (including for a name that is not a Herdr tool).
 */
export function validateJcHerdrArguments(name: string, args: unknown): Args | undefined {
  return jcHerdrArgumentsIssue(name, args) === undefined ? (args as Args) : undefined;
}

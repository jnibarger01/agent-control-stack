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

function onlyKeys(args: Args, allowed: readonly string[]): boolean {
  return Object.keys(args).every((key) => allowed.includes(key));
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
 * Returns the arguments unchanged when they satisfy the tool's contract, or
 * undefined when they do not (including for a name that is not a Herdr tool).
 */
export function validateJcHerdrArguments(name: string, args: unknown): Args | undefined {
  if (!isJcHerdrToolName(name) || !isRecord(args)) return undefined;
  switch (name) {
    case "herdr_status":
      return Object.keys(args).length === 0 ? args : undefined;
    case "herdr_terminals":
      return onlyKeys(args, ["all"]) && optionalBoolean(args.all) ? args : undefined;
    case "herdr_read":
      if (!onlyKeys(args, ["terminal", "lines"]) || !terminal(args.terminal)) return undefined;
      if (args.lines !== undefined && !integerIn(args.lines, 0, JC_HERDR_LIMITS.readMaxLines)) return undefined;
      return args;
    case "herdr_prompt":
      if (!onlyKeys(args, ["terminal", "text", "wait", "timeoutMs"])) return undefined;
      if (!terminal(args.terminal) || !text(args.text) || !optionalBoolean(args.wait)) return undefined;
      if (
        args.timeoutMs !== undefined &&
        !integerIn(args.timeoutMs, JC_HERDR_LIMITS.promptTimeoutMinMs, JC_HERDR_LIMITS.promptTimeoutMaxMs)
      ) {
        return undefined;
      }
      return args;
    case "herdr_orchestrate": {
      const allowed = ["task", "agent", "model", "name", "cwd", "parent", "noParent", "outliveParent"];
      if (!onlyKeys(args, allowed) || !text(args.task)) return undefined;
      if (args.agent !== undefined && !(JC_HERDR_AGENTS as readonly unknown[]).includes(args.agent)) return undefined;
      if (args.model !== undefined && !(typeof args.model === "string" && MODEL.test(args.model))) return undefined;
      if (args.name !== undefined && !(typeof args.name === "string" && NAME.test(args.name))) return undefined;
      if (
        args.cwd !== undefined &&
        !(
          typeof args.cwd === "string" &&
          args.cwd.length >= 1 &&
          args.cwd.length <= JC_HERDR_LIMITS.cwdMaxLength &&
          args.cwd.startsWith("/") &&
          !args.cwd.includes("\0")
        )
      ) {
        return undefined;
      }
      if (args.parent !== undefined && !terminal(args.parent)) return undefined;
      if (!optionalBoolean(args.noParent) || !optionalBoolean(args.outliveParent)) return undefined;
      if (args.parent !== undefined && args.noParent === true) return undefined;
      return args;
    }
  }
}

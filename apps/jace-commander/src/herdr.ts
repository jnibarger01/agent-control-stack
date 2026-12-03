/**
 * Herdr Core operations for the independent Jace Commander runtime.
 *
 * Arguments are checked with the canonical validator generated from
 * packages/jc-tool-manifest (herdr-arguments.generated.ts) before an argv
 * array is built; hc is never run through a shell; it runs inside the same
 * bubblewrap workload sandbox as process and git tools, with only the
 * herdr-core socket bound back in; it inherits an explicit environment
 * allowlist; and all failures are typed. Authorization happens in server.ts
 * before any of these functions run.
 *
 * JC never starts herdr-core. Before any call that needs the core, the
 * resolved socket must already exist; otherwise the call fails with
 * core_unreachable instead of letting hc auto-start a second core.
 */
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { JC_HERDR_AGENTS, validateJcHerdrArguments } from './herdr-arguments.generated.js';
import { IntegrationError } from './integrations.js';
import { containJcPath, type JcFsPolicy } from './filesystem.js';
import { assertSandboxReady, sandboxArgv, type SandboxPolicy } from './sandbox.js';

const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
/** Applied after validation when a prompt waits and the caller gave no timeout. */
export const HERDR_DEFAULT_PROMPT_WAIT_MS = 120_000;
/** Extra time the outer kill allows beyond hc's own --timeout for a waiting prompt. */
export const HERDR_WAIT_GRACE_MS = 15_000;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const MAX_PATH = 4096;
/** The only names hc inherits. HC_SESSION is validated and HC_SOCKET is always set by JC. */
const FORWARDED_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'] as const;
const AGENTS: ReadonlySet<string> = new Set<string>(JC_HERDR_AGENTS);

export interface HerdrWorkload {
  readonly policy: SandboxPolicy;
  readonly homeDir: string;
  readonly stateDir: string;
}

export interface HerdrOptions {
  env?: NodeJS.ProcessEnv;
  /** Outer kill timeout for calls that do not wait on an agent turn. */
  timeoutMs?: number;
  spawn?: typeof nodeSpawn;
  /** The workload sandbox hc runs in. Without one, nothing runs. */
  workload?: HerdrWorkload;
  /** Overridable for tests; defaults to process.getuid(). */
  uid?: number;
  /** Recheck a requested working directory immediately before hc dispatch. */
  fsPolicy?: JcFsPolicy;
}

type Result =
  | { ok: true; result?: unknown; reachable?: boolean; version?: string; terminalCount?: number | null; truncated?: boolean }
  | { ok: false; error: { kind: string; message: string } };

function absolutePath(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH || value.includes('\0') || !path.isAbsolute(value)) {
    return undefined;
  }
  return path.resolve(value);
}

export type HerdrSocketResolution =
  | { ok: true; socket: string; session: string }
  | { ok: false; message: string };

/**
 * Mirrors herdr-core's own socket lookup (HC_SOCKET, then the runtime dir,
 * then the state dir). herdr-core's config.toml `socket` key is not read
 * here; operators who move the socket set HC_SOCKET for JC instead.
 */
export function resolveHerdrSocket(env: NodeJS.ProcessEnv, uid: number | undefined, exists: (target: string) => boolean = fs.existsSync): HerdrSocketResolution {
  const session = env.HC_SESSION ?? 'default';
  if (!SESSION.test(session)) return { ok: false, message: 'HC_SESSION must be a folder-safe name' };
  if (env.HC_SOCKET !== undefined) {
    const socket = absolutePath(env.HC_SOCKET);
    return socket ? { ok: true, socket, session } : { ok: false, message: 'HC_SOCKET must be an absolute path' };
  }
  const runtimeDir = absolutePath(env.XDG_RUNTIME_DIR);
  if (runtimeDir) return { ok: true, socket: path.join(runtimeDir, 'herdr-core', `${session}.sock`), session };
  if (uid !== undefined && exists(`/run/user/${uid}`)) {
    return { ok: true, socket: path.join(`/run/user/${uid}`, 'herdr-core', `${session}.sock`), session };
  }
  const home = absolutePath(env.HOME);
  const stateHome = absolutePath(env.XDG_STATE_HOME) ?? (home ? path.join(home, '.local', 'state') : undefined);
  if (!stateHome) return { ok: false, message: 'cannot locate the herdr-core socket (set HC_SOCKET)' };
  return { ok: true, socket: path.join(stateHome, 'herdr-core', session, `${session}.sock`), session };
}

/** The explicit environment hc receives: an allowlist plus the resolved session and socket. */
export function herdrEnv(source: NodeJS.ProcessEnv, socket: HerdrSocketResolution): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of FORWARDED_ENV) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  if (socket.ok) {
    env.HC_SESSION = socket.session;
    env.HC_SOCKET = socket.socket;
  }
  return env;
}

function isSocket(target: string, uid: number | undefined): boolean {
  try {
    const stat = fs.lstatSync(target);
    return stat.isSocket() && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
}

function parseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(code: number | null, signal: NodeJS.Signals | null, spawnError: NodeJS.ErrnoException | undefined, stderr: string, timedOut: boolean): Result {
  if (timedOut) return { ok: false, error: { kind: 'timeout', message: 'hc command timed out' } };
  if (spawnError?.code === 'ENOENT') return { ok: false, error: { kind: 'hc_missing', message: 'hc executable is not on the configured PATH' } };
  const parsed = parseJson(stderr);
  const detail = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  const kind = detail && typeof detail.kind === 'string' ? detail.kind : '';
  const message = detail && typeof detail.message === 'string' ? detail.message.slice(0, 1024) : '';
  if (kind === 'not_found' || code === 3) return { ok: false, error: { kind: 'not_found', message: message || 'terminal not found' } };
  if (kind === 'needs_target' || code === 7) return { ok: false, error: { kind: 'needs_target', message: message || 'herdr-core requires a target' } };
  if (['core_unreachable', 'socket_unreachable', 'server_unreachable', 'unavailable'].includes(kind)) {
    return { ok: false, error: { kind: 'core_unreachable', message: message || 'herdr-core is unreachable' } };
  }
  if (kind === 'invalid_argument') return { ok: false, error: { kind: 'invalid_argument', message: message || 'hc rejected the arguments' } };
  if (signal) return { ok: false, error: { kind: 'hc_failed', message: `hc exited from signal ${signal}` } };
  return { ok: false, error: { kind: 'hc_failed', message: 'hc command failed' } };
}

export function createHerdrHandlers(options: HerdrOptions = {}) {
  const source = options.env ?? process.env;
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const socket = resolveHerdrSocket(source, uid);
  const baseEnv = herdrEnv(source, socket);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** Every call needs a proven sandbox; calls that talk to the core also need its socket to exist already. */
  const prepare = (needsCore: boolean): { argv: (inner: string[]) => string[]; env: NodeJS.ProcessEnv } | Result => {
    if (!socket.ok) return { ok: false, error: { kind: 'invalid_config', message: socket.message } };
    if (needsCore && !isSocket(socket.socket, uid)) {
      return {
        ok: false,
        error: { kind: 'core_unreachable', message: `no herdr-core socket for session ${socket.session}; start herdr-core first (JC never starts it)` }
      };
    }
    const workload = options.workload;
    if (!workload) return { ok: false, error: { kind: 'JC_SANDBOX_UNAVAILABLE', message: 'no workload sandbox is configured; nothing ran' } };
    try {
      assertSandboxReady(workload.policy, workload.homeDir, workload.stateDir);
    } catch (error) {
      if (error instanceof IntegrationError) return { ok: false, error: { kind: error.code, message: error.message } };
      throw error;
    }
    const bwrap = workload.policy.isolation === 'bwrap';
    const privateSocket = needsCore && bwrap
      ? { source: socket.socket, target: `/tmp/herdr-core/${socket.session}.sock` }
      : undefined;
    return {
      // The runtime dir stays masked; only the checked socket enters private /tmp.
      argv: (inner) => sandboxArgv(workload.policy, ['hc', ...inner], '/', { network: 'none', privateSocket }),
      env: bwrap ? { ...baseEnv, HC_SOCKET: privateSocket?.target ?? socket.socket, XDG_RUNTIME_DIR: '/tmp', TMPDIR: '/tmp' } : baseEnv
    };
  };

  const run = async (inner: string[], runOptions: { needsCore?: boolean; timeoutMs?: number } = {}): Promise<{ output: string; truncated: boolean } | Result> => {
    const prepared = prepare(runOptions.needsCore ?? true);
    if (!('argv' in prepared)) return prepared;
    const argv = prepared.argv(inner);
    const timeoutMs = runOptions.timeoutMs ?? defaultTimeoutMs;
    return new Promise((resolve) => {
      const child = (options.spawn ?? nodeSpawn)(argv[0]!, argv.slice(1), {
        env: prepared.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      } satisfies SpawnOptions);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outSize = 0;
      let errSize = 0;
      let truncated = false;
      let timedOut = false;
      let spawnError: NodeJS.ErrnoException | undefined;
      const collect = (target: Buffer[], chunk: Buffer, size: number): number => {
        const room = Math.max(0, MAX_OUTPUT_BYTES - size);
        if (chunk.byteLength > room) truncated = true;
        if (room > 0) target.push(chunk.subarray(0, room));
        return size + chunk.byteLength;
      };
      child.stdout!.on('data', (chunk: Buffer) => { outSize = collect(stdout, chunk, outSize); });
      child.stderr!.on('data', (chunk: Buffer) => { errSize = collect(stderr, chunk, errSize); });
      child.once('error', (error) => { spawnError = error; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        const out = Buffer.concat(stdout).toString('utf8');
        const err = Buffer.concat(stderr).toString('utf8');
        if (spawnError || code !== 0) resolve(failure(code, signal, spawnError, err, timedOut));
        else resolve({ output: out, truncated });
      });
    });
  };

  type Plan = { argv: string[]; timeoutMs?: number };
  const invoke = async (name: string, args: unknown, plan: (value: Record<string, unknown>) => Plan, allowText = false): Promise<Result> => {
    const checked = validateJcHerdrArguments(name, args);
    if (!checked) return { ok: false, error: { kind: 'invalid_argument', message: 'invalid herdr tool arguments' } };
    let planned: Plan;
    try {
      planned = plan(checked);
    } catch (error) {
      if (error instanceof IntegrationError) return { ok: false, error: { kind: error.code, message: error.message } };
      throw error;
    }
    const result = await run(planned.argv, { timeoutMs: planned.timeoutMs });
    if (!('output' in result)) return result;
    const parsed = parseJson(result.output);
    if (parsed === undefined && !result.truncated && !allowText) {
      return { ok: false, error: { kind: 'invalid_output', message: 'hc returned invalid JSON output' } };
    }
    return { ok: true, result: parsed ?? result.output, truncated: result.truncated };
  };

  return Object.freeze({
    status: async (args: unknown): Promise<Result> => {
      if (!validateJcHerdrArguments('herdr_status', args)) {
        return { ok: false, error: { kind: 'invalid_argument', message: 'invalid herdr tool arguments' } };
      }
      // --version never contacts the core, so it does not need the socket.
      const version = await run(['--version'], { needsCore: false });
      if (!('output' in version)) return version;
      if (version.truncated || version.output.trim().length === 0) {
        return { ok: false, error: { kind: 'invalid_output', message: 'hc returned an invalid version response' } };
      }
      const listing = await run(['ls', '--json']);
      if (!('output' in listing)) return listing;
      const terminals = parseJson(listing.output);
      if (listing.truncated) {
        return { ok: true, reachable: true, version: version.output.trim().slice(0, 256), terminalCount: null, truncated: true };
      }
      const list = isRecord(terminals) && 'terminals' in terminals ? terminals.terminals : terminals;
      if (!Array.isArray(list)) {
        return { ok: false, error: { kind: 'invalid_output', message: 'hc returned an unrecognized terminal list' } };
      }
      return { ok: true, reachable: true, version: version.output.trim().slice(0, 256), terminalCount: list.length };
    },
    terminals: (args: unknown): Promise<Result> => invoke(
      'herdr_terminals',
      args,
      (value) => ({ argv: ['ls', ...(value.all === true ? ['--all'] : []), '--json'] }),
    ),
    read: (args: unknown): Promise<Result> => invoke(
      'herdr_read',
      args,
      // The default is applied here, after validation, never to signed arguments.
      (value) => ({ argv: ['read', String(value.terminal), '--lines', String(value.lines ?? 100), '--json'] }),
      true,
    ),
    prompt: (args: unknown): Promise<Result> => invoke(
      'herdr_prompt',
      args,
      (value) => {
        const argv = ['send', '--json'];
        if (value.wait !== true) return { argv: [...argv, '--', String(value.terminal), String(value.text)] };
        // A waiting prompt always passes hc an explicit --timeout, and the outer
        // kill allows that wait plus a grace period, so a long turn is never cut
        // off early (which would invite a duplicate resend).
        const waitMs = typeof value.timeoutMs === 'number' ? value.timeoutMs : HERDR_DEFAULT_PROMPT_WAIT_MS;
        argv.push('--wait', '--timeout', String(Math.ceil(waitMs / 1000)));
        argv.push('--', String(value.terminal), String(value.text));
        return { argv, timeoutMs: Math.max(defaultTimeoutMs, waitMs + HERDR_WAIT_GRACE_MS) };
      },
      true,
    ),
    orchestrate: (args: unknown): Promise<Result> => invoke(
      'herdr_orchestrate',
      args,
      (value) => {
        // The agent default is applied here, after validation, never to signed arguments.
        const agent = typeof value.agent === 'string' && AGENTS.has(value.agent) ? value.agent : 'claude';
        const argv = ['run', '--bg', '--json'];
        if (typeof value.name === 'string') argv.push('--name', value.name);
        if (typeof value.cwd === 'string') {
          if (!options.fsPolicy) throw new IntegrationError('fs_roots_unconfigured', 'Herdr working directories require configured filesystem roots');
          argv.push('--cwd', containJcPath(value.cwd, options.fsPolicy));
        }
        if (value.noParent === true) argv.push('--no-parent');
        else if (typeof value.parent === 'string') argv.push('--parent', value.parent);
        if (value.outliveParent === true) argv.push('--outlive-parent');
        if (typeof value.model === 'string') argv.push('--model', value.model);
        // End option parsing before agent and task: a task may start with '-'.
        argv.push('--', agent, String(value.task));
        return { argv };
      },
      true,
    ),
  });
}

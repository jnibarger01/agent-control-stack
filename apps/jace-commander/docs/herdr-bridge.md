# Jace Commander ↔ Herdr Core

Status: the active Jace Commander public `tools/list` includes the five native `herdr_*` tools. In the current deployment, authenticated `herdr_status` and `herdr_terminals` calls are denied by ACS with `jace_commander_tool_not_allowlisted`; no live Herdr operation was executed. The optional legacy `herdr-bridge.mjs` path below is separate and remains a read-only development integration.

The optional legacy `herdr-bridge.mjs` below uses Jace Commander's ACS-governed `run_command` rather than a native JC provider or manifest tool. It invokes Herdr's installed CLI and returns bounded JSON. It is separate from the five native `herdr_*` tools documented later.

## Outside Herdr: server metadata only

Through Jace Commander `run_command` with an authorized exact command and `cwd` under the permitted projects root:

```sh
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs direct status
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs direct sessions
```

## Inside a genuine Herdr-managed pane: opt-in live reads

The user must create or designate a dedicated Herdr pane and **run this command from within that pane**. Do not set `HERDR_ENV` artificially to bypass the check.

```sh
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs serve
```

This foreground process inherits Herdr's real pane/session identity and calls `herdr` in that context. Stop it with Ctrl+C in the dedicated pane. A socket is created at `~/projects/.jc-herdr-bridge/herdr.sock`, with a mode-0700 parent directory and mode-0600 socket. It refuses to replace an existing socket. Its session is the one inherited from its pane; it does not silently switch to the TUI-focused pane or another named session.

With that bridge running, the following exact commands may be issued via JC's ACS-governed `run_command`:

```sh
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request snapshot
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request workspaces
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request panes
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request agents
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request pane_read 'w7:p1' 100
node /home/jacen/projects/acs-jc-herdr-cli-20261112/apps/jace-commander/scripts/herdr-bridge.mjs request agent_read 'agent-name' 100
```

Always obtain the actual pane/agent IDs from Herdr; above values are examples. Results are one bounded JSON object containing `ok`, `operation`, `result.format`, `result.data`, and the bridge's inherited `context`. An unavailable bridge fails explicitly. For commands that output text instead of JSON, `result.format` is `text`.

## Security and limits

- **No session mutation or agent input is implemented.** A request for `agent_prompt`, `pane_run`, layout changes, or arbitrary shell commands is rejected before invoking Herdr. This is intentional: JC's process authorization does not by itself prove per-operation approval to a separately running bridge.
- Each CLI call has a bounded output budget (32 KiB raw per Herdr invocation). Requests issued *through JC* still require its normal `acs.jc.v1`-governed `run_command` authorization. There is no change to JC managed mode, its sandbox, capability verifier, or approval policy.
- A same-UID process on the host can reach a mode-0600 socket; this is not an ACS-enforced authentication boundary. The bridge is **read-only** for that reason. Treat retrieved terminal content as potentially sensitive.
- A future write-capable variant must securely bind exact Herdr operation, target, session, caller, expiry, and human approval to an ACS-issued capability, then verify it in the bridge. Do not add mutations based on a trusted-by-convention socket or by supplying `HERDR_ENV=1` from outside.
- Live access has not been exercised in the user's real Herdr session and the socket transport has only been integration-tested with a mock Herdr CLI. Nothing is installed in the live Herdr session.

## Native `herdr_*` tools (herdr-core `hc`)

Separate from the bridge above, JC exposes five capability-only tools (`herdr_status`, `herdr_terminals`, `herdr_read`, `herdr_prompt`, `herdr_orchestrate`) that call herdr-core's `hc` CLI. Every call needs an `acs.jc.v1` capability bound to the exact arguments.

- **Arguments.** One validator, `packages/jc-tool-manifest/src/herdr-arguments.ts`, is the definition. ACS's `JC_TOOL_ARGUMENT_SCHEMAS` wraps it, and `npm run jc-contracts:generate` copies it byte-for-byte into both runtimes as `herdr-arguments.generated.ts`. `npm run jc-contracts:check` fails on drift. `herdr_orchestrate` requires an absolute `cwd`; ACS signs that exact path and JC resolves it again under its filesystem roots just before dispatch, passing the canonical path to `hc`.
- **Socket.** JC resolves the herdr-core socket the way herdr-core does: `HC_SOCKET`, then `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, then `/run/user/<uid>/herdr-core/<session>.sock` when that directory exists, then `$XDG_STATE_HOME` (or `~/.local/state`)`/herdr-core/<session>/<session>.sock`. `HC_SESSION` (default `default`) must be folder-safe. JC does not read herdr-core's `config.toml` `socket` key; if you moved the socket there, set `HC_SOCKET` in JC's environment too.
- **No auto-start.** Before any call that talks to the core, the socket must already exist as a socket owned by JC's user, not a symlink; otherwise the tool returns `core_unreachable` and `hc` does not run. JC never starts herdr-core, so it cannot start a second core over a live one. A core that dies between that check and the call is the remaining window; in the independent runtime the sandbox below confines anything `hc` starts in that window to its own PID namespace, which is torn down when `hc` exits.
- **Environment.** `hc` receives only `PATH`, `HOME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, plus `HC_SESSION` and `HC_SOCKET` set by JC to the checked values. No other `HC_*` name is forwarded.
- **Isolation (independent runtime, `apps/jace-commander`).** `hc` runs inside the same bubblewrap workload sandbox as process and git tools (`assertSandboxReady` + `sandboxArgv`): no network, its own PID/IPC/UTS namespaces, read-only `/`, and masked credential and control-plane paths. The host runtime directory remains masked. Only the checked herdr-core socket is mounted read-only at `/tmp/herdr-core/<session>.sock` inside the private sandbox `/tmp`; `HC_SOCKET` points there. If the sandbox is not proven, the tool returns `JC_SANDBOX_UNAVAILABLE` and nothing runs. Agents that `herdr_orchestrate` starts are spawned by herdr-core itself, outside JC's sandbox; JC governs the request, not the agent process.
- **Isolation (vendored runtime, `vendor/desktop-commander`).** That runtime has no workload sandbox module (its process tools also spawn directly), so `hc` runs unsandboxed there. It gets the same argument validator, environment allowlist and socket pre-check, but no namespace isolation.
- **Timeouts.** Calls that do not wait use a 15 s outer kill. A `herdr_prompt` with `wait: true` always passes `hc --timeout` (the caller's `timeoutMs`, or 120 s when omitted, applied after capability verification), and the outer kill allows that wait plus 15 s, so a long turn is not cut off after the prompt was already sent.

## Supported deployment model and limits

The supported deployment is a **single-owner, single-user local workstation**. One managed Jace Commander service runs under the owner's OS UID and is pinned to one Herdr Core session. This is not a multi-tenant service, and the implementation does not claim per-user or per-terminal ownership isolation among multiple people sharing one OS account.

- **Caller identity.** The OAuth edge verifies the client token and signs the gateway attestation. The bridge verifies the attestation, overwrites client-writable `_meta.gateway`, and starts JC with `JC_GATEWAY_META_TRUSTED=1`. Configure `JC_HERDR_OWNER_SUBJECT` to the sole owner's OAuth `sub` in the bridge's child environment. Every Herdr call requires that exact trusted subject before dispatch; missing configuration, direct stdio, and other subjects fail with `JC_HERDR_OWNER_DENIED`, while absent gateway identity fails earlier with `JC_PRINCIPAL_REQUIRED`. Client ID may vary across the owner's approved clients. This binds the one OS user and Herdr Core session to one authenticated owner, without claiming terminal isolation among multiple people sharing that owner identity.
- **ACS authorization.** All five native Herdr tools are capability-only in every preset; standalone mode refuses them. The managed path requires an ACS-issued `acs.jc.v1` capability bound to the tool, exact arguments, runtime/audience, expiry, and single-use nonce. `herdr_status`, `herdr_terminals`, and `herdr_read` use `process.read` without execution approval. `herdr_prompt` and `herdr_orchestrate` use `process.exec` and are marked approval-required. Non-read calls also recheck current ACS work-item/attempt authority before dispatch.
- **Session and OS-user boundary.** `HC_SESSION` is not a tool argument. The deployed managed bridge's child-environment allowlist excludes both `HC_SESSION` and `HC_SOCKET`, so the child resolves only the default session at `/run/user/<uid>/herdr-core/default.sock`; a remote caller cannot select another session. Selecting a non-default session would require an explicit bridge/service configuration change. JC rejects an invalid session name, a missing/non-socket/symlink endpoint, or a socket owned by another UID, and passes only the resolved `HC_SESSION`/`HC_SOCKET` plus the explicit non-secret environment allowlist to `hc`. In the active service, the process and default-session socket are owned by UID 1000; the session socket directory is owner-only. A different configured session with no socket fails closed and does not fall back to `default` (covered by `herdr.test.mjs`).
- **Terminal binding.** ACS capabilities bind the exact terminal argument, and Herdr Core resolves that terminal within the one configured session. The service does not provide separate per-terminal ownership identities. Under the supported single-owner model, terminals in that session belong to the same local owner; this is not sufficient to isolate multiple users or mutually untrusted agents sharing the account.
- **Audit.** JC records tool-call traces locally; for governed managed calls the gateway bridge submits the observed result to ACS bound to the capability's attempt and lease. ACS remains the canonical result/audit authority. The current live Herdr calls were denied before dispatch, so no Herdr execution or result audit was produced during this verification.
- **Cross-session evidence.** The code test proves wrong-UID sockets and missing alternate-session sockets are refused, and the live service is configured for only the default session. There is no second active Herdr session on this workstation, so an end-to-end denial against a real second-session terminal was not independently exercised. The same OS owner can access other sessions directly if they deliberately reconfigure their own process; `HC_SESSION` is a service scope, not a security boundary against that owner.

Supporting multiple owners would require separate OS accounts and service instances, distinct Herdr sessions, and explicit ACS principal-to-session/terminal authorization. That deployment is outside the verified support boundary and must not be inferred from the current single-user checks.

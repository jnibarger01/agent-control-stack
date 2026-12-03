import type { JaceCommanderInvocation } from "@agent-control-stack/desktop-commander-adapter";

export interface HerdrStandingGrant {
  readonly id: string;
  readonly subject: string;
  readonly runtimeId: string;
  readonly session: "default";
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly tools: readonly ("herdr_prompt" | "herdr_orchestrate")[];
  readonly terminals: readonly string[];
  readonly agents: readonly string[];
  readonly cwds: readonly string[];
}

/** Local operator configuration is the grant authority; invalid or expired entries fail closed. */
export function herdrStandingGrantFor(
  raw: string | undefined,
  subject: string,
  runtimeId: string,
  invocation: JaceCommanderInvocation,
  now = new Date()
): HerdrStandingGrant | undefined {
  if (!raw || !["herdr_prompt", "herdr_orchestrate"].includes(invocation.toolName)) return undefined;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries) || entries.length > 32) return undefined;
  for (const value of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const grant = value as Record<string, unknown>;
    if (
      typeof grant.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(grant.id) ||
      grant.subject !== subject ||
      grant.runtimeId !== runtimeId ||
      grant.session !== "default" ||
      !Array.isArray(grant.tools) ||
      !grant.tools.every((tool) => tool === "herdr_prompt" || tool === "herdr_orchestrate") ||
      !grant.tools.includes(invocation.toolName) ||
      !Array.isArray(grant.terminals) ||
      !grant.terminals.every((terminal) => typeof terminal === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(terminal)) ||
      !Array.isArray(grant.agents) ||
      !grant.agents.every((agent) => typeof agent === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(agent)) ||
      !Array.isArray(grant.cwds) ||
      !grant.cwds.every((cwd) => typeof cwd === "string" && cwd.startsWith("/") && !cwd.includes("\0")) ||
      typeof grant.issuedAt !== "string" ||
      typeof grant.expiresAt !== "string"
    )
      continue;
    const issued = Date.parse(grant.issuedAt);
    const expires = Date.parse(grant.expiresAt);
    if (
      !Number.isFinite(issued) ||
      !Number.isFinite(expires) ||
      issued > now.getTime() ||
      expires <= now.getTime() ||
      expires - issued > 7 * 86_400_000
    )
      continue;
    if (invocation.toolName === "herdr_prompt" && !grant.terminals.includes(invocation.arguments.terminal)) continue;
    if (invocation.toolName === "herdr_orchestrate") {
      if (!grant.agents.includes(invocation.arguments.agent) || invocation.arguments.outliveParent === true) continue;
      if (invocation.arguments.noParent === true || !grant.terminals.includes(invocation.arguments.parent)) continue;
      if (!grant.cwds.includes(invocation.arguments.cwd)) continue;
    }
    return grant as unknown as HerdrStandingGrant;
  }
  return undefined;
}

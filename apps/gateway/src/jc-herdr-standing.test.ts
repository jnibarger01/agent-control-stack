import { describe, expect, it } from "vitest";
import { validateJaceCommanderInvocation } from "@agent-control-stack/desktop-commander-adapter";
import { herdrStandingGrantFor } from "./jc-herdr-standing.js";

const now = new Date("2026-12-02T12:00:00.000Z");
const grant = {
  id: "owner-default",
  subject: "jacen",
  runtimeId: "jc-runtime",
  session: "default",
  issuedAt: "2026-12-02T11:00:00.000Z",
  expiresAt: "2026-12-02T13:00:00.000Z",
  tools: ["herdr_prompt", "herdr_orchestrate"],
  terminals: ["owned-terminal"],
  agents: ["pi"],
  cwds: ["/tmp/work"]
};
const check = (tool: string, args: Record<string, unknown>, entry = grant, subject = "jacen", time = now) =>
  herdrStandingGrantFor(
    JSON.stringify([entry]),
    subject,
    "jc-runtime",
    validateJaceCommanderInvocation(tool, args),
    time
  );

describe("Herdr standing grants", () => {
  it("binds prompt to owner, runtime, terminal and expiry", () => {
    const args = { terminal: "owned-terminal", text: "continue" };
    expect(check("herdr_prompt", args)?.id).toBe(grant.id);
    expect(check("herdr_prompt", { ...args, terminal: "another-terminal" })).toBeUndefined();
    expect(check("herdr_prompt", args, grant, "another-user")).toBeUndefined();
    expect(check("herdr_prompt", args, { ...grant, runtimeId: "another-runtime" })).toBeUndefined();
    expect(check("herdr_prompt", args, grant, "jacen", new Date(grant.expiresAt))).toBeUndefined();
  });

  it("requires bounded orchestration and never grants other JC tools", () => {
    expect(
      check("herdr_orchestrate", { task: "inspect", agent: "pi", cwd: "/tmp/work", parent: "owned-terminal" })
    ).toBeDefined();
    expect(() => check("herdr_orchestrate", { task: "inspect", agent: "pi" })).toThrow(/cwd must be an absolute path/);
    expect(
      check("herdr_orchestrate", {
        task: "inspect",
        agent: "pi",
        cwd: "/tmp/work",
        parent: "owned-terminal",
        outliveParent: true
      })
    ).toBeUndefined();
    expect(
      check("herdr_orchestrate", {
        task: "inspect",
        agent: "pi",
        cwd: "/tmp/work",
        noParent: true
      })
    ).toBeUndefined();
    expect(
      check("herdr_orchestrate", { task: "inspect", agent: "pi", cwd: "/tmp/other", parent: "owned-terminal" })
    ).toBeUndefined();
    expect(
      check("herdr_orchestrate", { task: "inspect", agent: "claude", cwd: "/tmp/work", parent: "owned-terminal" })
    ).toBeUndefined();
    expect(
      check("herdr_orchestrate", { task: "inspect", agent: "pi", cwd: "/tmp/work", parent: "other" })
    ).toBeUndefined();
    expect(check("delete_file", { path: "/tmp/work/x" })).toBeUndefined();
  });
});

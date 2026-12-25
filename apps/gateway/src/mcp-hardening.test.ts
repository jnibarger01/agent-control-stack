import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildGateway } from "./server.js";

const auth = { token: "t", actor: "user" };

describe("gateway MCP edge hardening", () => {
  it("policy.evaluate is advertised and dry-runs without writing a work item", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-policy-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"), logger: false, auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });
    const headers = { authorization: "Bearer mcp-token" };
    const draft = {
      title: "Preview", intent: "read a file", requester: "user",
      target: { cwd: "/repo" },
      requestedActions: [{ kind: "fs.read", description: "read", params: { paths: ["README.md"] } }],
      risk: "low", dry_run: true
    };
    try {
      const list = await app.inject({ method: "POST", url: "/mcp", headers,
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().result.tools.map((tool: { name: string }) => tool.name)).toContain("policy.evaluate");
      const preview = await app.inject({ method: "POST", url: "/mcp", headers,
        payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "policy.evaluate", arguments: draft } } });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json().result.structuredContent.outcome).toBe("auto_admitted");
      const items = await app.inject({ method: "POST", url: "/mcp", headers,
        payload: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_work_items", arguments: {} } } });
      expect(items.json().result.structuredContent).toEqual({ result: [] });
      const invalid = await app.inject({ method: "POST", url: "/mcp", headers,
        payload: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "policy.evaluate", arguments: { ...draft, dry_run: false } } } });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("returns 405 with Allow POST for GET /mcp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({ method: "GET", url: "/mcp" });

      expect(response.statusCode).toBe(405);
      expect(response.headers.allow).toBe("POST");
      expect(response.json()).toMatchObject({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "method not allowed" }
      });
    } finally {
      await app.close();
    }
  });

  it("returns JSON-RPC parse errors for malformed JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({ dbPath: join(dir, "control.db"), logger: false, auth });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { "content-type": "application/json" },
        payload: '{"jsonrpc":"2.0",'
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error" }
      });
    } finally {
      await app.close();
    }
  });

  it("preserves default malformed JSON handling on non-MCP routes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({ dbPath: join(dir, "control.db"), logger: false, auth });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/session/login",
        headers: { "content-type": "application/json" },
        payload: '{"token":'
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).not.toHaveProperty("jsonrpc");
      expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_JSON_BODY" });
    } finally {
      await app.close();
    }
  });

  it("returns 202 with no body for accepted MCP notifications", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", method: "notifications/initialized" }
      });

      expect(response.statusCode).toBe(202);
      expect(response.body).toBe("");
      expect(response.headers["content-type"]).toBeUndefined();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("advertises noauth tools when OAuth is not configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "tools", method: "tools/list" }
      });

      expect(response.statusCode).toBe(200);
      for (const tool of response.json().result.tools) {
        expect(tool.securitySchemes).toEqual([{ type: "noauth" }]);
        expect(tool._meta.securitySchemes).toEqual([{ type: "noauth" }]);
      }
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves OAuth tool metadata when OAuth is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: {
        localBearerToken: "mcp-token",
        oauth: {
          issuer: "https://auth.example.test",
          audience: "https://acs.example.test/mcp",
          resource: "https://acs.example.test/mcp",
          jwksUri: "https://auth.example.test/.well-known/jwks.json"
        }
      }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "tools", method: "tools/list" }
      });

      expect(response.statusCode).toBe(200);
      for (const tool of response.json().result.tools) {
        expect(tool.securitySchemes).toEqual([{ type: "oauth2", scopes: expect.any(Array) }]);
        expect(tool._meta.securitySchemes).toEqual(tool.securitySchemes);
      }
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not publish OAuth metadata when OAuth is not configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/.well-known/oauth-protected-resource/mcp"
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "MCP auth is not configured" });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers the versioned ChatGPT dashboard resource with an exact CSP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "resources", method: "resources/list" }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().result.resources).toEqual([
        expect.objectContaining({
          uri: "ui://acs/dashboard-v1",
          mimeType: "text/html;profile=mcp-app",
          _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } }
        })
      ]);
      const resource = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "read", method: "resources/read", params: { uri: "ui://acs/dashboard-v1" } }
      });
      expect(resource.statusCode).toBe(200);
      expect(resource.json().result.contents[0].text).toContain("ACS Control Center");

      const tools = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "tools", method: "tools/list" }
      });
      expect(tools.statusCode).toBe(200);
      expect(tools.json().result.tools).toContainEqual(
        expect.objectContaining({
          name: "open_acs_dashboard",
          _meta: expect.objectContaining({ ui: { resourceUri: "ui://acs/dashboard-v1" } })
        })
      );

      const dashboard = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: {
          jsonrpc: "2.0",
          id: "dashboard",
          method: "tools/call",
          params: { name: "open_acs_dashboard", arguments: {} }
        }
      });
      expect(dashboard.statusCode).toBe(200);
      expect(dashboard.json().result).toEqual(
        expect.objectContaining({
          structuredContent: expect.objectContaining({
            health: expect.objectContaining({ status: expect.any(String) }),
            recentExecutions: expect.any(Array)
          }),
          _meta: { dashboard: { presentation: "inline" } }
        })
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps array tool results in object-shaped structured content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: {
          jsonrpc: "2.0",
          id: "list",
          method: "tools/call",
          params: { name: "list_work_items", arguments: {} }
        }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().result.structuredContent).toEqual({ result: [] });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects browser origins by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" }
    });

    try {
      const blocked = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { origin: "https://blocked.example" },
        payload: { jsonrpc: "2.0", id: "origin", method: "initialize" }
      });
      const nonBrowser = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "no-origin", method: "initialize" }
      });

      expect(blocked.statusCode).toBe(403);
      expect(blocked.json()).toMatchObject({ error: { code: -32002, message: "forbidden origin" } });
      expect(nonBrowser.statusCode).toBe(200);
      expect(nonBrowser.json().id).toBe("no-origin");
    } finally {
      await app.close();
    }
  });

  it("rejects disallowed MCP origins when an origin allowlist is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acs-mcp-"));
    const app = buildGateway({
      dbPath: join(dir, "control.db"),
      logger: false,
      auth,
      mcpAuth: { localBearerToken: "mcp-token" },
      mcpAllowedOrigins: ["https://allowed.example"]
    });

    try {
      const blocked = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { origin: "https://blocked.example" },
        payload: { jsonrpc: "2.0", id: "origin", method: "initialize" }
      });

      expect(blocked.statusCode).toBe(403);
      expect(blocked.json()).toMatchObject({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32002, message: "forbidden origin" }
      });

      const allowed = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { origin: "https://allowed.example", authorization: "Bearer mcp-token" },
        payload: { jsonrpc: "2.0", id: "origin", method: "initialize" }
      });

      expect(allowed.statusCode).toBe(200);
      expect(allowed.json().id).toBe("origin");
    } finally {
      await app.close();
    }
  });
});

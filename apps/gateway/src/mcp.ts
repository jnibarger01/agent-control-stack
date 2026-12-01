import type { IncomingHttpHeaders } from "node:http";
import {
  type createWorkItemTools,
  maybeRunJevShadowAdvisory,
  workItemToolNames
} from "@agent-control-stack/policy-gate";
import { ControlStackError, stableHash } from "@agent-control-stack/shared";
import type { LocalAgentEventType, WorkItemStore } from "@agent-control-stack/work-items";
import { ZodError, z } from "zod";
import {
  authorizeMcpRequest,
  mcpAuthorizationHttpError,
  type McpAuthenticatedRequest,
  type McpAuthOptions,
  type McpScope
} from "./auth.js";
import { evaluateMcpToolAllowlist, type McpToolAllowlistConfig } from "./mcp-tool-allowlist.js";
import { GATEWAY_SHUTTING_DOWN_CODE, type ShutdownController } from "./lifecycle.js";
import {
  ACS_DASHBOARD_CSP,
  ACS_DASHBOARD_RESOURCE_URI,
  dashboardOverview,
  executionDetail
} from "./chatgpt-dashboard.js";
import { chatgptDashboardWidgetHtml } from "./chatgpt-dashboard-widget.generated.js";
import { runAdvisorConsultation, type AdvisorConsultPort } from "./advisor-consultation.js";
import {
  PORTFOLIO_V2_WRITES_NOT_IMPLEMENTED_MESSAGE,
  createUnavailablePortfolioClient,
  isPortfolioGithubWriteTool,
  type PortfolioClient
} from "./portfolio-client.js";
import {
  directAgentToolName,
  gatewayMcpInputSchemas,
  jsonRpcRequestSchema,
  MCP_PROTOCOL_VERSION,
  mcpRequiredScopes,
  mcpToolAnnotations,
  mcpToolDescription,
  portfolioToolNames,
  remoteMcpToolNames,
  toolsCallParamsSchema,
  type McpToolName
} from "./public-contracts.js";

type GatewayWorkItemTools = ReturnType<typeof createWorkItemTools>;
type GatewayToolName = (typeof workItemToolNames)[number];
type DirectAgentToolName = typeof directAgentToolName;
type JsonRpcId = string | number | null;

export interface GatewayDirectAgentController {
  callTool(
    name: DirectAgentToolName,
    args: unknown,
    context?: { requestHash: string; actor: string }
  ): Promise<unknown> | unknown;
}

export interface LocalAgentAuditEvent {
  eventType: LocalAgentEventType;
  actor: string;
  agentId: string;
  requestId: string;
  requestHash: string;
  scope: string;
  outcome?: string;
  reason?: string;
  outputBytes?: number;
  exitCode?: number | null;
}

type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

type JsonRpcFailure = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export interface AuthenticatedMcpRequestAudit {
  requestId: string;
  method: string;
  toolName?: string;
  workItemId?: string;
  resolvedActor: string;
  auth: McpAuthenticatedRequest;
}

export type McpHttpResult = {
  statusCode: number;
  body?: JsonRpcSuccess | JsonRpcFailure;
  wwwAuthenticate?: string;
};

export async function handleMcpHttpRequest(input: {
  body: unknown;
  headers: IncomingHttpHeaders;
  tools: GatewayWorkItemTools;
  store: WorkItemStore;
  directAgentController?: GatewayDirectAgentController;
  auth?: McpAuthOptions;
  requireAuthentication?: boolean;
  resourceMetadataUrl?: string;
  requestId?: string;
  remoteAddress?: string;
  auditAuthenticatedRequest?: (event: AuthenticatedMcpRequestAudit) => void;
  auditLocalAgentEvent?: (event: LocalAgentAuditEvent) => void;
  resolveActorId?: (auth: McpAuthenticatedRequest) => string | undefined;
  maxPendingWorkItems?: number;
  portfolioClient?: PortfolioClient;
  toolAllowlist?: McpToolAllowlistConfig;
  shutdownController?: ShutdownController;
  advisor?: AdvisorConsultPort;
}): Promise<McpHttpResult> {
  const request = jsonRpcRequestSchema.safeParse(input.body);
  if (!request.success) {
    return jsonRpcError(null, -32600, "invalid JSON-RPC request", 400);
  }

  if (input.requireAuthentication && isDiscoveryMethod(request.data.method)) {
    const error = await authorizeDiscoveryMethod({
      id: request.data.id,
      headers: input.headers,
      auth: input.auth,
      resourceMetadataUrl: input.resourceMetadataUrl,
      remoteAddress: input.remoteAddress
    });
    if (error) {
      return error;
    }
  }

  if (request.data.method.startsWith("notifications/")) {
    return { statusCode: 202 };
  }

  switch (request.data.method) {
    case "initialize":
      return jsonRpcResult(request.data.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: {
          name: "agent-control-stack-gateway",
          version: "0.1.0"
        }
      });
    case "ping":
      return jsonRpcResult(request.data.id, {});
    case "tools/list":
      return jsonRpcResult(request.data.id, {
        tools: mcpToolDefinitions(Boolean(input.directAgentController), Boolean(input.auth?.oauth))
      });
    case "resources/list":
      return jsonRpcResult(request.data.id, { resources: [resourceDefinition()] });
    case "resources/read":
      return resourceRead(request.data.id, request.data.params);
    case "tools/call":
      return handleToolsCall({
        id: request.data.id,
        requestId: input.requestId,
        params: request.data.params,
        headers: input.headers,
        auth: input.auth,
        resourceMetadataUrl: input.resourceMetadataUrl,
        tools: input.tools,
        store: input.store,
        directAgentController: input.directAgentController,
        remoteAddress: input.remoteAddress,
        auditAuthenticatedRequest: input.auditAuthenticatedRequest,
        auditLocalAgentEvent: input.auditLocalAgentEvent,
        resolveActorId: input.resolveActorId,
        maxPendingWorkItems: input.maxPendingWorkItems,
        portfolioClient: input.portfolioClient,
        toolAllowlist: input.toolAllowlist,
        shutdownController: input.shutdownController,
        advisor: input.advisor
      });
    default:
      return handleProtectedUnsupportedMethod({
        id: request.data.id,
        requestId: input.requestId,
        method: request.data.method,
        headers: input.headers,
        auth: input.auth,
        resourceMetadataUrl: input.resourceMetadataUrl,
        remoteAddress: input.remoteAddress,
        auditAuthenticatedRequest: input.auditAuthenticatedRequest
      });
  }
}

async function authorizeDiscoveryMethod(input: {
  id: JsonRpcId;
  headers: IncomingHttpHeaders;
  auth?: McpAuthOptions;
  resourceMetadataUrl?: string;
  remoteAddress?: string;
}): Promise<McpHttpResult | undefined> {
  const authorization = await authorizeMcpRequest({
    headers: input.headers,
    auth: input.auth,
    requiredScopes: [],
    remoteAddress: input.remoteAddress
  });
  return authorization.ok ? undefined : mcpAuthError(input.id, authorization, input.resourceMetadataUrl, []);
}

function toolNameFromParams(params: unknown): string | undefined {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return undefined;
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function isDiscoveryMethod(method: string): boolean {
  return (
    method === "initialize" ||
    method === "ping" ||
    method === "tools/list" ||
    method === "resources/list" ||
    method === "resources/read" ||
    method.startsWith("notifications/")
  );
}

async function handleToolsCall(input: {
  id: JsonRpcId;
  requestId?: string;
  params: unknown;
  headers: IncomingHttpHeaders;
  auth?: McpAuthOptions;
  resourceMetadataUrl?: string;
  tools: GatewayWorkItemTools;
  store: WorkItemStore;
  directAgentController?: GatewayDirectAgentController;
  remoteAddress?: string;
  auditAuthenticatedRequest?: (event: AuthenticatedMcpRequestAudit) => void;
  auditLocalAgentEvent?: (event: LocalAgentAuditEvent) => void;
  resolveActorId?: (auth: McpAuthenticatedRequest) => string | undefined;
  maxPendingWorkItems?: number;
  portfolioClient?: PortfolioClient;
  toolAllowlist?: McpToolAllowlistConfig;
  shutdownController?: ShutdownController;
  advisor?: AdvisorConsultPort;
}): Promise<McpHttpResult> {
  const portfolioClient = input.portfolioClient ?? createUnavailablePortfolioClient();
  const candidateName = toolNameFromParams(input.params);
  // Reserved / non-read portfolio.* names are GitHub write tools. Refuse them
  // before schema parse so they stay unreachable while proving.eligibleForV2
  // is false or absent (and remain unimplemented even when eligible).
  if (candidateName !== undefined && isPortfolioGithubWriteTool(candidateName)) {
    const authorization = await authorizeMcpRequest({
      headers: input.headers,
      auth: input.auth,
      requiredScopes: ["acs:work:read"],
      remoteAddress: input.remoteAddress
    });
    if (!authorization.ok) {
      return mcpAuthError(input.id, authorization, input.resourceMetadataUrl, ["acs:work:read"]);
    }
    const actor = resolvedMcpActor(authorization.auth);
    input.auditAuthenticatedRequest?.({
      requestId: input.requestId ?? String(input.id ?? ""),
      method: "tools/call",
      toolName: candidateName,
      resolvedActor: actor,
      auth: authorization.auth
    });
    try {
      await portfolioClient.refuseGithubWriteTool(candidateName);
      // refuseGithubWriteTool is Promise<never>; keep a hard stop if a stub resolves.
      return jsonRpcError(input.id, -32000, PORTFOLIO_V2_WRITES_NOT_IMPLEMENTED_MESSAGE, 409);
    } catch (error) {
      return jsonRpcError(input.id, errorCode(error), errorMessage(error), errorStatus(error));
    }
  }

  const parsed = toolsCallParamsSchema.safeParse(input.params);
  if (!parsed.success) {
    return jsonRpcError(input.id, -32602, "invalid tools/call params", 400);
  }

  const authorization = await authorizeMcpRequest({
    headers: input.headers,
    auth: input.auth,
    requiredScopes: mcpRequiredScopes(parsed.data.name),
    remoteAddress: input.remoteAddress
  });
  if (!authorization.ok) {
    if (parsed.data.name === directAgentToolName) {
      input.auditLocalAgentEvent?.({
        eventType: "rejected",
        actor: "unauthenticated",
        agentId: directAgentId(parsed.data.arguments),
        requestId: input.requestId ?? String(input.id ?? ""),
        requestHash: directAgentRequestHash(parsed.data.arguments, "unauthenticated", []),
        scope: mcpRequiredScopes(parsed.data.name)[0] ?? "",
        reason: authorization.error
      });
    }
    return mcpAuthError(input.id, authorization, input.resourceMetadataUrl, mcpRequiredScopes(parsed.data.name));
  }

  if (parsed.data.name === "approve_work_item") {
    const actor = resolvedMcpActor(authorization.auth);
    input.auditAuthenticatedRequest?.({
      requestId: input.requestId ?? String(input.id ?? ""),
      method: "tools/call",
      toolName: parsed.data.name,
      resolvedActor: actor,
      auth: authorization.auth
    });
    return jsonRpcError(input.id, -32002, "MCP identities cannot grant approval", 403);
  }

  const actor = isMutatingTool(parsed.data.name)
    ? input.resolveActorId?.(authorization.auth)
    : resolvedMcpActor(authorization.auth);
  if (!actor) {
    return jsonRpcError(input.id, -32001, "MCP actor is not registered", 403);
  }
  const allowlistIdentity = resolvedMcpActor(authorization.auth);
  if (input.toolAllowlist) {
    const allowlistDecision = evaluateMcpToolAllowlist(input.toolAllowlist, allowlistIdentity, parsed.data.name);
    if (!allowlistDecision.allowed) {
      input.auditAuthenticatedRequest?.({
        requestId: input.requestId ?? String(input.id ?? ""),
        method: "tools/call",
        toolName: parsed.data.name,
        resolvedActor: actor,
        auth: authorization.auth
      });
      return jsonRpcError(input.id, -32003, allowlistDecision.reason, 403);
    }
  }
  if (isMutatingTool(parsed.data.name) && input.shutdownController?.isShuttingDown()) {
    input.auditAuthenticatedRequest?.({
      requestId: input.requestId ?? String(input.id ?? ""),
      method: "tools/call",
      toolName: parsed.data.name,
      resolvedActor: actor,
      auth: authorization.auth
    });
    try {
      input.shutdownController.assertAcceptingMutatingIntake();
    } catch (error) {
      return jsonRpcError(input.id, -32053, error instanceof Error ? error.message : "gateway is shutting down", 503, {
        code: GATEWAY_SHUTTING_DOWN_CODE
      });
    }
  }
  if (parsed.data.name === "create_work_item" && input.maxPendingWorkItems !== undefined) {
    const pending = input.store
      .list()
      .filter((workItem) =>
        ["draft", "pending_policy", "needs_approval", "approved", "running"].includes(workItem.status)
      ).length;
    if (pending >= input.maxPendingWorkItems) {
      return jsonRpcError(input.id, -32029, "pending work-item limit reached", 429);
    }
  }
  try {
    const localAgent =
      parsed.data.name === directAgentToolName
        ? {
            agentId: directAgentId(parsed.data.arguments),
            requestHash: directAgentRequestHash(parsed.data.arguments, actor, authorization.auth.scopes)
          }
        : undefined;
    if (localAgent) {
      input.auditLocalAgentEvent?.({
        eventType: "authorization",
        actor,
        agentId: localAgent.agentId,
        requestId: input.requestId ?? String(input.id ?? ""),
        requestHash: localAgent.requestHash,
        scope: mcpRequiredScopes(parsed.data.name)[0] ?? "",
        outcome: "authorized"
      });
      input.auditLocalAgentEvent?.({
        eventType: "dispatch.started",
        actor,
        agentId: localAgent.agentId,
        requestId: input.requestId ?? String(input.id ?? ""),
        requestHash: localAgent.requestHash,
        scope: mcpRequiredScopes(parsed.data.name)[0] ?? ""
      });
    }
    const result = await callMcpTool({
      tools: input.tools,
      store: input.store,
      directAgentController: input.directAgentController,
      portfolioClient,
      name: parsed.data.name,
      args: parsed.data.arguments ?? {},
      auth: authorization.auth,
      actor,
      advisor: input.advisor,
      shutdownController: input.shutdownController
    });
    // Shadow-mode Jev advisory (log-only, fire-and-forget). Fired ONLY after
    // the policy-gated create_work_item call succeeds. State is redacted and
    // bounded before the loopback System One call. Correlation reuses the
    // canonical work-item id; no trace id is minted at intake.
    if (parsed.data.name === "create_work_item") {
      void maybeRunJevShadowAdvisory(parsed.data.arguments ?? {}, {
        correlation: { workItemId: workItemIdFromToolResult(result) }
      }).catch(() => {});
    }
    if (localAgent) {
      const structured = asStructuredContent(result);
      const stdout = typeof structured.stdout === "string" ? structured.stdout : "";
      const stderr = typeof structured.stderr === "string" ? structured.stderr : "";
      input.auditLocalAgentEvent?.({
        eventType: structured.ok === false ? "failed" : "completed",
        actor,
        agentId: localAgent.agentId,
        requestId: input.requestId ?? String(input.id ?? ""),
        requestHash: localAgent.requestHash,
        scope: mcpRequiredScopes(parsed.data.name)[0] ?? "",
        outcome: structured.ok === false ? "failed" : "succeeded",
        outputBytes: Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8"),
        exitCode: typeof structured.exitCode === "number" ? structured.exitCode : null
      });
    }
    input.auditAuthenticatedRequest?.({
      requestId: input.requestId ?? String(input.id ?? ""),
      method: "tools/call",
      toolName: parsed.data.name,
      workItemId: workItemIdFromToolResult(result),
      resolvedActor: actor,
      auth: authorization.auth
    });
    return jsonRpcResult(input.id, {
      content: [
        {
          type: "text",
          text:
            parsed.data.name === "open_acs_dashboard"
              ? "ACS Control Center loaded."
              : `${parsed.data.name} completed through the gateway MCP path.`
        }
      ],
      structuredContent: asStructuredContent(result),
      ...(parsed.data.name === "open_acs_dashboard"
        ? {
            _meta: {
              dashboard: {
                presentation: "inline"
              }
            }
          }
        : {})
    });
  } catch (error) {
    if (parsed.data.name === directAgentToolName) {
      input.auditLocalAgentEvent?.({
        eventType: "failed",
        actor,
        agentId: directAgentId(parsed.data.arguments),
        requestId: input.requestId ?? String(input.id ?? ""),
        requestHash: directAgentRequestHash(parsed.data.arguments, actor, authorization.auth.scopes),
        scope: mcpRequiredScopes(parsed.data.name)[0] ?? "",
        outcome: "failed",
        reason: errorMessage(error)
      });
    }
    input.auditAuthenticatedRequest?.({
      requestId: input.requestId ?? String(input.id ?? ""),
      method: "tools/call",
      toolName: parsed.data.name,
      resolvedActor: actor,
      auth: authorization.auth
    });
    return jsonRpcError(input.id, errorCode(error), errorMessage(error), errorStatus(error));
  }
}

function asStructuredContent(result: unknown): Record<string, unknown> {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : { result };
}

async function handleProtectedUnsupportedMethod(input: {
  id: JsonRpcId;
  requestId?: string;
  method: string;
  headers: IncomingHttpHeaders;
  auth?: McpAuthOptions;
  resourceMetadataUrl?: string;
  remoteAddress?: string;
  auditAuthenticatedRequest?: (event: AuthenticatedMcpRequestAudit) => void;
}): Promise<McpHttpResult> {
  const authorization = await authorizeMcpRequest({
    headers: input.headers,
    auth: input.auth,
    requiredScopes: [],
    remoteAddress: input.remoteAddress
  });
  if (!authorization.ok) {
    return mcpAuthError(input.id, authorization, input.resourceMetadataUrl, []);
  }
  input.auditAuthenticatedRequest?.({
    requestId: input.requestId ?? String(input.id ?? ""),
    method: input.method,
    resolvedActor: resolvedMcpActor(authorization.auth),
    auth: authorization.auth
  });
  return jsonRpcError(input.id, -32601, `unsupported MCP method: ${input.method}`, 404);
}

async function callMcpTool(input: {
  tools: GatewayWorkItemTools;
  store: WorkItemStore;
  directAgentController?: GatewayDirectAgentController;
  portfolioClient: PortfolioClient;
  name: McpToolName;
  args: unknown;
  auth: McpAuthenticatedRequest;
  actor: string;
  advisor?: AdvisorConsultPort;
  shutdownController?: ShutdownController;
}): Promise<unknown> {
  if (input.name === "consult_advisor") {
    if (!input.advisor) {
      throw new ControlStackError("advisor_not_configured", "advisor consultation is not configured on this gateway");
    }
    return runAdvisorConsultation({
      store: input.store,
      caller: input.advisor.caller,
      readFlight: input.advisor.readFlight,
      request: input.args,
      actor: input.actor
    });
  }
  if (input.name === directAgentToolName) {
    if (!input.directAgentController) {
      throw new ControlStackError("direct_agent_not_configured", "test.agent.run is not configured on this gateway");
    }
    return await input.directAgentController.callTool(directAgentToolName, input.args, {
      requestHash: directAgentRequestHash(input.args, input.actor, input.auth.scopes),
      actor: input.actor
    });
  }
  if (input.name === "open_acs_dashboard") return dashboardOverview(input.store);
  if (input.name === "get_execution_detail") {
    const id = z.object({ id: z.string().min(1) }).parse(input.args).id;
    const detail = executionDetail(input.store, id);
    if (!detail) throw new ControlStackError("work_item_not_found", "work item not found");
    return detail;
  }
  if (isPortfolioTool(input.name)) {
    return callPortfolioTool(input.portfolioClient, input.name, input.args);
  }
  if (input.name === "kill_switch.engage") {
    const { reason: _reason } = z.object({ reason: z.string().min(1) }).parse(input.args);
    input.shutdownController?.beginShutdown();
    return { ok: true, message: "Kill switch engaged. All dispatch and gateway traffic halted." };
  }
  if (input.name === "kill_switch.release") {
    const { reason: _reason } = z.object({ reason: z.string().min(1) }).parse(input.args);
    input.shutdownController?.reset();
    return { ok: true, message: "Kill switch released. Normal operation resumed." };
  }

  return callGatewayTool(input.tools, input.name, input.args, input.auth, input.actor);
}

function callGatewayTool(
  tools: GatewayWorkItemTools,
  name: GatewayToolName,
  args: unknown,
  auth: McpAuthenticatedRequest,
  actor: string
): unknown {
  const handler = tools[name] as (input: unknown) => unknown;
  return handler(bindAuthenticatedActor(name, args, auth, actor));
}

function bindAuthenticatedActor(
  name: GatewayToolName,
  args: unknown,
  auth: McpAuthenticatedRequest,
  actor: string
): unknown {
  if (name === "create_work_item" || name === "policy.evaluate") {
    // MCP identities are agents; caller-supplied requester/requesterSubject are untrusted.
    return { ...requestObject(args), requester: "agent", requesterSubject: actor };
  }
  if (
    name !== "approve_work_item" &&
    name !== "unblock_work_item" &&
    name !== "reject_work_item" &&
    name !== "cancel_work_item"
  ) {
    return args;
  }
  const record = requestObject(args);
  if (name === "approve_work_item") {
    return { ...record, approvedBy: actor };
  }
  return { ...record, actor };
}

function resolvedMcpActor(auth: McpAuthenticatedRequest): string {
  return auth.connectorId ?? auth.subject;
}

function requestObject(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function workItemIdFromToolResult(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  if (typeof record.id === "string") return record.id;
  const workItem = record.workItem;
  if (workItem && typeof workItem === "object" && typeof (workItem as Record<string, unknown>).id === "string") {
    return (workItem as Record<string, string>).id;
  }
  return undefined;
}

function mcpToolDefinitions(includeDirectAgent: boolean, advertiseOAuth: boolean) {
  const toolNames: McpToolName[] = includeDirectAgent
    ? [...remoteMcpToolNames, directAgentToolName]
    : [...remoteMcpToolNames];
  return toolNames.map((name) => {
    const securitySchemes = advertiseOAuth
      ? [{ type: "oauth2" as const, scopes: mcpRequiredScopes(name) }]
      : [{ type: "noauth" as const }];
    return {
      name,
      description: mcpToolDescription(name),
      inputSchema: z.toJSONSchema(gatewayMcpInputSchemas[name], { target: "draft-7", io: "input" }),
      securitySchemes,
      _meta: {
        securitySchemes,
        ...(name === "open_acs_dashboard" ? { ui: { resourceUri: ACS_DASHBOARD_RESOURCE_URI } } : {})
      },
      annotations: mcpToolAnnotations(name)
    };
  });
}

function isMutatingTool(name: McpToolName): boolean {
  if (name === directAgentToolName) return true;
  if (isPortfolioTool(name)) return false;
  return ![
    "get_work_item",
    "list_work_items",
    "explain_policy",
    "policy.evaluate",
    "trace.query",
    "work_item.get_with_history",
    "approval.list_pending",
    "heartbeat.status",
    "envelope.validate",
    "envelope.diff",
    "audit.export",
    "open_acs_dashboard",
    "get_execution_detail"
  ].includes(name);
}

function isPortfolioTool(name: McpToolName): name is (typeof portfolioToolNames)[number] {
  return (portfolioToolNames as readonly string[]).includes(name);
}

async function callPortfolioTool(
  client: PortfolioClient,
  name: (typeof portfolioToolNames)[number],
  args: unknown
): Promise<unknown> {
  const parsed = gatewayMcpInputSchemas[name].parse(args ?? {});
  switch (name) {
    case "portfolio.get_summary":
      return client.getSummary();
    case "portfolio.list_repositories":
      return client.listRepositories(parsed as Parameters<PortfolioClient["listRepositories"]>[0]);
    case "portfolio.list_attention_required":
      return client.listAttentionRequired(parsed as Parameters<PortfolioClient["listAttentionRequired"]>[0]);
    case "portfolio.get_repository":
      return client.getRepository(parsed as Parameters<PortfolioClient["getRepository"]>[0]);
    case "portfolio.list_failures":
      return client.listFailures(parsed as Parameters<PortfolioClient["listFailures"]>[0]);
    case "portfolio.list_pending_work":
      return client.listPendingWork(parsed as Parameters<PortfolioClient["listPendingWork"]>[0]);
    case "portfolio.list_recent_progress":
      return client.listRecentProgress(parsed as Parameters<PortfolioClient["listRecentProgress"]>[0]);
  }
}

function directAgentId(input: unknown): string {
  return input && typeof input === "object" && typeof (input as { agent?: unknown }).agent === "string"
    ? (input as { agent: string }).agent
    : "unknown";
}

function directAgentRequestHash(input: unknown, actor: string, scopes: string[]): string {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return stableHash({
    schemaVersion: "acs.gateway.local-agent-request.v1",
    actor,
    scopes: [...scopes].sort(),
    agent: directAgentId(input),
    prompt: typeof value.prompt === "string" ? value.prompt : "",
    cwd: typeof value.cwd === "string" ? value.cwd : "",
    timeoutSeconds: typeof value.timeoutSeconds === "number" ? value.timeoutSeconds : null,
    permissionMode: typeof value.permissionMode === "string" ? value.permissionMode : "read-only"
  });
}

function resourceDefinition() {
  return {
    name: "acs-dashboard",
    uri: ACS_DASHBOARD_RESOURCE_URI,
    mimeType: "text/html;profile=mcp-app",
    _meta: { ui: { prefersBorder: true, csp: ACS_DASHBOARD_CSP } }
  };
}
function resourceRead(id: JsonRpcId, params: unknown): McpHttpResult {
  if (!z.object({ uri: z.literal(ACS_DASHBOARD_RESOURCE_URI) }).safeParse(params).success)
    return jsonRpcError(id, -32602, "invalid resources/read params", 400);
  return jsonRpcResult(id, { contents: [{ ...resourceDefinition(), text: chatgptDashboardWidgetHtml }] });
}

function jsonRpcResult(id: JsonRpcId, result: unknown, statusCode = 200): McpHttpResult {
  return { statusCode, body: { jsonrpc: "2.0", id, result } };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, statusCode: number, data?: unknown): McpHttpResult {
  return {
    statusCode,
    body: {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(data === undefined ? {} : { data })
      }
    }
  };
}

function mcpAuthError(
  id: JsonRpcId,
  authorization: Exclude<Awaited<ReturnType<typeof authorizeMcpRequest>>, { ok: true }>,
  resourceMetadataUrl: string | undefined,
  scopes: McpScope[]
): McpHttpResult {
  const sharedError = mcpAuthorizationHttpError(authorization, resourceMetadataUrl, scopes);
  return {
    statusCode: authorization.statusCode,
    ...(sharedError.wwwAuthenticate ? { wwwAuthenticate: sharedError.wwwAuthenticate } : {}),
    body: {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: `Authentication required: ${authorization.message}.` }],
        structuredContent: {
          authError: authorization.error,
          requiredScopes: scopes
        },
        ...(sharedError.wwwAuthenticate ? { _meta: { "mcp/www_authenticate": [sharedError.wwwAuthenticate] } } : {}),
        isError: true
      }
    }
  };
}

function errorCode(error: unknown): number {
  if (error instanceof ZodError) return -32602;
  if (error instanceof ControlStackError) return -32000;
  return -32603;
}

function errorStatus(error: unknown): number {
  if (error instanceof ZodError) return 400;
  if (error instanceof ControlStackError) return error.code === "work_item_not_found" ? 404 : 409;
  return 500;
}

function errorMessage(error: unknown): string {
  if (error instanceof ZodError) return "invalid tool arguments";
  if (error instanceof Error) return error.message;
  return "MCP tool call failed";
}

import {
  ControlStackError,
  stableHash,
  type AuditChainVerification,
  formatAuditChainJsonl,
  redactValue,
  collectSensitiveValues
} from "@agent-control-stack/shared";
import {
  type ApprovalGrant,
  createWorkItemSchema,
  approvalRequestHash,
  approvalRequestSchema,
  cancelRequestSchema,
  DEFAULT_WORK_ITEM_LIST_LIMIT,
  defaultExecutionPlanForWorkItem,
  executionActionHash,
  listWorkItemsSchema,
  resolveExecutionBackend,
  rejectRequestSchema,
  type ClaimedWorkItem,
  type PrivilegedTransitionOptions,
  type ReadEventsOptions,
  type StoredAuditEvent,
  type RegistryAgentDetail,
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  type WorkItem,
  type WorkItemStore
} from "@agent-control-stack/work-items";
import { isAuthoritativeRoutingEnabled } from "@agent-control-stack/actor-router";
import { z } from "zod";
import { evaluateContractAdmission } from "./contracts.js";
import { explainPolicy } from "./explain.js";
import { previewWorkItemPolicy } from "./preview.js";
import { ACS_ADMIN_APPROVER } from "./execution-mode.js";
import type { PolicyContext, PolicyDecision, PolicyEngine, PolicyEvaluation, PolicyOperation } from "./policy.js";

export const workItemToolNames = [
  "create_work_item",
  "get_work_item",
  "list_work_items",
  "approve_work_item",
  "unblock_work_item",
  "reject_work_item",
  "cancel_work_item",
  "explain_policy",
  "policy.evaluate",
  "trace.query",
  "work_item.get_with_history",
  "approval.list_pending",
  "heartbeat.status",
  "envelope.validate",
  "envelope.diff",
  "audit.export",
  "redaction.scan",
  "receipt.verify",
  "work_item.claim",
  "work_item.release",
  "actor.register",
  "actor.revoke",
  "capability.grant",
  "capability.revoke",
  "trace.emit"
] as const;

// Note: claim_next_approved_work_item and claim_approved_work_item_by_id are
// intentionally not listed in workItemToolNames (a pre-existing omission this
// slice preserves rather than changes) -- both are reached only via
// createWorkItemTools()/gateWorkerClaim(ById), never off this name list.

const idInputSchema = z.object({ id: z.string().min(1) });
const policyEvaluateInputSchema = createWorkItemSchema.extend({ dry_run: z.literal(true) }).strict();
const traceQueryInputSchema = z
  .object({
    workItemId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    afterSequence: z.number().int().min(0).optional(),
    beforeSequence: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(MAX_EVENT_LIMIT).optional()
  })
  .strict();
const getWithHistoryInputSchema = z
  .object({ id: z.string().min(1), eventLimit: z.number().int().min(0).max(MAX_EVENT_LIMIT).optional() })
  .strict();
const approvalListPendingInputSchema = z.object({ olderThanMinutes: z.number().int().min(0).optional() }).strict();
const heartbeatStatusInputSchema = z.object({}).strict();
const _envelopeValidateInputSchema = createWorkItemSchema;
const envelopeDiffInputSchema = z.object({ id: z.string().min(1), expectedHash: z.string().min(1) }).strict();
const auditExportInputSchema = z.object({ verify: z.boolean().optional() }).strict();
const redactionScanInputSchema = z
  .object({ text: z.string().max(100_000), context: z.record(z.string(), z.unknown()).optional() })
  .strict();
const receiptVerifyInputSchema = z.object({}).strict();
const workItemClaimInputSchema = z
  .object({
    id: z.string().min(1),
    workerId: z.string().min(1),
    expectedActionHash: z.string().min(1),
    leaseMs: z.number().int().positive().optional()
  })
  .strict();
const workItemReleaseInputSchema = z
  .object({
    id: z.string().min(1),
    workerId: z.string().min(1),
    leaseToken: z.string().min(1)
  })
  .strict();
const actorRegisterInputSchema = z
  .object({
    id: z.string().min(1),
    actorType: z.enum(["HUMAN", "SYSTEM", "AGENT", "SERVICE"]),
    displayName: z.string().min(1),
    externalRef: z.string().optional(),
    registeredByActorId: z.string().optional()
  })
  .strict();
const actorRevokeInputSchema = z
  .object({
    id: z.string().min(1),
    actorId: z.string().min(1)
  })
  .strict();
const capabilityGrantInputSchema = z
  .object({
    agentId: z.string().min(1),
    capabilities: z.array(
      z.object({
        name: z.string().min(1),
        description: z.string().optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional()
      })
    ),
    actorId: z.string().min(1)
  })
  .strict();
const capabilityRevokeInputSchema = z
  .object({
    agentId: z.string().min(1),
    capabilityNames: z.array(z.string().min(1)),
    actorId: z.string().min(1)
  })
  .strict();
const traceEmitInputSchema = z
  .object({
    name: z.string().min(1).max(128),
    workItemId: z.string().optional(),
    actor: z.string().min(1),
    agentId: z.string().min(1),
    requestId: z.string().optional(),
    requestHash: z.string().optional(),
    scope: z.string().optional(),
    target: z.string().optional(),
    outcome: z.string().optional(),
    reason: z.string().optional(),
    outputBytes: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().nullable().optional(),
    attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
  })
  .strict();
const unblockInputSchema = idInputSchema.extend({ actor: z.string().min(1) });
const claimInputSchema = z.object({
  workerId: z.string().min(1),
  leaseMs: z.number().int().positive().optional()
});
const claimByIdInputSchema = idInputSchema.extend({
  workerId: z.string().min(1),
  leaseMs: z.number().int().positive().optional(),
  executionModeFence: z.literal("admin").optional()
});
const approvalInputSchema = idInputSchema.merge(approvalRequestSchema);
const cancelInputSchema = idInputSchema.merge(cancelRequestSchema);
const rejectInputSchema = idInputSchema.merge(rejectRequestSchema);
const retryInputSchema = idInputSchema.extend({ actor: z.string().min(1), reason: z.string().min(1).max(2_000) });
const cloneInputSchema = idInputSchema.extend({
  actor: z.string().min(1),
  title: z.string().min(1).max(512).optional(),
  intent: z.string().min(1).max(4_000).optional(),
  target: z.record(z.string(), z.unknown()).optional(),
  requestedActions: z
    .array(
      z.object({
        kind: z.string().min(1),
        description: z.string().min(1),
        params: z.record(z.string(), z.unknown()).default({})
      })
    )
    .max(32)
    .optional(),
  risk: z.enum(["low", "medium", "high", "critical"]).optional()
});
const ACS_ADMIN_ACTOR = "acs:admin";
const policyTransition = { via: "policy_gate" } satisfies PrivilegedTransitionOptions;
const routingTransition = { via: "policy_gate" } satisfies PrivilegedTransitionOptions;
const domainTransition = { via: "domain_service" } satisfies PrivilegedTransitionOptions;

export function evaluateAndRecordPolicy(
  store: WorkItemStore,
  policy: PolicyEngine,
  workItem: WorkItem,
  actor: string,
  operation: PolicyOperation
): { decision: PolicyDecision; evaluations: PolicyEvaluation[] } {
  const evaluations = policy.evaluateWorkItem(workItem, actor, operation);
  const decision = policy.summarize(evaluations);
  if (evaluations.length === 0) {
    store.recordPolicyDecision({
      workItemId: workItem.id,
      actionHash: stableHash({ workItemId: workItem.id, operation, actions: [] }),
      context: { workItemId: workItem.id, actor, operation, actions: [] },
      ...decision
    });
    return { decision, evaluations };
  }

  for (const evaluation of evaluations) {
    store.recordPolicyDecision({
      workItemId: workItem.id,
      actionHash: evaluation.actionHash,
      context: policyContextAuditReceipt(evaluation.context),
      ...evaluation.decision
    });
  }
  return { decision, evaluations };
}

export function applyPolicyStatus(store: WorkItemStore, workItem: WorkItem, decision: PolicyDecision): WorkItem {
  if (decision.decision === "deny") {
    return workItem.status === "blocked" ? workItem : store.blockWorkItem(workItem.id, policyTransition);
  }

  const pending =
    workItem.status === "draft" ? store.transition(workItem.id, "pending_policy", policyTransition) : workItem;
  if (decision.decision === "require_approval") {
    return pending.status === "needs_approval"
      ? pending
      : store.transition(pending.id, "needs_approval", policyTransition);
  }
  return pending.status === "approved" ? pending : store.approveWorkItem(pending.id, policyTransition);
}

export function gateApproval(
  store: WorkItemStore,
  policy: PolicyEngine,
  input: unknown
): { decision: PolicyDecision; workItem: WorkItem; approvals: ApprovalGrant[] } {
  if (!hasActionHash(input)) {
    throw new ControlStackError(
      "approval_action_hash_required",
      "approval_action_hash_required: actionHash is required"
    );
  }
  const parsed = approvalInputSchema.parse(input);
  return store.withTransaction(() => gateApprovalInTransaction(store, policy, parsed));
}

function gateApprovalInTransaction(
  store: WorkItemStore,
  policy: PolicyEngine,
  parsed: z.infer<typeof approvalInputSchema>
): { decision: PolicyDecision; workItem: WorkItem; approvals: ApprovalGrant[] } {
  const workItem = store.get(parsed.id);
  if (!workItem) {
    throw new ControlStackError("work_item_not_found", `work item not found: ${parsed.id}`);
  }

  // Idempotent replay: an approval for this exact action hash is already granted and
  // unexpired and the item is already approved. Re-run the policy evaluation (so the
  // approver is still authorized and the hash still matches a required action) but record
  // nothing: no second policy.decided / approval.granted, and no refreshed approval expiry.
  // Anything else (deny, unknown hash, expired or consumed approval) takes the normal path.
  // A different approver is a real update, not a replay: in particular a human must still
  // be able to supersede an acs:admin approval. The approver is read from the current base
  // grant (the record recordApproval updates), so Alice-then-Bob followed by Bob again is a replay.
  // The current execution plan must also carry a valid approval for this action: a superseded
  // plan leaves the base grant in place but needs grantExecutionPlanApproval on the new plan.
  const grant = store.getApprovalGrant(workItem.id, parsed.actionHash);
  const currentPlan = store.getCurrentExecutionPlan(workItem.id);
  const planApproval = currentPlan
    ? store.getExecutionPlanApproval(workItem.id, currentPlan.planHash, parsed.actionHash)
    : undefined;
  // An acs:admin plan approval is only a replay for acs:admin itself: a human must still reach
  // grantExecutionPlanApproval so the admin grant on the current plan is invalidated.
  const planApprovalReplayable =
    planApproval?.status === "granted" &&
    (planApproval.approvedByActorId !== ACS_ADMIN_ACTOR || parsed.approvedBy === ACS_ADMIN_ACTOR);
  if (
    planApprovalReplayable &&
    workItem.status === "approved" &&
    grant?.status === "granted" &&
    grant.approvedBy === parsed.approvedBy &&
    store.hasApproval(workItem.id, parsed.actionHash)
  ) {
    const replayEvaluations = policy.evaluateWorkItem(workItem, parsed.approvedBy, "approve");
    const replayDecision = policy.summarize(replayEvaluations);
    const replayMatches = approvalRequired(replayEvaluations).some(
      (evaluation) => evaluation.actionHash === parsed.actionHash
    );
    if (replayDecision.decision !== "deny" && replayMatches) {
      // The response reports the current evaluation, so any evaluation that differs from what
      // is already recorded is recorded too; an unchanged policy appends nothing.
      recordChangedEvaluations(store, workItem.id, replayEvaluations);
      return { decision: replayDecision, workItem, approvals: [] };
    }
  }

  const { decision, evaluations } = evaluateAndRecordPolicy(store, policy, workItem, parsed.approvedBy, "approve");
  if (decision.decision === "deny") {
    return { decision, workItem, approvals: [] };
  }

  const required = approvalRequired(evaluations);
  const requiredHashes = new Set(required.map((evaluation) => evaluation.actionHash));
  const requestedHashes = new Set(evaluations.map((evaluation) => evaluation.actionHash));
  const hashes = [parsed.actionHash];

  const approvals: ApprovalGrant[] = [];
  for (const actionHash of hashes) {
    if (!requestedHashes.has(actionHash)) {
      throw new ControlStackError(
        "approval_action_mismatch",
        `approval action hash does not match work item: ${actionHash}`
      );
    }
    if (!requiredHashes.has(actionHash)) {
      throw new ControlStackError("approval_not_required", `approval is not required for action hash: ${actionHash}`);
    }
    approvals.push(
      store.recordApproval({
        workItemId: workItem.id,
        actionHash,
        approvedBy: parsed.approvedBy,
        reason: parsed.reason
      })
    );
    const plan = ensureExecutionPlan(store, workItem, parsed.approvedBy);
    store.grantExecutionPlanApproval(
      {
        workItemId: workItem.id,
        planHash: plan.planHash,
        actionHash,
        approvedByActorId: parsed.approvedBy,
        reason: parsed.reason
      },
      policyTransition
    );
  }

  const missingApproval = required.find((evaluation) => !store.hasApproval(workItem.id, evaluation.actionHash));

  return {
    decision,
    workItem:
      missingApproval || workItem.status === "approved"
        ? workItem
        : store.approveWorkItem(workItem.id, policyTransition),
    approvals
  };
}

const DECISION_FIELDS = [
  "decision",
  "reason",
  "matchedRules",
  "requiredApprover",
  "maxRuntimeMs",
  "allowedPaths"
] as const;

/** Canonical form of every PolicyDecision field, so any change to the decision is detected. */
function canonicalDecision(decision: Record<string, unknown>): string {
  return JSON.stringify(DECISION_FIELDS.map((field) => decision[field] ?? null));
}

/** Newest recorded policy.decided body for an action hash, paging back so event volume cannot hide it. */
function latestRecordedDecision(
  store: WorkItemStore,
  workItemId: string,
  actionHash: string
): Record<string, unknown> | undefined {
  const pageSize = 500;
  let beforeSequence: number | undefined;
  for (;;) {
    const page = store.readEvents({
      name: "policy.decided",
      workItemId,
      limit: pageSize,
      ...(beforeSequence === undefined ? {} : { beforeSequence })
    });
    const match = page
      .filter((event) => (event.body as { actionHash?: string } | undefined)?.actionHash === actionHash)
      .at(-1);
    if (match) {
      return match.body as Record<string, unknown>;
    }
    if (page.length < pageSize) {
      return undefined;
    }
    beforeSequence = page[0]!.sequence;
  }
}

function recordChangedEvaluations(store: WorkItemStore, workItemId: string, evaluations: PolicyEvaluation[]): void {
  for (const evaluation of evaluations) {
    const latest = latestRecordedDecision(store, workItemId, evaluation.actionHash);
    if (latest === undefined || canonicalDecision(latest) !== canonicalDecision({ ...evaluation.decision })) {
      store.recordPolicyDecision({
        workItemId,
        actionHash: evaluation.actionHash,
        context: policyContextAuditReceipt(evaluation.context),
        ...evaluation.decision
      });
    }
  }
}

function hasActionHash(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    typeof (input as { actionHash?: unknown }).actionHash === "string" &&
    (input as { actionHash: string }).actionHash.trim().length > 0
  );
}

export function gateUnblock(
  store: WorkItemStore,
  policy: PolicyEngine,
  input: unknown
): { decision: PolicyDecision; workItem: WorkItem } {
  const parsed = unblockInputSchema.parse(input);
  return store.withTransaction(() => gateUnblockInTransaction(store, policy, parsed));
}

function gateUnblockInTransaction(
  store: WorkItemStore,
  policy: PolicyEngine,
  parsed: z.infer<typeof unblockInputSchema>
): { decision: PolicyDecision; workItem: WorkItem } {
  const workItem = store.get(parsed.id);
  if (!workItem) {
    throw new ControlStackError("work_item_not_found", `work item not found: ${parsed.id}`);
  }

  const { decision } = evaluateAndRecordPolicy(store, policy, workItem, parsed.actor, "unblock");
  if (decision.decision === "deny") {
    return {
      decision,
      workItem: workItem.status === "blocked" ? workItem : store.blockWorkItem(workItem.id, policyTransition)
    };
  }

  const pending = workItem.status === "blocked" ? store.unblockWorkItem(workItem.id, policyTransition) : workItem;
  if (decision.decision === "require_approval") {
    return {
      decision,
      workItem:
        pending.status === "needs_approval" ? pending : store.transition(pending.id, "needs_approval", policyTransition)
    };
  }
  return {
    decision,
    workItem:
      pending.status === "pending_policy" ? pending : store.transition(pending.id, "pending_policy", policyTransition)
  };
}

export function gateWorkerClaim(
  store: WorkItemStore,
  policy: PolicyEngine,
  input: unknown
): ClaimedWorkItem | undefined {
  const parsed = claimInputSchema.parse(input);
  return store.withTransaction(() => gateWorkerClaimInTransaction(store, policy, parsed));
}

/**
 * Claim-time re-evaluation said the item now needs approval, but it was approved earlier (for example
 * under the command-blind read-only rule). Send it back to `needs_approval` so a human sees it again.
 * The policy decision itself is already on the audit chain via `evaluateAndRecordPolicy`. Approved has
 * no direct edge to needs_approval, so this goes approved -> blocked -> pending_policy -> needs_approval,
 * each step an audited status event. It is never left blocked and never dropped.
 */
function returnApprovedItemToApproval(store: WorkItemStore, id: string): void {
  store.blockWorkItem(id, policyTransition);
  store.unblockWorkItem(id, policyTransition);
  store.transition(id, "needs_approval", policyTransition);
}

function gateWorkerClaimInTransaction(
  store: WorkItemStore,
  policy: PolicyEngine,
  parsed: z.infer<typeof claimInputSchema>
): ClaimedWorkItem | undefined {
  const candidates = store
    .list({ status: "approved" })
    .filter((workItem) => store.isWorkItemEligibleForWorker(workItem, parsed.workerId, ACS_ADMIN_APPROVER))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
    .filter((workItem) => authoritativeRouteAllows(store, workItem.id, parsed.workerId));
  for (const candidate of candidates) {
    const outcome = claimSelectedCandidate(store, policy, parsed, candidate);
    // A stale candidate was returned to needs_approval. Later approved items may still be executable, so
    // keep scanning instead of spending this one-shot claim on the stale item.
    if (outcome !== REQUEUED) return outcome;
  }
  return undefined;
}

/** Sentinel: the selected candidate was returned to approval, so the caller should try the next one. */
const REQUEUED = Symbol("requeued");

function claimSelectedCandidate(
  store: WorkItemStore,
  policy: PolicyEngine,
  parsed: z.infer<typeof claimInputSchema>,
  candidate: WorkItem
): ClaimedWorkItem | undefined | typeof REQUEUED {
  const { decision, evaluations } = evaluateAndRecordPolicy(store, policy, candidate, parsed.workerId, "claim");
  const plan = ensureExecutionPlan(store, candidate, parsed.workerId);
  const policyDecisionHash = stableHash({
    schemaVersion: "acs.execution-plan-policy-decision.v1",
    planHash: plan.planHash,
    steps: evaluations.map((evaluation) => ({
      actionHash: evaluation.actionHash,
      decision: evaluation.decision.decision
    }))
  });
  const admission =
    decision.decision === "deny"
      ? undefined
      : store.admitExecutionPlan(
          {
            workItemId: candidate.id,
            planHash: plan.planHash,
            policyVersion: "acs.policy.v1",
            policyDecisionHash,
            requiresApproval: decision.decision === "require_approval",
            admittedByActorId: parsed.workerId
          },
          policyTransition
        );
  const required = approvalRequired(evaluations);
  const missing = required.find((evaluation) => !store.hasApproval(candidate.id, evaluation.actionHash));
  const planApprovals = required.map((evaluation) =>
    store.getExecutionPlanApproval(candidate.id, plan.planHash, evaluation.actionHash)
  );
  if (decision.decision === "require_approval" && (missing || planApprovals.some((approval) => !approval))) {
    returnApprovedItemToApproval(store, candidate.id);
    return REQUEUED;
  }
  if (decision.decision === "deny" || !admission || missing || planApprovals.some((approval) => !approval)) {
    const blocked = store.blockWorkItem(candidate.id, policyTransition);
    return {
      ...blocked,
      workerId: parsed.workerId,
      leaseToken: "",
      leaseId: "",
      actionHash: "",
      startedAt: blocked.updatedAt,
      leaseExpiresAt: blocked.updatedAt
    };
  }

  // Every required plan approval - not just the first - must be represented
  // in and atomically consumed by the lease's authority, so a multi-action
  // approval-required plan can't dispatch with only one of its approvals
  // actually bound. planApprovals[0] (if any) rides the lease's single
  // `approvalId` column; the rest go through additionalApprovals, consumed
  // transactionally with lease issuance the same way.
  const [firstApproval, ...restApprovals] = planApprovals;
  const running = store.claimApprovedWorkItemById(candidate.id, executionActionHash(candidate), parsed.workerId, {
    leaseMs: parsed.leaseMs,
    adminApprovalActorId: ACS_ADMIN_APPROVER,
    attemptAuthority: {
      planHash: plan.planHash,
      admissionId: admission.admissionId,
      ...(firstApproval ? { approvalId: firstApproval.approvalId } : {}),
      additionalApprovals: restApprovals
        .filter((approval): approval is NonNullable<typeof approval> => approval !== undefined)
        .map((approval) => ({ approvalId: approval.approvalId, actionHash: approval.actionHash })),
      policyVersion: admission.policyVersion,
      policyDecisionHash: admission.policyDecisionHash
    }
  });
  if (!running) return undefined;
  for (const evaluation of required) {
    store.consumeApproval(running.id, evaluation.actionHash, {
      requestHash: approvalRequestHash(running.id, evaluation.actionHash)
    });
  }
  return running;
}

/**
 * Exact-id sibling of gateWorkerClaim, for resuming a specific work item
 * (e.g. resume_dc_call) rather than claiming whatever is oldest-approved.
 * Mirrors gateWorkerClaimInTransaction step for step -- same claim-time
 * policy re-evaluation, same execution-plan admission, same post-claim
 * approval consumption -- scoped to one work item id, and the execution
 * action hash passed to the store is always recomputed here from the
 * freshly loaded candidate, never accepted from a caller.
 */
export function gateWorkerClaimById(
  store: WorkItemStore,
  policy: PolicyEngine,
  input: unknown
): ClaimedWorkItem | undefined {
  const parsed = claimByIdInputSchema.parse(input);
  return store.withTransaction(() => gateWorkerClaimByIdInTransaction(store, policy, parsed));
}

function gateWorkerClaimByIdInTransaction(
  store: WorkItemStore,
  policy: PolicyEngine,
  parsed: z.infer<typeof claimByIdInputSchema>
): ClaimedWorkItem | undefined {
  const candidate = store.get(parsed.id);
  if (!candidate || candidate.status !== "approved") {
    return undefined;
  }
  const assignment = store.getWorkItemAssignment(candidate.id);
  // A durable assignment is a routing decision, not a hint. A different worker
  // must never claim it, and must never be handed a parallel work item to claim
  // instead, because that would let a bridge bypass routing by retrying. Callers
  // surface this as work_item_assignment_mismatch and an operator must reassign.
  // findNextApprovedWorkItemForWorker (claim_next_approved_work_item) applies the
  // same rule by selection rather than by error.
  if (assignment && assignment.selectedWorkerId !== parsed.workerId) {
    throw new ControlStackError("work_item_assignment_mismatch", "work item is assigned to another worker");
  }
  const targetedAgents = (candidate.target.services ?? []).filter((agentId) => store.getRegistryAgent(agentId));
  if (targetedAgents.length > 0 && !targetedAgents.includes(parsed.workerId)) {
    throw new ControlStackError("worker_target_mismatch", "work item targets a different registered agent");
  }
  if (!authoritativeRouteAllows(store, candidate.id, parsed.workerId)) {
    return undefined;
  }

  const { decision, evaluations } = evaluateAndRecordPolicy(store, policy, candidate, parsed.workerId, "claim");
  const plan = ensureExecutionPlan(store, candidate, parsed.workerId);
  const policyDecisionHash = stableHash({
    schemaVersion: "acs.execution-plan-policy-decision.v1",
    planHash: plan.planHash,
    steps: evaluations.map((evaluation) => ({
      actionHash: evaluation.actionHash,
      decision: evaluation.decision.decision
    }))
  });
  const admission =
    decision.decision === "deny"
      ? undefined
      : store.admitExecutionPlan(
          {
            workItemId: candidate.id,
            planHash: plan.planHash,
            policyVersion: "acs.policy.v1",
            policyDecisionHash,
            requiresApproval: decision.decision === "require_approval",
            admittedByActorId: parsed.workerId
          },
          policyTransition
        );
  const required = approvalRequired(evaluations);
  const missing = required.find((evaluation) => !store.hasApproval(candidate.id, evaluation.actionHash));
  const planApprovals = required.map((evaluation) =>
    store.getExecutionPlanApproval(candidate.id, plan.planHash, evaluation.actionHash)
  );
  if (decision.decision === "require_approval" && (missing || planApprovals.some((approval) => !approval))) {
    returnApprovedItemToApproval(store, candidate.id);
    return undefined;
  }
  if (decision.decision === "deny" || !admission || missing || planApprovals.some((approval) => !approval)) {
    const blocked = store.blockWorkItem(candidate.id, policyTransition);
    return {
      ...blocked,
      workerId: parsed.workerId,
      leaseToken: "",
      leaseId: "",
      actionHash: "",
      startedAt: blocked.updatedAt,
      leaseExpiresAt: blocked.updatedAt
    };
  }

  const [firstApproval, ...restApprovals] = planApprovals;
  const running = store.claimApprovedWorkItemById(candidate.id, executionActionHash(candidate), parsed.workerId, {
    leaseMs: parsed.leaseMs,
    adminApprovalActorId: ACS_ADMIN_APPROVER,
    ...(parsed.executionModeFence
      ? {
          executionModeFence: { mode: "admin" as const, approvedByActorId: ACS_ADMIN_APPROVER }
        }
      : {}),
    attemptAuthority: {
      planHash: plan.planHash,
      admissionId: admission.admissionId,
      ...(firstApproval ? { approvalId: firstApproval.approvalId } : {}),
      additionalApprovals: restApprovals
        .filter((approval): approval is NonNullable<typeof approval> => approval !== undefined)
        .map((approval) => ({ approvalId: approval.approvalId, actionHash: approval.actionHash })),
      policyVersion: admission.policyVersion,
      policyDecisionHash: admission.policyDecisionHash
    }
  });
  if (!running) return undefined;
  for (const evaluation of required) {
    store.consumeApproval(running.id, evaluation.actionHash, {
      requestHash: approvalRequestHash(running.id, evaluation.actionHash)
    });
  }
  return running;
}

function ensureExecutionPlan(store: WorkItemStore, workItem: WorkItem, actor: string) {
  return (
    store.getCurrentExecutionPlan(workItem.id) ??
    store.createExecutionPlan({
      workItemId: workItem.id,
      // The execution backend is a process-wide deployment setting. Gateway
      // (approval) and worker (claim) must share ACS_EXECUTION_BACKEND so the
      // plan hash is consistent; the worker additionally fails closed if the
      // admitted plan's mode does not match its configured backend.
      definition: defaultExecutionPlanForWorkItem(workItem, { executionMode: resolveExecutionBackend() }),
      createdByActorId: actor
    })
  );
}

export function createWorkItemTools(store: WorkItemStore, policy: PolicyEngine) {
  return {
    create_work_item(input: unknown): WorkItem {
      return store.withTransaction(() => {
        evaluateContractAdmission(input);
        const workItem = store.create(input);
        const { decision } = evaluateAndRecordPolicy(store, policy, workItem, workItem.requester, "create");
        return applyPolicyStatus(store, workItem, decision);
      });
    },
    get_work_item(input: unknown): WorkItem | undefined {
      const parsed = idInputSchema.parse(input);
      return store.get(parsed.id);
    },
    list_work_items(input: unknown = {}): WorkItem[] {
      const parsed = listWorkItemsSchema.parse(input ?? {});
      // Public list surface always applies a page size (default or client-provided,
      // clamped to MAX_WORK_ITEM_LIST_LIMIT inside the schema).
      return store.list({
        ...parsed,
        limit: parsed.limit ?? DEFAULT_WORK_ITEM_LIST_LIMIT
      });
    },
    explain_policy(input: unknown) {
      return explainPolicy(input);
    },
    "policy.evaluate"(input: unknown) {
      const { dry_run: _dryRun, ...candidate } = policyEvaluateInputSchema.parse(input);
      return previewWorkItemPolicy(policy, candidate);
    },
    "trace.query"(input: unknown): StoredAuditEvent[] {
      const parsed = traceQueryInputSchema.parse(input);
      const options: ReadEventsOptions = {
        limit: parsed.limit ?? DEFAULT_EVENT_LIMIT,
        ...(parsed.workItemId ? { workItemId: parsed.workItemId } : {}),
        ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
        ...(parsed.name ? { name: parsed.name } : {}),
        ...(parsed.afterSequence !== undefined ? { afterSequence: parsed.afterSequence } : {}),
        ...(parsed.beforeSequence !== undefined ? { beforeSequence: parsed.beforeSequence } : {})
      };
      return store.readEvents(options);
    },
    "work_item.get_with_history"(input: unknown): { workItem: WorkItem; events: StoredAuditEvent[] } | undefined {
      const parsed = getWithHistoryInputSchema.parse(input);
      const workItem = store.get(parsed.id);
      if (!workItem) return undefined;
      const events = store.readEvents({
        workItemId: parsed.id,
        limit: parsed.eventLimit ?? DEFAULT_EVENT_LIMIT
      });
      return { workItem, events };
    },
    "approval.list_pending"(input: unknown): {
      count: number;
      items: Array<{ id: string; actionHash: string; updatedAt: string; ageMinutes: number }>;
    } {
      const parsed = approvalListPendingInputSchema.parse(input);
      const olderThanMinutes = parsed.olderThanMinutes ?? 0;
      const now = Date.now();
      const items = store
        .list()
        .filter((wi) => wi.status === "needs_approval")
        .map((wi) => ({
          id: wi.id,
          actionHash: executionActionHash(wi),
          updatedAt: wi.updatedAt,
          ageMinutes: Math.floor((now - new Date(wi.updatedAt).getTime()) / 60_000)
        }))
        .filter((entry) => entry.ageMinutes >= olderThanMinutes)
        .sort((a, b) => b.ageMinutes - a.ageMinutes);
      return { count: items.length, items };
    },
    "heartbeat.status"(_input: unknown): {
      staleAgents: Array<{ id: string; name: string; status: string; lastHeartbeatAt?: string; lastError?: string }>;
    } {
      heartbeatStatusInputSchema.parse(_input);
      const agents: RegistryAgentDetail[] = store.listRegistryAgents();
      const staleAgents = agents
        .filter((a) => a.status === "OFFLINE" || a.status === "ERROR" || a.status === "UNKNOWN")
        .map((a) => ({
          id: a.id,
          name: a.name,
          status: a.status,
          lastHeartbeatAt: a.lastHeartbeatAt,
          lastError: a.lastError
        }));
      return { staleAgents };
    },
    "envelope.validate"(input: unknown): { valid: boolean; actionHash: string; errors?: string[] } {
      const result = createWorkItemSchema.safeParse(input);
      if (!result.success) {
        return {
          valid: false,
          actionHash: "",
          errors: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)
        };
      }
      const hash = executionActionHash(result.data as unknown as Parameters<typeof executionActionHash>[0]);
      return { valid: true, actionHash: hash };
    },
    "envelope.diff"(input: unknown): {
      match: boolean;
      currentHash: string;
      expectedHash: string;
      changedFields?: string[];
    } {
      const parsed = envelopeDiffInputSchema.parse(input);
      const workItem = store.get(parsed.id);
      if (!workItem) throw new ControlStackError(`work item ${parsed.id} not found`, "NOT_FOUND");
      const currentHash = executionActionHash(workItem);
      const match = currentHash === parsed.expectedHash;
      if (match) return { match: true, currentHash, expectedHash: parsed.expectedHash };
      // Identify which hash-bound fields differ by recomputing each field's contribution
      const hashFields = ["requester", "intent", "target", "requestedActions", "risk"] as const;
      const changedFields: string[] = [];
      const baseline = {
        id: workItem.id,
        requester: workItem.requester,
        intent: workItem.intent,
        target: workItem.target,
        requestedActions: workItem.requestedActions,
        risk: workItem.risk
      };
      for (const field of hashFields) {
        const without = { ...baseline, [field]: "__SENTINEL__" };
        const withoutHash = stableHash({
          domain: "acs.execution-action",
          workItemId: without.id,
          requester: without.requester,
          intent: without.intent,
          target: without.target,
          requestedActions: without.requestedActions,
          risk: without.risk
        });
        // If removing this field changes the hash differently, it contributed to the mismatch
        if (withoutHash !== currentHash) changedFields.push(field);
      }
      return { match: false, currentHash, expectedHash: parsed.expectedHash, changedFields };
    },
    "audit.export"(input: unknown): { jsonl: string; eventCount: number; verification?: AuditChainVerification } {
      const parsed = auditExportInputSchema.parse(input);
      const events = store.readEvents({ limit: MAX_EVENT_LIMIT });
      const jsonl = formatAuditChainJsonl(events);
      const result: { jsonl: string; eventCount: number; verification?: AuditChainVerification } = {
        jsonl,
        eventCount: events.length
      };
      if (parsed.verify) {
        result.verification = store.verifyAuditChain();
      }
      return result;
    },
    "redaction.scan"(input: unknown): {
      clean: boolean;
      redacted: string;
      sensitiveCount: number;
      sensitiveKeys: string[];
    } {
      const parsed = redactionScanInputSchema.parse(input);
      const contextSecrets = parsed.context ? collectSensitiveValues(parsed.context) : [];
      const redacted = redactValue(parsed.text, contextSecrets);
      const sensitiveKeys = collectSensitiveValues(parsed.text);
      const allSecrets = [...new Set([...contextSecrets, ...sensitiveKeys])];
      return {
        clean: allSecrets.length === 0,
        redacted: typeof redacted === "string" ? redacted : JSON.stringify(redacted),
        sensitiveCount: allSecrets.length,
        sensitiveKeys: sensitiveKeys.length > 0 ? ["(detected in text)"] : []
      };
    },
    "receipt.verify"(_input: unknown): AuditChainVerification {
      receiptVerifyInputSchema.parse(_input);
      return store.verifyAuditChain();
    },
    "work_item.claim"(input: unknown): ClaimedWorkItem | undefined {
      const parsed = workItemClaimInputSchema.parse(input);
      return store.claimApprovedWorkItemById(parsed.id, parsed.expectedActionHash, parsed.workerId, {
        leaseMs: parsed.leaseMs
      });
    },
    "work_item.release"(input: unknown): { ok: boolean; message: string } {
      const parsed = workItemReleaseInputSchema.parse(input);
      const workItem = store.get(parsed.id);
      if (!workItem) throw new ControlStackError(`work item ${parsed.id} not found`, "NOT_FOUND");
      // Transition work item back to pending_policy (releases any claim)
      store.transition(parsed.id, "pending_policy", {
        actor: parsed.workerId,
        requestHash: parsed.leaseToken
      } as any);
      return { ok: true, message: "Claim released, work item returned to pending_policy" };
    },
    "actor.register"(input: unknown): { id: string; actorType: string; displayName: string; createdAt: string } {
      const parsed = actorRegisterInputSchema.parse(input);
      const actor = store.registerActor({
        id: parsed.id,
        actorType: parsed.actorType,
        displayName: parsed.displayName,
        externalRef: parsed.externalRef,
        registeredByActorId: parsed.registeredByActorId,
        now: new Date()
      });
      return { id: actor.id, actorType: actor.actorType, displayName: actor.displayName, createdAt: actor.createdAt };
    },
    "actor.revoke"(input: unknown): { ok: boolean; message: string } {
      const parsed = actorRevokeInputSchema.parse(input);
      const agents = store.listRegistryAgents();
      const agent = agents.find((a) => a.createdByActorId === parsed.id || a.updatedByActorId === parsed.id);
      if (!agent) return { ok: false, message: "no registry agent found for actor" };
      store.updateRegistryAgent(agent.id, { status: "OFFLINE", actorId: parsed.actorId, now: new Date() });
      return { ok: true, message: "actor revoked (agent set to OFFLINE)" };
    },
    "capability.grant"(input: unknown): { granted: number; agentId: string } {
      const parsed = capabilityGrantInputSchema.parse(input);
      const caps = parsed.capabilities.map((c) => ({
        name: c.name,
        description: c.description,
        inputSchema: c.inputSchema
      }));
      store.replaceAgentCapabilities(parsed.agentId, caps, parsed.actorId);
      return { granted: parsed.capabilities.length, agentId: parsed.agentId };
    },
    "capability.revoke"(input: unknown): { revoked: number; agentId: string } {
      const parsed = capabilityRevokeInputSchema.parse(input);
      const current = store.listAgentCapabilities(parsed.agentId);
      const remaining = current.filter((c) => !parsed.capabilityNames.includes(c.name));
      store.replaceAgentCapabilities(
        parsed.agentId,
        remaining.map((c) => ({
          name: c.name,
          description: c.description,
          inputSchema: c.inputSchema
        })),
        parsed.actorId
      );
      return { revoked: parsed.capabilityNames.length, agentId: parsed.agentId };
    },
    "trace.emit"(input: unknown): { eventId: string; sequence: number } {
      const parsed = traceEmitInputSchema.parse(input);
      const event = store.recordLocalAgentEvent({
        eventType: "custom",
        name: parsed.name,
        actor: parsed.actor,
        agentId: parsed.agentId,
        requestId: parsed.requestId,
        requestHash: parsed.requestHash,
        scope: parsed.scope,
        target: parsed.target,
        outcome: parsed.outcome,
        reason: parsed.reason,
        outputBytes: parsed.outputBytes,
        exitCode: parsed.exitCode ?? null
      });
      return { eventId: event.id, sequence: event.sequence };
    },
    approve_work_item(input: unknown): { decision: PolicyDecision; workItem: WorkItem; approvals: ApprovalGrant[] } {
      return gateApproval(store, policy, input);
    },
    unblock_work_item(input: unknown): { decision: PolicyDecision; workItem: WorkItem } {
      return gateUnblock(store, policy, input);
    },
    reject_work_item(input: unknown): WorkItem {
      const parsed = rejectInputSchema.parse(input);
      return store.rejectWorkItem(parsed.id, parsed, domainTransition);
    },
    cancel_work_item(input: unknown): WorkItem {
      const parsed = cancelInputSchema.parse(input);
      return store.cancelWorkItem(parsed.id, parsed, domainTransition);
    },
    retry_work_item(input: unknown): WorkItem {
      const parsed = retryInputSchema.parse(input);
      return store.withTransaction(() => {
        const workItem = store.retryWorkItem(parsed.id, { actor: parsed.actor, reason: parsed.reason });
        evaluateContractAdmission({
          title: workItem.title,
          requester: workItem.requester,
          ...(workItem.requesterSubject ? { requesterSubject: workItem.requesterSubject } : {}),
          status: workItem.status === "draft" ? "draft" : "pending_policy",
          intent: workItem.intent,
          target: workItem.target,
          requestedActions: workItem.requestedActions,
          risk: workItem.risk
        });
        const { decision } = evaluateAndRecordPolicy(store, policy, workItem, parsed.actor, "create");
        return applyPolicyStatus(store, workItem, decision);
      });
    },
    clone_work_item(input: unknown): WorkItem {
      const parsed = cloneInputSchema.parse(input);
      return store.withTransaction(() => {
        const workItem = store.cloneWorkItem(parsed.id, parsed);
        evaluateContractAdmission({
          title: workItem.title,
          requester: workItem.requester,
          ...(workItem.requesterSubject ? { requesterSubject: workItem.requesterSubject } : {}),
          status: workItem.status === "draft" ? "draft" : "pending_policy",
          intent: workItem.intent,
          target: workItem.target,
          requestedActions: workItem.requestedActions,
          risk: workItem.risk
        });
        const { decision } = evaluateAndRecordPolicy(store, policy, workItem, parsed.actor, "create");
        return applyPolicyStatus(store, workItem, decision);
      });
    },
    claim_next_approved_work_item(input: unknown): ClaimedWorkItem | undefined {
      return gateWorkerClaim(store, policy, input);
    },
    claim_approved_work_item_by_id(input: unknown): ClaimedWorkItem | undefined {
      return gateWorkerClaimById(store, policy, input);
    },
    submit_work_result(input: unknown): WorkItem {
      return store.submitWorkResult(input);
    }
  };
}

/**
 * JC and DC capability issuance are DIRECT-ADDRESSED lanes: the calling bridge
 * IS the provider, so the executor is authoritatively known at issuance time and
 * no model is consulted.
 *
 * When Nimble routing is enabled, `authoritativeRouteAllows` requires persisted
 * routing evidence for every claim. Those lanes can never obtain model-routed
 * evidence, so without this the gate would reject every capability claim - the
 * claim aborts before policy is even evaluated. Record a deterministic routing
 * decision at the point the provider is known, using source
 * "deterministic_fallback" so the evidence chain distinguishes direct routing
 * from model routing. This adds no bypass: the gate still requires valid,
 * worker-matching evidence, and lanes that must be model-routed are unaffected.
 */
export function recordDirectLaneRoutingDecision(
  store: WorkItemStore,
  input: { workItemId: string; workerId: string; lane: "jc" | "dc"; toolName: string; now?: Date }
): void {
  const existing = store.getLatestAuthoritativeRoutingEvidence(input.workItemId);
  // Idempotent: a retry must not append a second decision, and an existing
  // model-routed decision stays authoritative.
  if (existing && (existing.decision === "route" || existing.decision === "fallback")) {
    return;
  }
  store.recordAuthoritativeRoutingEvidence(
    {
      workItemId: input.workItemId,
      selectedActorId: input.workerId,
      decision: "route",
      source: "deterministic_fallback",
      reasonCode: `direct_lane_${input.lane}_capability_issuance`,
      lane: input.lane,
      routerVersion: "acs.direct-lane.v1",
      promptVersion: "none",
      eligible: [input.workerId],
      excluded: {},
      scores: { [input.workerId]: 100 },
      candidates: [input.workerId],
      constraints: { tool: input.toolName, directAddressed: true },
      normalizedDecision: { lane: input.lane, workerId: input.workerId }
    },
    routingTransition
  );
}

/** When Nimble routing is enabled, a claim must match the persisted executor. */
export function authoritativeRouteAllows(store: WorkItemStore, workItemId: string, workerId: string): boolean {
  if (!isAuthoritativeRoutingEnabled()) return true;
  const evidence = store.getLatestAuthoritativeRoutingEvidence(workItemId);
  if (!evidence || (evidence.decision !== "route" && evidence.decision !== "fallback")) return false;
  return evidence.selectedActorId === workerId;
}

export function approvalRequired(evaluations: PolicyEvaluation[]): PolicyEvaluation[] {
  return evaluations.filter((evaluation) => evaluation.decision.decision === "require_approval");
}

export function policyContextAuditReceipt(context: PolicyContext): Record<string, unknown> {
  return {
    workItemId: context.workItemId,
    actor: context.actor,
    operation: context.operation,
    requester: context.requester,
    risk: context.risk,
    action: {
      kind: context.action.kind
    },
    cwd: context.cwd,
    paths: context.paths,
    commandHash: context.command ? stableHash(context.command) : undefined,
    network: context.network,
    write: context.write,
    destructive: context.destructive
  };
}

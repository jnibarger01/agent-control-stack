import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ControlStackError,
  applyControlPlaneMigrations,
  auditEventHash,
  compareAuditShadowVerdict,
  coreBackendFromEnvironment,
  createCoreVerifier,
  createId,
  createEvent,
  inspectControlPlaneDatabase,
  redactValue,
  stableHash,
  strictCanonicalJsonV1,
  verifyAuditChain,
  type AttributeValue,
  type AuditChainEvent,
  type AuditChainAnchor,
  type AuditChainVerification,
  type AuditEvent,
  type ControlPlaneInspectionOptions,
  type CoreVerification,
  type CoreVerifier
} from "@agent-control-stack/shared";
import {
  advisorAuditView,
  advisorSubjectCompletionBlockReason,
  assertAdvisorConsultationLease,
  copyAdvisorBinding,
  disableAdvisorBinding,
  enableAdvisorBinding,
  insertAdvisorConsultation,
  readAdvisorBinding,
  readAdvisorBindingsForSubject,
  type AdvisorBinding,
  type AdvisorConsultationRecord,
  type AdvisorLeaseAssertion,
  type EnableAdvisorBindingInput,
  type RecordAdvisorConsultationInput
} from "./advisor-consultation.js";
import {
  changeSetReviewBodySchema,
  changeSetReviewHash,
  assertChangeSetEvidenceAudit,
  verifyChangeSetReviews,
  sameReview,
  type ChangeSetReviewInput
} from "./change-set-review.js";
import { readMissionTrace, type MissionTrace, type MissionTraceQuery } from "./mission-trace.js";
import {
  FENCE_HOLDING_ATTEMPT_STATUSES,
  LIVE_ATTEMPT_STATUSES,
  UNPROVEN_EXECUTION_SQL,
  recordExecutionScopeInputSchema,
  recordVerifiedCleanupInputSchema,
  retryInFlightError,
  retryFenceModeFromEnvironment,
  type RetryFenceMode,
  unprovenExecutionError,
  type AttemptCleanupEvidence,
  type AttemptExecutionScope,
  type RecordExecutionScopeInput,
  type RecordVerifiedCleanupInput
} from "./retry-fence.js";
import {
  buildAuthoritativeCompletionReceipts,
  authoritativeReceiptBundleHash
} from "./authoritative-completion-receipt.js";
import { transitionWorkItem } from "./state-machine.js";
import {
  issueAutonomousAuthorityBodySchema,
  autonomousAuthorityCoreSchema,
  autonomousAuthorityHash,
  assertChangeSetWithinGrant,
  grantAuthorizationCoreSchema,
  grantAuthorizationHash,
  type IssueAutonomousAuthorityInput,
  type AutonomousAuthorityGrant,
  type GrantAuthorization,
  type ChangeSetExecutionAuthority
} from "./autonomous-authority.js";
import {
  readAutonomousAuthority,
  readAutonomousAuthorityRevocation,
  readGrantAuthorization,
  assertGrantPolicy
} from "./autonomous-authority-store.js";
import {
  changeSetManifestHash,
  submitChangeSetInputSchema,
  type SubmitChangeSetInput,
  type ChangeSetRecord
} from "./change-set.js";
import { readChangeSet, readChangeSetSubmission, insertChangeSetRevision } from "./change-set-store.js";
import {
  readChangeSetProgress,
  changeSetCompletionCoreSchema,
  changeSetCompletionHash,
  type ChangeSetProgress,
  type ChangeSetCompletion
} from "./change-set-progress.js";
import {
  changeSetApprovalHash,
  changeSetApprovalCoreSchema,
  grantChangeSetApprovalSchema,
  changeSetPolicyHash,
  type ChangeSetApproval,
  type GrantChangeSetApproval
} from "./change-set-approval.js";
import {
  readChangeSetApproval,
  readChangeSetApprovalByRequest,
  readChangeSetApprovalRevocation,
  readVerifiedChangeSetAuthorityEvent
} from "./change-set-approval-store.js";
import {
  changeSetOperationVerification,
  CHANGE_SET_VERIFICATION_POLICY,
  changeSetOperationPermitCoreSchema,
  changeSetOperationPermitHash,
  readChangeSetOperationPermit,
  type ChangeSetOperationPermit,
  type BindChangeSetOperationPermit
} from "./change-set-operation-permit.js";
import {
  assignWorkItemInputSchema,
  workItemAssignmentSchema,
  type AssignWorkItemInput,
  type WorkItemAssignment
} from "./assignment.js";
import {
  OBSERVATION_OUTBOX_MAX_ATTEMPTS,
  OBSERVATION_OUTBOX_MAX_PROJECTION_EVENTS,
  OBSERVATION_OUTBOX_MAX_QUEUE,
  type ObservationCapacity,
  type ObservationCompletion,
  type ObservationOutboxEntry
} from "./observation-outbox.js";
import type { CanonicalTraceEvent, CanonicalTraceEventKind } from "./trace-event.js";
import {
  claimNextObservation as claimNextObservationRow,
  completeObservation as completeObservationRow,
  enqueueObservationAfterAuthority as enqueueObservationRow,
  getObservationCapacity as readObservationCapacity,
  loadCanonicalTrace as loadCanonicalTraceRows,
  retryObservation as retryObservationRow
} from "./observation-store.js";
import {
  cancelRequestSchema,
  createWorkItem,
  listWorkItemsSchema,
  rejectRequestSchema,
  submitWorkResultSchema,
  executionActionHash,
  workItemCreatedEvent,
  workItemSchema,
  workItemStatusEvent,
  type ClaimedWorkItem,
  type Requester,
  type ResultOutcome,
  type SubmitWorkResultInput,
  type WorkItem,
  type WorkItemRisk,
  type WorkItemStatus
} from "./work-item.js";
import {
  enqueueApprovalTraceEvent,
  enqueueResultTraceEvent,
  enqueueWorkItemLifecycleTraceEvent,
  rawTraceProducerConfig,
  validateTraceProducerConfig,
  type ApprovalTraceInput,
  type ResultTraceInput,
  type WorkItemLifecycleTraceInput
} from "./trace-outbox.js";
import {
  DEFAULT_HEARTBEAT_TTL_MS,
  isHeartbeatExpired,
  validateHeartbeatTtl,
  type LivenessReconciliationOptions
} from "./liveness.js";
import {
  admitExecutionPlanInputSchema,
  createExecutionPlanInputSchema,
  executionPlanAdmissionSchema,
  executionPlanApprovalRequestHash,
  executionPlanApprovalSchema,
  executionPlanHash,
  executionPlanRecordSchema,
  executionPlanSubjectInputHash,
  executionAttemptInputHash,
  grantExecutionPlanApprovalInputSchema,
  WORKER_PROTOCOL_VERSION,
  type AdmitExecutionPlanInput,
  type CreateExecutionPlanInput,
  type ExecutionPlanAdmission,
  type ExecutionPlanApproval,
  type ExecutionPlanRecord,
  type GrantExecutionPlanApprovalInput
} from "./execution-plan.js";
import {
  attemptLeaseSchema,
  commandAuthoritySchema,
  createAttemptInputSchema,
  executionAttemptSchema,
  hashAttemptLeaseToken,
  issueLeaseInputSchema,
  renewAttemptLeaseInputSchema,
  recordWorkspaceAllocationInputSchema,
  transitionAttemptInputSchema,
  workspaceAllocationSchema,
  type AttemptLease,
  type CommandAuthority,
  type CreateAttemptInput,
  type ExecutionAttempt,
  type IssueLeaseInput,
  type LeaseApprovalBinding,
  type RecordWorkspaceAllocationInput,
  type RenewAttemptLeaseInput,
  type TransitionAttemptInput,
  type WorkspaceAllocation
} from "./attempt.js";
import {
  actorReliabilitySchema,
  actorRoutingDecisionSchema,
  authoritativeRoutingEvidenceSchema,
  recordActorReliabilityInputSchema,
  recordActorRoutingDecisionInputSchema,
  recordAuthoritativeRoutingEvidenceInputSchema,
  recordRoutingExecutionOutcomeInputSchema,
  recordRouteShadowObservationInputSchema,
  routeShadowObservationSchema,
  routingComparisonSchema,
  routingExecutionOutcomeSchema,
  workItemRoutingSnapshotSchema,
  type ActorReliability,
  type ActorRoutingDecision,
  type AuthoritativeRoutingEvidence,
  type RecordActorReliabilityInput,
  type RecordActorRoutingDecisionInput,
  type RecordAuthoritativeRoutingEvidenceInput,
  type RecordRoutingExecutionOutcomeInput,
  type RecordRouteShadowObservationInput,
  type RouteShadowObservation,
  type RoutingComparison,
  type RoutingExecutionOutcome,
  type WorkItemRoutingSnapshot
} from "./routing.js";
import {
  recordValidationRunInputSchema,
  validationCheckSchema,
  validationRunSchema,
  type RecordValidationRunInput,
  type ValidationRun
} from "./validation.js";
import {
  recoveryRecordSchema,
  recordRecoveryDecisionInputSchema,
  type RecoveryRecord,
  type RecordRecoveryDecisionInput
} from "./recovery.js";
import {
  publicationRecordSchema,
  recordPublicationBlockedInputSchema,
  recordPublicationInputSchema,
  type PublicationBlockedRecord,
  type PublicationRecord,
  type RecordPublicationBlockedInput,
  type RecordPublicationInput
} from "./publication.js";
import {
  claimSchedulerFiringInputSchema,
  schedulerFiringSchema,
  type ClaimSchedulerFiringInput,
  type SchedulerFiring,
  type SchedulerFiringClaim
} from "./scheduler-firing.js";
import {
  attemptPhaseSchema,
  issueReviewerGrantInputSchema,
  recordAttemptPhaseInputSchema,
  recordEvidenceManifestInputSchema,
  recordPlanProposalInputSchema,
  recordReviewFindingInputSchema,
  recordVerificationDecisionInputSchema,
  recordVerificationRequirementInputSchema,
  type AttemptPhase,
  type EvidenceManifestProjection,
  type IssueReviewerGrantInput,
  type PlanProposalProjection,
  type RecordAttemptPhaseInput,
  type RecordEvidenceManifestInput,
  type RecordPlanProposalInput,
  type RecordReviewFindingInput,
  type RecordVerificationDecisionInput,
  type RecordVerificationRequirementInput,
  type ReviewFindingProjection,
  type ReviewerGrantProjection,
  type VerificationDecisionProjection,
  type VerificationRequirementProjection
} from "./governance.js";

interface WorkItemRow {
  id: string;
  title: string;
  requester: Requester;
  requester_subject: string | null;
  status: WorkItemStatus;
  intent: string;
  target_json: string;
  requested_actions_json: string;
  risk: WorkItemRisk;
  result_json: string | null;
  metadata_json: string | null;
  worker_id: string | null;
  started_at: string | null;
  lease_expires_at: string | null;
  lease_token_hash: string | null;
  source_work_item_id: string | null;
  lineage_type: "retry" | "clone" | null;
  retry_reason: string | null;
  retry_sequence: number;
  root_work_item_id: string | null;
  created_at: string;
  updated_at: string;
}

interface LeaseRow {
  lease_id: string;
  work_item_id: string;
  worker_id: string;
  token_hash: string;
  action_hash: string;
  issued_at: string;
  expires_at: string;
  status: "active" | "consumed" | "expired" | "revoked";
  closed_at: string | null;
}

interface ExecutionResultRow {
  result_id: string;
  work_item_id: string;
  lease_id: string;
  worker_id: string;
  idempotency_key: string;
  action_hash: string;
  outcome: ResultOutcome;
  started_at: string;
  finished_at: string;
  exit_code: number | null;
  summary: string;
  stdout: string | null;
  stderr: string | null;
  structured_output_json: string;
  artifacts_json: string;
  error: string | null;
  resource_usage_json: string | null;
  simulation_metadata_json: string;
  payload_hash: string;
  created_at: string;
}

interface AttemptResultRow {
  attempt_id: string;
  work_item_id: string;
  worker_id: string;
  idempotency_key: string;
  payload_hash: string;
}

interface ExecutionPlanRow {
  plan_id: string;
  work_item_id: string;
  plan_number: number;
  schema_version: "acs.execution-plan.v1";
  definition_json: string;
  plan_hash: string;
  subject_input_hash: string;
  created_by_actor_id: string;
  created_at: string;
}

interface ExecutionPlanHeadRow {
  work_item_id: string;
  current_plan_id: string;
  current_plan_hash: string;
  revision: number;
  updated_at: string;
}

interface ExecutionPlanAdmissionRow {
  admission_id: string;
  work_item_id: string;
  plan_id: string;
  plan_hash: string;
  policy_version: string;
  policy_decision_hash: string;
  requires_approval: number;
  admitted_by_actor_id: string;
  admitted_at: string;
}

interface AttemptExecutionScopeRow {
  attempt_id: string;
  work_item_id: string;
  lease_id: string;
  fencing_epoch: number;
  unit_name: string;
  recorded_at: string;
}

interface AttemptCleanupEvidenceRow {
  attempt_id: string;
  work_item_id: string;
  lease_id: string;
  fencing_epoch: number;
  unit_name: string;
  verdict: string;
  evidence_hash: string;
  effects_disposition: "no_external_effects" | "reconciled";
  effects_evidence_hash: string;
  observed_at: string;
  recorded_at: string;
}

function rowToAttemptExecutionScope(row: AttemptExecutionScopeRow): AttemptExecutionScope {
  return {
    attemptId: row.attempt_id,
    workItemId: row.work_item_id,
    leaseId: row.lease_id,
    fencingEpoch: row.fencing_epoch,
    unitName: row.unit_name,
    recordedAt: row.recorded_at
  };
}

function rowToAttemptCleanupEvidence(row: AttemptCleanupEvidenceRow): AttemptCleanupEvidence {
  return {
    attemptId: row.attempt_id,
    workItemId: row.work_item_id,
    leaseId: row.lease_id,
    fencingEpoch: row.fencing_epoch,
    unitName: row.unit_name,
    verdict: "verified",
    evidenceHash: row.evidence_hash,
    effectsDisposition: row.effects_disposition,
    effectsEvidenceHash: row.effects_evidence_hash,
    observedAt: row.observed_at,
    recordedAt: row.recorded_at
  };
}

interface ExecutionAttemptRow {
  attempt_id: string;
  work_item_id: string;
  plan_id: string;
  plan_hash: string;
  attempt_number: number;
  protocol_version: string;
  input_hash: string;
  status: string;
  current_fencing_epoch: number;
  claimed_by_worker_id: string | null;
  started_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RoutingDecisionRow {
  decision_id: string;
  work_item_id: string;
  attempt_id: string | null;
  selected_actor_id: string | null;
  eligible_json: string;
  excluded_json: string;
  scores_json: string;
  idempotency_key: string;
  created_at: string;
}

interface AuthoritativeEvidenceRow extends RoutingDecisionRow {
  mission_id: string | null;
  operation_id: string | null;
  decision: "route" | "fallback" | "reject";
  source: "nimble" | "deterministic_fallback";
  reason_code: string;
  fallback_reason: string | null;
  confidence: number | null;
  model: string | null;
  lane: "jc" | "dc" | null;
  router_version: string;
  prompt_version: string;
  candidate_json: string;
  constraints_json: string;
  normalized_decision_json: string;
  supersedes_decision_id: string | null;
  executor_class: string | null;
  strategy: string | null;
  strategy_source: string | null;
  model_class: string | null;
  parallelism: number | null;
  verification_required: number | null;
  checkpoint_policy: string | null;
  retry_policy: string | null;
  reasons_json: string | null;
  deterministic_evidence_json: string | null;
  enrichment_version: string | null;
}

interface RouteShadowRow {
  observation_id: string;
  decision_id: string;
  work_item_id: string;
  mission_id: string | null;
  source: "jev";
  mode: "shadow";
  status: RouteShadowObservation["status"];
  recommended_executor_id: string | null;
  confidence: number | null;
  model: string | null;
  failure_reason: string | null;
  authoritative_executor_id: string | null;
  authoritative_source: "nimble" | "deterministic_fallback";
  agrees: number | null;
  latency_ms: number | null;
  question_set_version: string | null;
  candidate_json: string;
  probabilities_json: string | null;
  created_at: string;
}

interface RoutingOutcomeRow {
  outcome_id: string;
  decision_id: string;
  executor_id: string;
  model: string | null;
  latency_ms: number;
  success: number;
  timed_out: number;
  verification_result: string | null;
  tests_result: string | null;
  retry_count: number;
  idempotency_key: string;
  created_at: string;
  actual_strategy: string | null;
  tool_calls: number | null;
  model_tokens: number | null;
  cost_micro_usd: number | null;
}

interface ReliabilityRow {
  actor_id: string;
  success_count: number;
  failure_count: number;
  updated_at: string;
}

interface ValidationRunRow {
  run_id: string;
  attempt_id: string;
  work_item_id: string;
  passed: number;
  idempotency_key: string;
  created_at: string;
}

interface ValidationCheckRow {
  check_id: string;
  run_id: string;
  name: string;
  passed: number;
  detail: string;
  stdout: string | null;
  stderr: string | null;
}

interface RecoveryRow {
  record_id: string;
  attempt_id: string;
  work_item_id: string;
  decision: string;
  retry_allowed: number;
  reason: string;
  retry_after_ms: number | null;
  idempotency_key: string;
  created_at: string;
}

interface PublicationRow {
  publication_id: string;
  work_item_id: string;
  attempt_id: string;
  branch: string;
  commit_sha: string;
  pull_request_url: string;
  idempotency_key: string;
  created_at: string;
}

interface AttemptLeaseRow {
  lease_id: string;
  attempt_id: string;
  work_item_id: string;
  admission_id: string;
  approval_id: string | null;
  worker_id: string;
  token_hash: string;
  plan_hash: string;
  input_hash: string;
  fencing_epoch: number;
  protocol_version: string;
  policy_version: string;
  policy_decision_hash: string;
  issued_at: string;
  expires_at: string;
  max_expires_at: string;
  last_renewed_at: string;
  status: string;
  closed_at: string | null;
}

interface AdmissionPermitRow {
  attempt_id: string;
  work_item_id: string;
  lease_id: string;
  worker_id: string;
  fencing_epoch: number;
  action_hash: string;
  plan_hash: string;
  input_hash: string;
  lane: "jc" | "dc";
  execution_class: "execution" | "wait";
  created_at: string;
}

interface WorkspaceAllocationRow {
  allocation_id: string;
  work_item_id: string;
  attempt_id: string;
  lease_id: string;
  worker_id: string;
  fencing_epoch: number;
  host_path: string;
  branch: string;
  base_ref: string;
  status: string;
  cleanup_attempts: number;
  cleanup_requested_at: string | null;
  cleanup_last_error: string | null;
  created_at: string;
  torn_down_at: string | null;
}

interface SchedulerFiringRow {
  firing_id: string;
  schedule_id: string;
  scheduled_firing_time: string;
  idempotency_key: string;
  status: string;
  work_item_id: string | null;
  claimed_at: string;
  completed_at: string | null;
}

interface ExecutionPlanApprovalRow {
  approval_id: string;
  work_item_id: string;
  plan_id: string;
  plan_hash: string;
  action_hash: string;
  request_hash: string;
  approved_by_actor_id: string;
  reason: string;
  status: "granted" | "consumed" | "invalidated" | "expired";
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  invalidated_at: string | null;
  invalidation_reason: string | null;
}

type PersistedResultInput = Omit<SubmitWorkResultInput, "outcome"> & { outcome: ResultOutcome };

const auditProcessId = createId("acs_process");
const auditProcessStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
export type StoredAuditEvent = AuditChainEvent;
export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 500;

export interface ReadEventsOptions {
  limit?: number;
  afterSequence?: number;
  /** Page backwards: only events with a lower sequence (newest first within the page, returned ascending). */
  beforeSequence?: number;
  /** Exact event name, e.g. "policy.decided" (indexed). */
  name?: string;
  workItemId?: string;
  agentId?: string;
}

export const DEFAULT_DASHBOARD_FINISHED_LIMIT = 50;
export const MAX_DASHBOARD_FINISHED_LIMIT = 1_000;

export interface DashboardWorkItemsOptions {
  /** Most recent finished (terminal) items to include. Active items are always all included. */
  finishedLimit?: number;
}

export interface DashboardWorkItems {
  /** Every non-terminal work item, newest first. */
  active: WorkItem[];
  /** The most recently updated terminal work items, newest first, up to `finishedLimit`. */
  finished: WorkItem[];
  finishedTotal: number;
  finishedLimit: number;
  /** Exact counts per status across the whole store. */
  statusCounts: Record<string, number>;
}

export type HealthCheck = { ok: true } | { ok: false; code: string };

export interface StoreHealth {
  ok: boolean;
  checks: {
    read: HealthCheck;
    write: HealthCheck;
    integrity: HealthCheck;
    foreignKeys: HealthCheck;
    migrations: HealthCheck;
    auditChain: HealthCheck;
    liveness: HealthCheck;
  };
}

interface EventRow {
  sequence: number;
  id: string;
  name: string;
  time_unix_nano: string;
  attributes: string;
  body: string;
  previous_hash: string;
  event_hash: string;
}

interface ConnectorRow {
  id: string;
  display_name: string;
  public_key_pem: string;
  allowed_scopes_json: string;
  status: "active" | "revoked";
  created_at: string;
  updated_at: string;
}

export const acpRoles = [
  "IMPLEMENTATION_AGENT",
  "REVIEW_PLANNING_AGENT",
  "RESEARCH_BROAD_SCAN_AGENT",
  "LOCAL_CODING_AGENT",
  "ORCHESTRATION_LAYER",
  "DESKTOP_LOCAL_AGENT_BRIDGE"
] as const;
export const registryStatuses = ["UNKNOWN", "AVAILABLE", "BUSY", "DEGRADED", "OFFLINE", "ERROR"] as const;
export const actorTypes = ["HUMAN", "SYSTEM", "AGENT", "SERVICE"] as const;

/**
 * A worker is bound to the actor whose `externalRef` is `worker:<workerId>`. The binding only counts if a human operator
 * registered it (see `resolveVerifiedWorkerActor`); the prefix alone proves nothing, because any caller with mutation scope
 * can register an actor with any reference.
 */
export const WORKER_ACTOR_REF_PREFIX = "worker:";

export type AcpRole = (typeof acpRoles)[number];
export type RegistryStatus = (typeof registryStatuses)[number];
export type ActorType = (typeof actorTypes)[number];

interface ActorRow {
  id: string;
  actor_type: ActorType;
  display_name: string;
  external_ref: string | null;
  created_at: string;
}

interface AgentRow {
  id: string;
  name: string;
  kind: string;
  acp_role: AcpRole;
  provider: string | null;
  model: string | null;
  endpoint: string | null;
  status: RegistryStatus;
  last_heartbeat_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  created_by_actor_id: string;
  updated_by_actor_id: string;
}

interface CapabilityRow {
  id: string;
  agent_id: string;
  name: string;
  description: string | null;
  input_schema: string | null;
  created_at: string;
  updated_at: string;
  created_by_actor_id: string;
  updated_by_actor_id: string;
}

interface HeartbeatRow {
  id: number;
  agent_id: string;
  status: RegistryStatus;
  current_task: string | null;
  last_error: string | null;
  observed_at: string;
  actor_id: string;
}

interface TunnelSessionRow {
  connector_id: string;
  tunnel_id: string;
  session_id: string;
  status: "active" | "revoked";
  issued_at: string;
  expires_at: string;
  last_heartbeat_at: string | null;
  created_at: string;
  updated_at: string;
}

interface TunnelSessionJoinRow extends TunnelSessionRow {
  public_key_pem: string;
  allowed_scopes_json: string;
  connector_status: "active" | "revoked";
}

export interface PolicyDecisionRecord {
  workItemId: string;
  actionHash: string;
  decision: "allow" | "deny" | "require_approval";
  reason: string;
  matchedRules: string[];
  context: Record<string, unknown>;
  requiredApprover?: "user";
  maxRuntimeMs?: number;
  allowedPaths?: string[];
}

export interface ApprovalRecord {
  workItemId: string;
  actionHash: string;
  approvedBy: string;
  reason?: string;
  createdAt?: string;
  expiresAt?: string;
  expiresInMs?: number;
  requestHash?: string;
}

export interface ApprovalGrant {
  workItemId: string;
  actionHash: string;
  requestHash: string;
  expiresAt: string;
  status: "granted";
  event: StoredAuditEvent;
}

export interface ConnectorRequestRecord {
  workItemId?: string;
  actor: string;
  source: string;
  route: string;
  toolName: string;
  requestId?: string;
  authMethod?: string;
  authSubject?: string;
  authIssuer?: string;
  authConnectorId?: string;
  authTunnelId?: string;
  authSessionId?: string;
  authScopes?: string[];
  /** OAuth client_id verified by the edge. Attribution for operators; never an authority. */
  mcpClientId?: string;
  /** Which edge lane carried the call: Jace Commander (`jc`) or Desktop Commander (`dc`). */
  mcpLane?: string;
  /** Self-declared by the MCP client (`initialize.clientInfo`, User-Agent). Unverified. */
  mcpClientName?: string;
  mcpClientVersion?: string;
  mcpUserAgent?: string;
}

/**
 * Real-execution audit evidence (Phase 12 of the Desktop Commander integration).
 * Event names are namespaced so this cannot be used as a generic audit-append
 * primitive - only `execution.*` and `desktop_commander.*` are accepted, and the
 * body/attributes still pass through `createEvent`'s redaction.
 */
export interface ExecutionAuditEventRecord {
  name: string;
  workItemId: string;
  attemptId?: string;
  leaseId?: string;
  workerId?: string;
  fencingEpoch?: number;
  body?: Record<string, unknown>;
  attributes?: Record<string, AttributeValue>;
}

const executionAuditEventNames = new Set([
  "execution.authorization_requested",
  "execution.authorization_granted",
  "execution.authorization_denied",
  "execution.started",
  "execution.result_persisted",
  "execution.completed",
  "desktop_commander.capability_issued",
  "desktop_commander.capability_denied",
  "desktop_commander.scheduler_admitted",
  "desktop_commander.tool_called",
  "desktop_commander.tool_succeeded",
  "desktop_commander.tool_failed",
  "jace_commander.capability_issued",
  "jace_commander.capability_denied"
]);

export const localAgentEventTypes = [
  "authorization",
  "dispatch.started",
  "completed",
  "failed",
  "cancelled",
  "rejected",
  "custom"
] as const;
export type LocalAgentEventType = (typeof localAgentEventTypes)[number];

export interface LocalAgentEventRecord {
  eventType: LocalAgentEventType;
  actor: string;
  agentId: string;
  name?: string;
  requestId?: string;
  requestHash?: string;
  scope?: string;
  target?: string;
  outcome?: string;
  reason?: string;
  outputBytes?: number;
  exitCode?: number | null;
}

export const acpTimelineEventTypes = [
  "initialized",
  "message",
  "plan",
  "tool_call_proposed",
  "diff",
  "error",
  "stop",
  "client_method_rejected",
  "disconnected"
] as const;

export type AcpTimelineEventType = (typeof acpTimelineEventTypes)[number];

export interface AgentTimelineEventRecord {
  agentId: string;
  actorId: string;
  eventType: AcpTimelineEventType;
  method?: string;
  messageId?: string;
  sessionId?: string;
  workItemId?: string;
  body?: Record<string, unknown>;
}

export interface ConnectorRegistration {
  id: string;
  displayName?: string;
  publicKeyPem: string;
  allowedScopes: string[];
  actorId: string;
  now?: Date;
}

export interface ConnectorKeyRotation {
  id: string;
  publicKeyPem: string;
  reason: string;
  actorId: string;
  now?: Date;
}

export interface RegisteredConnector {
  id: string;
  displayName: string;
  publicKeyPem: string;
  allowedScopes: string[];
  status: "active" | "revoked";
  createdAt: string;
  updatedAt: string;
}

export interface ActorRegistration {
  id: string;
  actorType: ActorType;
  displayName: string;
  externalRef?: string;
  registeredByActorId?: string;
  now?: Date;
}

export interface RegistryActor extends Omit<ActorRegistration, "now" | "registeredByActorId"> {
  createdAt: string;
}

export interface RegistryAgentInput {
  id: string;
  name: string;
  kind: string;
  acpRole: AcpRole;
  provider?: string;
  model?: string;
  endpoint?: string;
  status?: RegistryStatus;
  lastError?: string;
  actorId: string;
  now?: Date;
}

export interface RegistryAgentUpdate {
  name?: string;
  kind?: string;
  acpRole?: AcpRole;
  provider?: string | null;
  model?: string | null;
  endpoint?: string | null;
  status?: RegistryStatus;
  lastError?: string | null;
  actorId: string;
  now?: Date;
}

export interface RegistryCapabilityInput {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface RegistryCapability {
  id: string;
  agentId: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  createdByActorId: string;
  updatedByActorId: string;
}

export interface RegistryHeartbeatInput {
  status: RegistryStatus;
  currentTask?: string;
  lastError?: string;
  /**
   * When this heartbeat carries no error, also drop the stored last error, but only one this same actor recorded
   * (its latest error-bearing heartbeat, and the stored error is still that text) or the liveness-expiry marker
   * reconciliation writes. Off by default: a plain heartbeat keeps the last error as
   * history, and an operational error another actor reported is never erased by a probe that merely shows the binary
   * launches. Local discovery sets it after a successful probe so a recovered agent stops showing its own earlier error.
   */
  clearLastError?: boolean;
  actorId: string;
  now?: Date;
}

export interface RegistryHeartbeat {
  id: number;
  agentId: string;
  status: RegistryStatus;
  currentTask?: string;
  lastError?: string;
  observedAt: string;
  actorId: string;
}

export interface RegistryAgent {
  id: string;
  name: string;
  kind: string;
  acpRole: AcpRole;
  provider?: string;
  model?: string;
  endpoint?: string;
  status: RegistryStatus;
  lastHeartbeatAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  createdByActorId: string;
  updatedByActorId: string;
}

export interface RegistryAgentDetail extends RegistryAgent {
  capabilities: RegistryCapability[];
  latestHeartbeat?: RegistryHeartbeat;
}

export interface TunnelSessionRegistration {
  connectorId: string;
  tunnelId: string;
  sessionId: string;
  issuedAt?: string;
  expiresAt: string;
  actorId: string;
  now?: Date;
}

export interface TunnelSessionRef {
  connectorId: string;
  tunnelId: string;
  sessionId: string;
  actorId?: string;
  now?: Date;
}

export interface RegisteredTunnelSession {
  connectorId: string;
  tunnelId: string;
  sessionId: string;
  status: "active" | "revoked";
  issuedAt: string;
  expiresAt: string;
  lastHeartbeatAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TunnelSessionAuthorizationRecord extends RegisteredTunnelSession {
  publicKeyPem: string;
  scopes: string[];
  connectorStatus: "active" | "revoked";
}

export interface ConsumeApprovalOptions {
  now?: Date;
  requestHash?: string;
}

export interface ClaimOptions {
  leaseMs?: number;
  adminApprovalActorId?: string;
  allowDirectStartForTests?: true;
  allowLegacyClaimForTests?: true;
  executionModeFence?: { mode: "admin"; approvedByActorId: string };
  attemptAuthority?: {
    planHash: string;
    admissionId: string;
    approvalId?: string;
    /** Every additional required-plan-action approval beyond `approvalId`. */
    additionalApprovals?: LeaseApprovalBinding[];
    policyVersion: string;
    policyDecisionHash: string;
  };
}

export interface StoredExecutionResult {
  resultId: string;
  workItemId: string;
  leaseId: string;
  workerId: string;
  idempotencyKey: string;
  actionHash: string;
  outcome: ResultOutcome;
  startedAt: string;
  finishedAt: string;
  exitCode?: number | null;
  summary: string;
  stdout?: string;
  stderr?: string;
  structuredOutput: Record<string, unknown>;
  artifacts: Array<Record<string, unknown>>;
  error?: string;
  resourceUsage?: Record<string, unknown>;
  simulationMetadata: Record<string, unknown>;
  payloadHash: string;
  createdAt: string;
}

export interface PrivilegedTransitionOptions {
  via: "policy_gate" | "domain_service";
  /**
   * Identity of the worker/actor asserted to be causing this transition, when known.
   * Cross-checked against the work item's current lease owner (when one exists) so a
   * caller cannot assert authority on behalf of a worker that does not hold the lease.
   */
  actorId?: string;
  /** Lease bearer proof required for non-terminal transitions away from running. */
  leaseToken?: string;
  /**
   * Server-derived verifier engine identity for review findings. The gateway sets it from the authenticated
   * reviewer credential; it is never read from a request body. Recorded on review_findings.verifier_engine_id.
   */
  verifierEngineId?: string;
}

/**
 * Admin execution mode is sticky: once explicitly enabled it stays enabled
 * until an operator explicitly disables it. There is deliberately no implicit
 * default expiry, because a silent revert to strict reintroduces human approval
 * on the next call without anyone asking for it.
 *
 * The safeguards live at ENTRY instead: enabling requires dedicated
 * authorization, an explicit operator action, a reason, an audit event, and
 * visible execution-mode state. A caller that genuinely wants a bounded
 * elevation may still request one by passing adminModeTtlMs explicitly, which
 * remains bounded by MIN/MAX_ADMIN_MODE_TTL_MS.
 */
export const MIN_ADMIN_MODE_TTL_MS = 60 * 1000;
export const MAX_ADMIN_MODE_TTL_MS = 24 * 60 * 60 * 1000;

/** Sentinel meaning "no expiry": admin mode persists until explicitly disabled. */
export const ADMIN_MODE_NO_EXPIRY = 0;

/**
 * The former one-hour default. Still applied to admin rows that predate the
 * sticky_admin marker, so upgrading never widens a previously bounded elevation.
 */
export const LEGACY_ADMIN_MODE_TTL_MS = 60 * 60 * 1000;

function validateAdminModeTtl(value: number): number {
  if (value === ADMIN_MODE_NO_EXPIRY) {
    return value;
  }
  if (!Number.isInteger(value) || value < MIN_ADMIN_MODE_TTL_MS || value > MAX_ADMIN_MODE_TTL_MS) {
    throw new ControlStackError(
      "admin_mode_ttl_invalid",
      `admin mode TTL must be ${ADMIN_MODE_NO_EXPIRY} (no expiry) or an integer between ${MIN_ADMIN_MODE_TTL_MS} and ${MAX_ADMIN_MODE_TTL_MS} ms`
    );
  }
  return value;
}

export interface SqliteWorkItemStoreOptions {
  /**
   * Retry fence mode. Defaults to ACS_RETRY_FENCE: unset or "off" records execution scopes and cleanup evidence but
   * refuses nothing (the behaviour of releases before the fence); "enforce" refuses replacement attempts and retries
   * while an attempt is unproven, and a second in-flight retry of the same source. Any other value is refused.
   */
  retryFence?: RetryFenceMode;
  /**
   * Shadow audit verifier. Defaults to the Rust core when ACS_CORE_BACKEND=rust, otherwise none. The TypeScript
   * verdict stays authoritative; a shadow disagreement fails the audit health check closed.
   */
  auditShadowVerifier?: CoreVerifier | null;
  /**
   * Resolves a reviewer credential id (the `<id>` in `acs-credential:<id>`) to a configured credential. Review
   * findings may only record a verifier engine that resolves; without a resolver no engine can be recorded.
   */
  reviewerCredentialExists?: (credentialId: string) => boolean;
  leaseMs?: number;
  heartbeatTtlMs?: number;
  /**
   * Optional bounded lifetime for admin execution mode, in milliseconds.
   * Past that the effective mode reads as strict until an operator re-enables it.
   * Omit it (the default) for sticky admin mode that persists until an operator
   * explicitly disables it; pass ADMIN_MODE_NO_EXPIRY for the same behavior
   * explicitly. Bounds still apply to any bounded value.
   */
  adminModeTtlMs?: number;
  onEvent?: (event: StoredAuditEvent) => void;
  traceInstance?: string;
  releaseSha?: string;
  /**
   * When the trace producer identity (traceInstance / ACS_TRACE_INSTANCE,
   * releaseSha / ACS_RELEASE_SHA) is validated.
   * - "lazy" (default): the store always opens; the identity is checked only when an
   *   approval trace is produced, and a bad value is a counted, reported trace
   *   failure. The approval still commits (ADR 0021). CLI, worker, scheduler and
   *   evidence readers keep working with a bad trace env.
   * - "eager": the constructor throws trace_config_invalid before opening the
   *   database. The gateway opts in so a bad deployment refuses to boot.
   */
  traceConfigValidation?: "lazy" | "eager";
  /**
   * Called inside the approval transaction, after the trace savepoint rolled back, when
   * an approval trace event could not be enqueued. Trace is
   * observational (ADR 0021), so the approval still commits. Must not throw; a throw is
   * swallowed. Defaults to a one-line JSON warning on stderr.
   */
  onTraceFailure?: (failure: TraceEnqueueFailure) => void;
  /** Enables post-authority Jev observation scheduling. Disabled by default. */
  observationEnabled?: boolean;
  observationQuestionSetVersion?: string;
  observationClassifierVersion?: string;
  observationMaxQueued?: number;
  observationMaxAttempts?: number;
}

export interface TraceEnqueueFailure {
  kind: CanonicalTraceEventKind;
  workItemId: string;
  code: string;
  message: string;
}

export interface WorkItemStore {
  requireActiveChangeSetExecutionAuthority(
    reference: { approvalId?: string; authorizationId?: string },
    manifestHash: string,
    executingActorId?: string,
    now?: Date
  ): ChangeSetExecutionAuthority;
  issueAutonomousAuthority(
    input: IssueAutonomousAuthorityInput,
    options: PrivilegedTransitionOptions
  ): AutonomousAuthorityGrant;
  getAutonomousAuthority(grantId: string): AutonomousAuthorityGrant | undefined;
  requireActiveAutonomousAuthority(
    grantId: string,
    missionId: string,
    executingActorId: string,
    now?: Date
  ): AutonomousAuthorityGrant;
  revokeAutonomousAuthority(
    grantId: string,
    actorId: string,
    reason: string,
    options: PrivilegedTransitionOptions
  ): void;
  authorizeChangeSetWithGrant(
    input: {
      grantId: string;
      missionId: string;
      expectedManifestHash: string;
      executingActorId: string;
      policyHash: string;
      policyAuditEventId: string;
    },
    options: PrivilegedTransitionOptions
  ): GrantAuthorization;
  getGrantAuthorization(authorizationId: string): GrantAuthorization | undefined;
  getGrantAuthorizationForGrant(grantId: string, manifestHash: string): GrantAuthorization | undefined;
  requireActiveGrantAuthorization(
    authorizationId: string,
    manifestHash: string,
    executingActorId: string,
    now?: Date
  ): GrantAuthorization;
  withTransaction<T>(operation: () => T): T;
  create(input: unknown): WorkItem;
  submitChangeSet(input: SubmitChangeSetInput): ChangeSetRecord;
  getChangeSet(missionId: string, revision?: number): ChangeSetRecord | undefined;
  getChangeSetProgress(missionId: string, expectedManifestHash?: string): ChangeSetProgress;
  completeChangeSetMission(
    input: {
      missionId: string;
      expectedManifestHash: string;
      executingActorId: string;
      approvalId?: string;
      authorizationId?: string;
    },
    options: PrivilegedTransitionOptions
  ): ChangeSetCompletion;
  grantChangeSetApproval(input: GrantChangeSetApproval, options: PrivilegedTransitionOptions): ChangeSetApproval;
  getChangeSetApproval(approvalId: string): ChangeSetApproval | undefined;
  getChangeSetApprovalByRequest(missionId: string, requestId: string): ChangeSetApproval | undefined;
  requireActiveChangeSetApproval(
    approvalId: string,
    manifestHash: string,
    executingActorId: string,
    now?: Date
  ): ChangeSetApproval;
  bindChangeSetOperationPermit(
    input: BindChangeSetOperationPermit,
    options: PrivilegedTransitionOptions
  ): ChangeSetOperationPermit;
  getChangeSetOperationPermit(permitId: string): ChangeSetOperationPermit | undefined;
  getChangeSetOperationPermitForOperation(
    missionId: string,
    manifestHash: string,
    operationId: string
  ): ChangeSetOperationPermit | undefined;
  requireActiveChangeSetOperationPermit(
    workItemId: string,
    workerId?: string,
    now?: Date
  ): ChangeSetOperationPermit | undefined;
  revokeChangeSetApproval(
    approvalId: string,
    actorId: string,
    reason: string,
    options: PrivilegedTransitionOptions
  ): void;
  assignWorkItem(input: AssignWorkItemInput, options: PrivilegedTransitionOptions): WorkItemAssignment;
  getWorkItemAssignment(workItemId: string): WorkItemAssignment | undefined;
  findNextApprovedWorkItemForWorker(workerId: string, adminApprovalActorId?: string): WorkItem | undefined;
  isWorkItemEligibleForWorker(
    workItem: WorkItem,
    workerId: string,
    adminApprovalActorId?: string,
    rejectJaceCommanderContract?: boolean
  ): boolean;
  get(id: string): WorkItem | undefined;
  list(input?: unknown): WorkItem[];
  listDashboardWorkItems(options?: DashboardWorkItemsOptions): DashboardWorkItems;
  createExecutionPlan(input: CreateExecutionPlanInput): ExecutionPlanRecord;
  getExecutionPlan(planId: string): ExecutionPlanRecord | undefined;
  getCurrentExecutionPlan(workItemId: string): ExecutionPlanRecord | undefined;
  listExecutionPlans(workItemId: string): ExecutionPlanRecord[];
  admitExecutionPlan(input: AdmitExecutionPlanInput, options: PrivilegedTransitionOptions): ExecutionPlanAdmission;
  getExecutionPlanAdmission(admissionId: string): ExecutionPlanAdmission | undefined;
  grantExecutionPlanApproval(
    input: GrantExecutionPlanApprovalInput,
    options: PrivilegedTransitionOptions
  ): ExecutionPlanApproval;
  getExecutionPlanApproval(workItemId: string, planHash: string, actionHash: string): ExecutionPlanApproval | undefined;
  /** Read one execution-plan approval by its identifier (no state checks). */
  getExecutionPlanApprovalById(approvalId: string): ExecutionPlanApproval | undefined;
  hasExecutionPlanApproval(workItemId: string, planHash: string, actionHash: string): boolean;
  createAttempt(input: CreateAttemptInput, options: PrivilegedTransitionOptions): ExecutionAttempt;
  getAttempt(attemptId: string): ExecutionAttempt | undefined;
  leaseAttempt(input: IssueLeaseInput, options: PrivilegedTransitionOptions): AttemptLease;
  renewAttemptLease(input: RenewAttemptLeaseInput): AttemptLease;
  transitionAttempt(input: TransitionAttemptInput, options: PrivilegedTransitionOptions): ExecutionAttempt;
  recordActorRoutingDecision(
    input: RecordActorRoutingDecisionInput,
    options: PrivilegedTransitionOptions
  ): ActorRoutingDecision;
  getActorRoutingDecision(decisionId: string): ActorRoutingDecision | undefined;
  getActorRoutingDecisionForWorkItem(workItemId: string): ActorRoutingDecision | undefined;
  getWorkItemRoutingSnapshot(workItemId: string): WorkItemRoutingSnapshot | undefined;
  recordAuthoritativeRoutingEvidence(
    input: RecordAuthoritativeRoutingEvidenceInput,
    options: PrivilegedTransitionOptions
  ): AuthoritativeRoutingEvidence;
  listAuthoritativeRoutingEvidence(workItemId: string): AuthoritativeRoutingEvidence[];
  getLatestAuthoritativeRoutingEvidence(workItemId: string): AuthoritativeRoutingEvidence | undefined;
  recordRoutingExecutionOutcome(
    input: RecordRoutingExecutionOutcomeInput,
    options: PrivilegedTransitionOptions
  ): RoutingExecutionOutcome;
  listRoutingExecutionOutcomes(decisionId: string): RoutingExecutionOutcome[];
  recordRouteShadowObservation(
    input: RecordRouteShadowObservationInput,
    options: PrivilegedTransitionOptions
  ): RouteShadowObservation;
  listRouteShadowObservations(decisionId: string): RouteShadowObservation[];
  listRoutingComparisons(options?: { since?: string; limit?: number }): RoutingComparison[];
  recordActorReliability(input: RecordActorReliabilityInput, options: PrivilegedTransitionOptions): ActorReliability;
  getActorReliability(actorId: string): ActorReliability | undefined;
  recordValidationRun(input: RecordValidationRunInput, options: PrivilegedTransitionOptions): ValidationRun;
  getValidationRun(runId: string): ValidationRun | undefined;
  getValidationRunForAttempt(attemptId: string): ValidationRun | undefined;
  recordRecoveryDecision(input: RecordRecoveryDecisionInput, options: PrivilegedTransitionOptions): RecoveryRecord;
  /** Binds the execution unit observed for an attempt to its current lease and fencing epoch. */
  recordExecutionScope(input: RecordExecutionScopeInput, options: PrivilegedTransitionOptions): AttemptExecutionScope;
  /** Records verified cleanup of that unit. Releases the retry fence for the attempt. Idempotent. */
  recordVerifiedCleanup(
    input: RecordVerifiedCleanupInput,
    options: PrivilegedTransitionOptions
  ): AttemptCleanupEvidence;
  /** The attempt that currently holds the retry fence for a work item, if any. Read-only. */
  unprovenExecutionAttemptId(workItemId: string): string | undefined;
  getRecoveryDecisionForAttempt(attemptId: string): RecoveryRecord | undefined;
  recordPublication(input: RecordPublicationInput, options: PrivilegedTransitionOptions): PublicationRecord;
  recordPublicationBlocked(
    input: RecordPublicationBlockedInput,
    options: PrivilegedTransitionOptions
  ): PublicationBlockedRecord;
  getPublicationByIdempotency(idempotencyKey: string): PublicationRecord | undefined;
  listPublications(workItemId?: string): PublicationRecord[];

  // --- ADR 0015 governance projections (append-only; canonical audit-backed) ---
  recordPlanProposal(input: RecordPlanProposalInput, options: PrivilegedTransitionOptions): PlanProposalProjection;
  enableAdvisorBinding(input: EnableAdvisorBindingInput, options: PrivilegedTransitionOptions): AdvisorBinding;
  disableAdvisorBinding(missionId: string, subjectId: string, options: PrivilegedTransitionOptions): AdvisorBinding;
  getAdvisorBinding(missionId: string, subjectId: string): AdvisorBinding | undefined;
  listAdvisorBindings(subjectId: string): AdvisorBinding[];
  assertAdvisorConsultationLease(input: AdvisorLeaseAssertion): void;
  recordAdvisorConsultation(
    input: RecordAdvisorConsultationInput,
    options: PrivilegedTransitionOptions
  ): AdvisorConsultationRecord;
  markPlanProposalAdmitted(proposalHash: string, options: PrivilegedTransitionOptions): PlanProposalProjection;
  getPlanProposal(proposalHash: string): PlanProposalProjection | undefined;
  recordEvidenceManifest(
    input: RecordEvidenceManifestInput,
    options: PrivilegedTransitionOptions
  ): EvidenceManifestProjection;
  getEvidenceManifest(manifestHash: string): EvidenceManifestProjection | undefined;
  getEvidenceManifestForAttempt(attemptId: string): EvidenceManifestProjection | undefined;
  recordReviewFinding(input: RecordReviewFindingInput, options: PrivilegedTransitionOptions): ReviewFindingProjection;
  listReviewFindings(attemptId: string): ReviewFindingProjection[];
  issueReviewerGrant(input: IssueReviewerGrantInput, options: PrivilegedTransitionOptions): ReviewerGrantProjection;
  getReviewerGrant(grantHash: string): ReviewerGrantProjection | undefined;
  consumeReviewerGrant(grantHash: string, options: PrivilegedTransitionOptions): ReviewerGrantProjection;
  recordAttemptPhase(input: RecordAttemptPhaseInput, options: PrivilegedTransitionOptions): AttemptPhase;
  getAttemptPhase(attemptId: string): AttemptPhase | undefined;
  recordVerificationRequirement(
    input: RecordVerificationRequirementInput,
    options: PrivilegedTransitionOptions
  ): VerificationRequirementProjection;
  getVerificationRequirement(attemptId: string): VerificationRequirementProjection | undefined;
  reviewChangeSetOperation(
    workItemId: string,
    input: ChangeSetReviewInput,
    options: PrivilegedTransitionOptions
  ): ReviewFindingProjection;
  recordVerificationDecision(
    input: RecordVerificationDecisionInput,
    options: PrivilegedTransitionOptions
  ): VerificationDecisionProjection;
  getVerificationDecision(attemptId: string): VerificationDecisionProjection | undefined;
  /**
   * The fail-closed verification gate used by result acceptance. `satisfied` is
   * true when the attempt has no verification requirement, OR it has one and ACS
   * has recorded an `attempt_accepted` verification decision.
   */
  isVerificationSatisfiedForAttempt(attemptId: string): { satisfied: boolean; reason: string };
  /** Most recent lease for the attempt, active or not - startup reconciliation needs the real status, not an assumption. */
  getActiveLeaseForAttempt(attemptId: string): AttemptLease | undefined;
  recordWorkspaceAllocation(
    input: RecordWorkspaceAllocationInput,
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation;
  getWorkspaceAllocation(allocationId: string): WorkspaceAllocation | undefined;
  getActiveWorkspaceAllocationForWorkItem(workItemId: string): WorkspaceAllocation | undefined;
  getActiveWorkspaceAllocationForAttempt(attemptId: string): WorkspaceAllocation | undefined;
  getWorkspaceAllocationByHostPath(hostPath: string): WorkspaceAllocation | undefined;
  closeWorkspaceAllocation(allocationId: string, options: PrivilegedTransitionOptions): WorkspaceAllocation;
  claimSchedulerFiring(input: ClaimSchedulerFiringInput, options: PrivilegedTransitionOptions): SchedulerFiringClaim;
  recordSchedulerFiringWorkItem(
    firingId: string,
    workItemId: string,
    options: PrivilegedTransitionOptions
  ): SchedulerFiring;
  completeSchedulerFiring(firingId: string, workItemId: string, options: PrivilegedTransitionOptions): SchedulerFiring;
  requestWorkspaceCleanup(
    input: { allocationId: string; leaseId: string; workerId: string; fencingEpoch: number },
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation;
  getWorkspaceCleanupAuthority(input: {
    workItemId: string;
    attemptId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch: number;
    workspaceAllocationId: string;
  }): boolean;
  recordWorkspaceCleanupFailure(
    allocationId: string,
    error: string,
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation;
  getCommandAuthority(input: {
    workItemId: string;
    attemptId: string;
    leaseId: string;
    workerId: string;
    fencingToken: number;
    workspaceAllocationId: string;
  }): CommandAuthority | undefined;
  getMissionTrace(missionId: string, query?: MissionTraceQuery): MissionTrace;
  readEvents(options?: ReadEventsOptions): StoredAuditEvent[];
  /** Cheap readiness view: no full integrity scan or full audit-chain replay. */
  readinessHealth(): StoreHealth;
  /** Deep health view: recomputes database integrity, foreign keys, migrations, and the full audit chain. */
  health(): StoreHealth;
  verifyAuditChain(): AuditChainVerification;
  /** Revalidates a cached audit verdict when another database connection may have changed the chain. */
  assertAuditChainIntegrity(): void;
  transition(id: string, status: WorkItemStatus, options?: PrivilegedTransitionOptions): WorkItem;
  approveWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem;
  blockWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem;
  unblockWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem;
  cancelWorkItem(id: string, input?: unknown, options?: PrivilegedTransitionOptions): WorkItem;
  rejectWorkItem(id: string, input?: unknown, options?: PrivilegedTransitionOptions): WorkItem;
  registerConnector(input: ConnectorRegistration): RegisteredConnector;
  rotateConnectorKey(input: ConnectorKeyRotation): RegisteredConnector;
  listConnectors(): RegisteredConnector[];
  getConnector(id: string): RegisteredConnector | undefined;
  listTunnelSessions(connectorId?: string): RegisteredTunnelSession[];
  registerActor(input: ActorRegistration): RegistryActor;
  listActors(): RegistryActor[];
  resolveActorId(candidates: string[]): string | undefined;
  createRegistryAgent(input: RegistryAgentInput): RegistryAgentDetail;
  updateRegistryAgent(id: string, input: RegistryAgentUpdate): RegistryAgentDetail;
  listRegistryAgents(): RegistryAgentDetail[];
  getRegistryAgent(id: string): RegistryAgentDetail | undefined;
  replaceAgentCapabilities(
    agentId: string,
    capabilities: RegistryCapabilityInput[],
    actorId: string
  ): RegistryCapability[];
  listAgentCapabilities(agentId: string): RegistryCapability[];
  recordAgentHeartbeat(
    agentId: string,
    input: RegistryHeartbeatInput
  ): { agent: RegistryAgentDetail; heartbeat: RegistryHeartbeat };
  reconcileStaleAgents(options?: LivenessReconciliationOptions): RegistryAgentDetail[];
  registerTunnelSession(input: TunnelSessionRegistration): RegisteredTunnelSession;
  heartbeatTunnelSession(input: TunnelSessionRef): RegisteredTunnelSession;
  revokeTunnelSession(input: TunnelSessionRef): RegisteredTunnelSession;
  reconcileStaleTunnelSessions(options?: LivenessReconciliationOptions): RegisteredTunnelSession[];
  getTunnelSession(input: TunnelSessionRef): TunnelSessionAuthorizationRecord | undefined;
  recordConnectorRequest(input: ConnectorRequestRecord): StoredAuditEvent;
  recordLocalAgentEvent(input: LocalAgentEventRecord): StoredAuditEvent;
  recordAgentTimelineEvent(input: AgentTimelineEventRecord): StoredAuditEvent;
  recordExecutionEvent(input: ExecutionAuditEventRecord): StoredAuditEvent;
  recordPolicyDecision(input: PolicyDecisionRecord): StoredAuditEvent;
  recordApproval(input: ApprovalRecord): ApprovalGrant;
  hasApproval(workItemId: string, actionHash: string): boolean;
  /** The current base approval record for an action hash (no state or expiry checks). */
  getApprovalGrant(
    workItemId: string,
    actionHash: string
  ): { approvedBy: string; status: string; expiresAt: string } | undefined;
  consumeApproval(workItemId: string, actionHash: string, options?: Date | ConsumeApprovalOptions): StoredAuditEvent;
  startWorkItem(id: string, workerId?: string, options?: ClaimOptions): ClaimedWorkItem;
  claimNextApprovedWorkItem(workerId: string, options?: ClaimOptions): ClaimedWorkItem | undefined;
  claimApprovedWorkItemById(
    id: string,
    expectedActionHash: string,
    workerId: string,
    options?: ClaimOptions
  ): ClaimedWorkItem | undefined;
  failExpiredLeases(now?: Date): WorkItem[];
  /**
   * Fence active attempt leases that hold execution capacity without a durable
   * admission reservation. These leases cannot be capacity-accounted, so they are
   * failed closed deterministically and recorded with durable audit evidence rather
   * than blocking new admission until they expire on their own.
   */
  fenceLeasesWithoutAdmissionReservation(
    input: {
      workerIds: readonly string[];
      reservedAttemptIds: ReadonlySet<string>;
      now?: Date;
    },
    /** Bound the wait for the write lock for latency-sensitive callers such as probes. */
    options?: { busyTimeoutMs?: number }
  ): WorkItem[];
  /** Count attempt leases that are still active and not yet past expires_at. */
  countActiveAttemptLeases(now?: Date, workerIds?: readonly string[]): number;
  /** Persist an admission permit binding for recovery after gateway restart. */
  bindAdmissionPermit(input: {
    attemptId: string;
    workItemId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch: number;
    actionHash: string;
    planHash: string;
    inputHash: string;
    lane: "jc" | "dc";
    executionClass: "execution" | "wait";
  }): void;
  /** Remove a released admission permit binding. */
  releaseAdmissionPermit(attemptId: string): boolean;
  /** Get a persisted admission permit binding by attempt ID. */
  getAdmissionPermit(attemptId: string):
    | {
        attemptId: string;
        workItemId: string;
        leaseId: string;
        workerId: string;
        fencingEpoch: number;
        actionHash: string;
        planHash: string;
        inputHash: string;
        lane: "jc" | "dc";
        executionClass: "execution" | "wait";
        createdAt: string;
      }
    | undefined;
  /** List all persisted admission permit bindings. */
  listAdmissionPermits(): Array<{
    attemptId: string;
    workItemId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch: number;
    actionHash: string;
    planHash: string;
    inputHash: string;
    lane: "jc" | "dc";
    executionClass: "execution" | "wait";
    createdAt: string;
  }>;
  recordSystemEvent(input: {
    name: string;
    body?: Record<string, unknown>;
    attributes?: Record<string, string | number | boolean>;
  }): StoredAuditEvent;
  recordSystemEventOnceForWorkItem(input: {
    name: string;
    workItemId: string;
    body?: Record<string, unknown>;
    attributes?: Record<string, string | number | boolean>;
  }): StoredAuditEvent;
  /**
   * Appends a system event unless one with the same name already carries the same value for `uniqueAttribute`. The
   * check and the append share one IMMEDIATE transaction, so concurrent writers cannot both claim the same key.
   */
  recordSystemEventOnce(input: {
    name: string;
    uniqueAttribute: string;
    body?: Record<string, unknown>;
    attributes: Record<string, string | number | boolean>;
  }): { event: StoredAuditEvent; recorded: boolean };
  /** Read the single canonical execution-mode row. null mode means missing or corrupt. */
  getExecutionMode(): {
    mode: "strict" | "admin" | null;
    raw: string | null;
    updatedAt: string | null;
    updatedBy: string | null;
    reason: string | null;
    /** When admin mode lapses back to strict; null unless admin mode is currently in effect. */
    expiresAt: string | null;
    /** True when the stored row says admin but its TTL has lapsed, so the effective mode is strict. */
    expired: boolean;
  };
  /** Persist the canonical execution mode and append an audit event. */
  setExecutionMode(input: { mode: "strict" | "admin"; updatedBy: string; reason: string }): {
    mode: "strict" | "admin";
    updatedAt: string;
    updatedBy: string;
    reason: string;
  };
  /** True when a granted approval row was recorded by the given approver. */
  hasGrantedApprovalBy(workItemId: string, approvedBy: string): boolean;
  hasGrantedExecutionPlanApprovalBy(workItemId: string, approvedByActorId: string): boolean;
  submitWorkResult(input: unknown): WorkItem;
  recordDerivedWorkResult(input: unknown): WorkItem;
  claimNextObservation(now?: Date): ObservationOutboxEntry | undefined;
  loadCanonicalTrace(workItemId: string, traceId: string, maxEvents?: number): CanonicalTraceEvent[];
  completeObservation(observationId: string, completion: ObservationCompletion, now?: Date): void;
  retryObservation(observationId: string, error: string, now?: Date): "pending" | "failed";
  getObservationCapacity(): ObservationCapacity;
  getExecutionResult(resultId: string): StoredExecutionResult | undefined;
  getExecutionResultForIdempotency(idempotencyKey: string): StoredExecutionResult | undefined;
  retryWorkItem(id: string, input: RetryWorkItemInput): WorkItem;
  cloneWorkItem(id: string, input: CloneWorkItemInput): WorkItem;
}

export interface RetryWorkItemInput {
  reason: string;
  actor: string;
}

export interface CloneWorkItemInput {
  actor: string;
  title?: string;
  intent?: string;
  target?: Record<string, unknown>;
  requestedActions?: Array<{ kind: string; description: string; params?: Record<string, unknown> }>;
  risk?: WorkItemRisk;
}

export class SqliteWorkItemStore implements WorkItemStore {
  private readonly db: DatabaseSync;
  private readonly leaseMs: number;
  private readonly heartbeatTtlMs: number;
  private readonly adminModeTtlMs: number;
  private readonly onEvent: (event: StoredAuditEvent) => void;
  private transactionDepth = 0;
  private pendingEvents: StoredAuditEvent[] = [];
  private auditChainValid = true;
  // A cached audit result alone is not authority to write after another SQLite writer changes the DB.
  private auditChainVerifiedDataVersion = -1;
  private auditChainVerifiedAtMs = 0;
  private readonly dbPath: string;
  private readonly auditShadowVerifier: CoreVerifier | undefined;
  private readonly retryFence: RetryFenceMode;
  private readonly auditShadowCounters = { compared: 0, incremental: 0, skipped: 0, failed: 0 };
  /** The last chain prefix both verifiers agreed on; cleared before every shadow call and on any disagreement. */
  private auditShadowAnchor: AuditChainAnchor | undefined;
  private readinessDatabaseChecks!: Pick<
    StoreHealth["checks"],
    "integrity" | "foreignKeys" | "migrations" | "auditChain"
  >;
  private readonly traceInstance: string;
  private readonly releaseSha: string;
  private readonly onTraceFailure: (failure: TraceEnqueueFailure) => void;
  private traceEnqueueFailures = 0;
  private readonly observationEnabled: boolean;
  private readonly observationQuestionSetVersion: string;
  private readonly observationClassifierVersion: string;
  private readonly observationMaxQueued: number;
  private readonly observationMaxAttempts: number;
  /** Memoized lazy validation result: undefined = not checked yet, null = valid. */
  private traceConfigError: ControlStackError | null | undefined;

  private readonly reviewerCredentialExists: ((credentialId: string) => boolean) | undefined;

  constructor(dbPath: string, options: SqliteWorkItemStoreOptions = {}) {
    // Trace producer identity: validated lazily at trace time by default (a bad value
    // never stops the store from opening, and never fails an approval); "eager" refuses
    // before the database is opened (the gateway opts in, so it refuses to boot).
    const traceProducer = rawTraceProducerConfig(options);
    if (options.traceConfigValidation === "eager") validateTraceProducerConfig(traceProducer);
    this.traceInstance = traceProducer.instance;
    this.releaseSha = traceProducer.releaseSha;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.retryFence = options.retryFence ?? retryFenceModeFromEnvironment();
    // Selection errors (an invalid ACS_CORE_BACKEND) surface here, before the database is opened.
    this.auditShadowVerifier =
      options.auditShadowVerifier === null
        ? undefined
        : (options.auditShadowVerifier ?? (coreBackendFromEnvironment() === "rust" ? createCoreVerifier() : undefined));
    this.db = new DatabaseSync(dbPath);
    this.leaseMs = options.leaseMs ?? 5 * 60 * 1000;
    this.reviewerCredentialExists = options.reviewerCredentialExists;
    this.heartbeatTtlMs = validateHeartbeatTtl(options.heartbeatTtlMs ?? DEFAULT_HEARTBEAT_TTL_MS);
    // No implicit expiry: admin mode is sticky unless a caller explicitly asks
    // for a bounded elevation.
    this.adminModeTtlMs = validateAdminModeTtl(options.adminModeTtlMs ?? ADMIN_MODE_NO_EXPIRY);
    this.onEvent = options.onEvent ?? (() => undefined);
    this.onTraceFailure = options.onTraceFailure ?? defaultTraceFailureReporter;
    this.observationEnabled = options.observationEnabled ?? false;
    // Mirrors JEV_TRACE_QUESTION_SET_VERSION in @agent-control-stack/jev-advisor.
    // work-items must not depend on that package, so the default is asserted to stay
    // in sync by a test in @agent-control-stack/evidence, which depends on both.
    this.observationQuestionSetVersion = options.observationQuestionSetVersion ?? "jev-trace@2";
    this.observationClassifierVersion = options.observationClassifierVersion ?? "jev-advisory-v2";
    this.observationMaxQueued = boundedObservationInteger(
      options.observationMaxQueued,
      OBSERVATION_OUTBOX_MAX_QUEUE,
      1,
      OBSERVATION_OUTBOX_MAX_QUEUE
    );
    this.observationMaxAttempts = boundedObservationInteger(
      options.observationMaxAttempts,
      OBSERVATION_OUTBOX_MAX_ATTEMPTS,
      1,
      10
    );
    // Concurrent first opens (overlapping schedulers) can hold the migration
    // write lock longer than one busy interval. Retry the same 5s wait instead
    // of raising the timeout. Give up after three locked attempts.
    const maxLockedAttempts = 3;
    for (let attempt = 1; attempt <= maxLockedAttempts; attempt += 1) {
      try {
        this.db.exec(`
          PRAGMA busy_timeout = 5000;
          PRAGMA journal_mode = WAL;
          PRAGMA foreign_keys = ON;
        `);
        applyControlPlaneMigrations(this.db);
        // Capture the version *before* verification so a concurrent commit cannot be
        // silently covered by a newer version without itself being checked.
        this.auditChainVerifiedDataVersion = this.readAuditDataVersion();
        const initialHealth = inspectControlPlaneDatabase(this.db, {
          auditShadow: this.auditShadowFor()
        });
        this.auditChainValid = initialHealth.checks.auditChain.ok;
        this.readinessDatabaseChecks = { ...initialHealth.checks };
        this.auditChainVerifiedAtMs = Date.now();
        break;
      } catch (error) {
        if (!isSqliteBusy(error) || attempt === maxLockedAttempts) {
          this.db.close();
          throw error;
        }
      }
    }
  }

  create(input: unknown): WorkItem {
    const workItem = createWorkItem(input);
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO work_items
           (id, title, requester, requester_subject, status, intent, target_json, requested_actions_json, risk, result_json, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
        )
        .run(
          workItem.id,
          workItem.title,
          workItem.requester,
          workItem.requesterSubject ?? null,
          workItem.status,
          workItem.intent,
          JSON.stringify(workItem.target),
          JSON.stringify(workItem.requestedActions),
          workItem.risk,
          workItem.metadata ? JSON.stringify(workItem.metadata) : null,
          workItem.createdAt,
          workItem.updatedAt
        );
      const event = this.appendAuditEvent(workItemCreatedEvent(workItem));
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: workItem.id,
        kind: "run.received",
        actorId: "acs",
        actorType: "system",
        payload: { status: workItem.status, risk: workItem.risk }
      });
      return { value: workItem, events: [event] };
    });
  }

  submitChangeSet(input: SubmitChangeSetInput): ChangeSetRecord {
    strictCanonicalJsonV1(input.definition);
    const parsed = submitChangeSetInputSchema.parse(input);
    return this.write(() => {
      const mission = this.getRequired(parsed.definition.missionId);
      if (executionPlanSubjectInputHash(mission) !== parsed.definition.subjectInputHash) {
        throw new ControlStackError("change_set_input_mismatch", "change set mission inputs do not match");
      }
      const head = readChangeSet(this.db, mission.id);
      const replay = readChangeSetSubmission(this.db, mission.id, parsed.submissionId);
      if (replay) {
        if (
          replay.snapshot.parentManifestHash !== parsed.expectedHeadHash ||
          replay.createdByActorId !== parsed.createdByActorId ||
          strictCanonicalJsonV1(replay.snapshot.definition) !== strictCanonicalJsonV1(parsed.definition)
        ) {
          throw new ControlStackError("change_set_submission_conflict", "submission identifier already used");
        }
        return { value: replay, events: [] };
      }
      if (["succeeded", "failed", "cancelled", "rejected", "quarantined"].includes(mission.status)) {
        throw new ControlStackError("change_set_mission_terminal", "cannot amend a terminal mission");
      }
      if ((head?.manifestHash ?? null) !== parsed.expectedHeadHash) {
        throw new ControlStackError("change_set_revision_conflict", "change set head changed");
      }
      this.assertAggregateMissionUnclaimed(mission.id);
      const now = parsed.now ?? new Date();
      if (Date.parse(parsed.definition.expiresAt) <= now.getTime()) {
        throw new ControlStackError("change_set_expired", "change set expiration must be in the future");
      }
      const snapshot = {
        revision: (head?.snapshot.revision ?? 0) + 1,
        parentManifestHash: head?.manifestHash ?? null,
        definition: parsed.definition
      };
      const manifestHash = changeSetManifestHash(snapshot);
      const createdAt = now.toISOString();
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.submitted",
          {
            missionId: mission.id,
            revision: snapshot.revision,
            manifestHash,
            parentManifestHash: snapshot.parentManifestHash,
            submissionId: parsed.submissionId,
            createdByActorId: parsed.createdByActorId,
            executingActorId: parsed.definition.executingActorId,
            createdAt
          },
          { "work_item.id": mission.id, "change_set.hash": manifestHash }
        )
      );
      const record: ChangeSetRecord = {
        snapshot,
        manifestHash,
        auditEventId: event.id,
        submissionId: parsed.submissionId,
        createdByActorId: parsed.createdByActorId,
        createdAt
      };
      insertChangeSetRevision(this.db, record);
      return { value: record, events: [event] };
    });
  }

  getChangeSet(missionId: string, revision?: number): ChangeSetRecord | undefined {
    return readChangeSet(this.db, missionId, revision);
  }

  /** A Change Set parent is a control-plane aggregate, never an executable child. */
  private assertAggregateMissionUnclaimed(missionId: string): void {
    const mission = this.getRequired(missionId);
    if (
      !["draft", "pending_policy", "needs_approval", "approved"].includes(mission.status) ||
      mission.result !== undefined ||
      this.db.prepare("SELECT 1 FROM execution_attempts WHERE work_item_id = ? LIMIT 1").get(missionId) ||
      this.db.prepare("SELECT 1 FROM leases WHERE work_item_id = ? LIMIT 1").get(missionId)
    )
      throw new ControlStackError(
        "change_set_mission_execution_conflict",
        "aggregate mission already has direct execution state"
      );
  }

  getChangeSetProgress(missionId: string, expectedManifestHash?: string): ChangeSetProgress {
    return this.withTransaction(() => {
      const mission = this.getRequired(missionId);
      const record = this.getChangeSet(missionId);
      if (!record) throw new ControlStackError("change_set_not_found", "mission has no change set");
      if (expectedManifestHash !== undefined && record.manifestHash !== expectedManifestHash)
        throw new ControlStackError("change_set_revision_conflict", "mission snapshot changed");
      try {
        return readChangeSetProgress(this.db, this, record, mission, resultPayloadHash);
      } catch (error) {
        if (error instanceof ControlStackError) throw error;
        throw new ControlStackError("change_set_progress_integrity_mismatch", "mission execution evidence is invalid");
      }
    });
  }

  completeChangeSetMission(
    input: {
      missionId: string;
      expectedManifestHash: string;
      executingActorId: string;
      approvalId?: string;
      authorizationId?: string;
    },
    options: PrivilegedTransitionOptions
  ): ChangeSetCompletion {
    requirePrivilegedTransition(options, "complete_change_set");
    if (options.via !== "policy_gate" || options.actorId !== input.executingActorId)
      throw new ControlStackError(
        "change_set_completion_actor_mismatch",
        "completion requires the bound executing actor"
      );
    if (Number(input.approvalId !== undefined) + Number(input.authorizationId !== undefined) !== 1)
      throw new ControlStackError(
        "change_set_completion_binding_mismatch",
        "completion requires exactly one authority"
      );
    return this.write(() => {
      const progress = this.getChangeSetProgress(input.missionId, input.expectedManifestHash);
      const authorityId = input.approvalId ?? input.authorizationId!;
      if (progress.completion) {
        if (
          progress.completion.executingActorId !== input.executingActorId ||
          progress.completion.authorityId !== authorityId ||
          progress.completion.authorityKind !== (input.approvalId ? "human_approval" : "autonomous_grant")
        )
          throw new ControlStackError(
            "change_set_completion_binding_mismatch",
            "completed mission has different authority"
          );
        return { value: progress.completion, events: [] };
      }
      this.assertAggregateMissionUnclaimed(input.missionId);
      const authority = this.requireActiveChangeSetExecutionAuthority(
        input,
        input.expectedManifestHash,
        input.executingActorId
      );
      if (authority.missionId !== input.missionId)
        throw new ControlStackError(
          "change_set_completion_binding_mismatch",
          "completion authority belongs to another mission"
        );
      if (progress.operations.some((operation) => operation.status !== "succeeded"))
        throw new ControlStackError(
          "change_set_completion_pending",
          "every operation needs an accepted result and verification"
        );
      this.requireAdvisorBeforeSuccess(input.missionId);
      for (const operation of progress.operations) {
        const permit = this.getChangeSetOperationPermit(operation.permitId!)!;
        if ((permit.approvalId ?? permit.authorizationId) !== authorityId || permit.policyHash !== authority.policyHash)
          throw new ControlStackError(
            "change_set_completion_binding_mismatch",
            "operation belongs to another authority"
          );
      }
      const record = this.getChangeSet(input.missionId);
      if (!record || record.manifestHash !== input.expectedManifestHash)
        throw new ControlStackError("change_set_receipt_integrity_mismatch", "Change Set receipt source changed");
      // Execute the authoritative evidence gate INSIDE the same IMMEDIATE write
      // transaction as the terminal state update and completion audit event.
      const operationReceipts = buildAuthoritativeCompletionReceipts(this.db, this, record, progress);
      const receiptBundleHash = authoritativeReceiptBundleHash(operationReceipts);
      const completedAt = new Date().toISOString();
      const core = changeSetCompletionCoreSchema.parse({
        schemaVersion: "acs.change-set.completion.v1",
        missionId: input.missionId,
        manifestHash: input.expectedManifestHash,
        executingActorId: input.executingActorId,
        authorityKind: authority.authorityKind,
        authorityId,
        policyHash: authority.policyHash,
        operations: progress.operations,
        operationReceipts,
        completedAt
      });
      const completionHash = changeSetCompletionHash(core);
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.completed",
          {
            missionId: core.missionId,
            manifestHash: core.manifestHash,
            authorityId,
            authorityKind: core.authorityKind,
            policyHash: core.policyHash,
            receiptBundleHash,
            completedAt,
            completionHash
          },
          { "work_item.id": core.missionId, "change_set.hash": core.manifestHash, "actor.id": core.executingActorId }
        )
      );
      const completion = { ...core, completionHash, auditEventId: event.id };
      const changed = this.db
        .prepare(
          `UPDATE work_items SET status = 'succeeded', updated_at = ?, result_json = ?
        WHERE id = ? AND status IN ('draft', 'pending_policy', 'needs_approval', 'approved') AND result_json IS NULL`
        )
        .run(completedAt, strictCanonicalJsonV1(completion), core.missionId);
      if (changed.changes !== 1) throw new ControlStackError("work_item_conflict", "mission changed before completion");
      return { value: completion, events: [event] };
    });
  }

  issueAutonomousAuthority(
    input: IssueAutonomousAuthorityInput,
    options: PrivilegedTransitionOptions
  ): AutonomousAuthorityGrant {
    requirePrivilegedTransition(options, "issue_autonomous_authority");
    if (options.via !== "policy_gate" || options.actorId !== input.issuedByActorId)
      throw new ControlStackError("autonomous_authority_issuer_mismatch", "human issuer provenance required");
    const body = issueAutonomousAuthorityBodySchema.parse({
      requestId: input.requestId,
      expectedSubjectInputHash: input.expectedSubjectInputHash,
      definition: input.definition,
      reason: input.reason
    });
    if (body.definition.executingActorId === input.issuedByActorId)
      throw new ControlStackError("autonomous_authority_self_grant", "issuer cannot be the executing actor");
    return this.write(() => {
      const mission = this.getRequired(input.missionId);
      const now = new Date();
      if (["succeeded", "failed", "cancelled", "rejected", "quarantined"].includes(mission.status))
        throw new ControlStackError("change_set_mission_terminal", "mission is terminal");
      if (executionPlanSubjectInputHash(mission) !== body.expectedSubjectInputHash)
        throw new ControlStackError("change_set_input_mismatch", "grant targets changed mission inputs");
      if (Date.parse(body.definition.expiresAt) <= now.getTime())
        throw new ControlStackError("autonomous_authority_expired", "grant expiration must be in the future");
      const reason = String(redactValue(body.reason));
      const replay = this.db
        .prepare("SELECT grant_id FROM autonomous_authority_grants WHERE mission_id = ? AND request_id = ?")
        .get(mission.id, body.requestId) as { grant_id: string } | undefined;
      if (replay) {
        const prior = this.getAutonomousAuthority(replay.grant_id)!;
        if (
          prior.issuedByActorId !== input.issuedByActorId ||
          prior.subjectInputHash !== body.expectedSubjectInputHash ||
          prior.reason !== reason ||
          strictCanonicalJsonV1(prior.definition) !== strictCanonicalJsonV1(body.definition)
        )
          throw new ControlStackError("autonomous_authority_conflict", "grant request identifier reused");
        this.requireActiveAutonomousAuthority(prior.grantId, mission.id, body.definition.executingActorId);
        return { value: prior, events: [] };
      }
      const core = autonomousAuthorityCoreSchema.parse({
        schemaVersion: "acs.autonomous-authority.v1",
        grantId: createId("authority_grant"),
        missionId: mission.id,
        subjectInputHash: body.expectedSubjectInputHash,
        issuedByActorId: input.issuedByActorId,
        requestId: body.requestId,
        definition: body.definition,
        reason,
        createdAt: now.toISOString()
      });
      const grantHash = autonomousAuthorityHash(core);
      const event = this.appendAuditEvent(
        createEvent(
          "autonomous_authority.issued",
          {
            grantId: core.grantId,
            missionId: mission.id,
            grantHash,
            issuedByActorId: core.issuedByActorId,
            executingActorId: core.definition.executingActorId
          },
          { "work_item.id": mission.id, "authority.grant_id": core.grantId, "authority.grant_hash": grantHash }
        )
      );
      const record = { ...core, grantHash, auditEventId: event.id };
      this.db
        .prepare("INSERT INTO autonomous_authority_grants VALUES (?, ?, ?, ?, ?, ?)")
        .run(core.grantId, mission.id, core.requestId, strictCanonicalJsonV1(record), grantHash, event.id);
      return { value: record, events: [event] };
    });
  }

  getAutonomousAuthority(grantId: string): AutonomousAuthorityGrant | undefined {
    return readAutonomousAuthority(this.db, grantId);
  }

  requireActiveAutonomousAuthority(
    grantId: string,
    missionId: string,
    executingActorId: string,
    now = new Date()
  ): AutonomousAuthorityGrant {
    return this.withTransaction(() => {
      const grant = this.getAutonomousAuthority(grantId);
      if (!grant || grant.missionId !== missionId || grant.definition.executingActorId !== executingActorId)
        throw new ControlStackError("autonomous_authority_binding_mismatch", "grant identity or mission mismatch");
      const mission = this.getRequired(missionId);
      if (executionPlanSubjectInputHash(mission) !== grant.subjectInputHash)
        throw new ControlStackError("change_set_input_mismatch", "grant targets changed mission inputs");
      if (["succeeded", "failed", "cancelled", "rejected", "quarantined"].includes(mission.status))
        throw new ControlStackError("change_set_mission_terminal", "mission is terminal");
      if (Date.parse(grant.definition.expiresAt) <= now.getTime())
        throw new ControlStackError("autonomous_authority_expired", "grant expired");
      if (readAutonomousAuthorityRevocation(this.db, grantId))
        throw new ControlStackError("autonomous_authority_revoked", "grant revoked");
      return grant;
    });
  }

  revokeAutonomousAuthority(
    grantId: string,
    actorId: string,
    reason: string,
    options: PrivilegedTransitionOptions
  ): void {
    requirePrivilegedTransition(options, "revoke_autonomous_authority");
    if (options.via !== "policy_gate" || options.actorId !== actorId)
      throw new ControlStackError("autonomous_authority_issuer_mismatch", "human revocation provenance required");
    this.write(() => {
      const grant = this.getAutonomousAuthority(grantId);
      if (!grant) throw new ControlStackError("autonomous_authority_binding_mismatch", "grant not found");
      if (readAutonomousAuthorityRevocation(this.db, grantId)) return { value: undefined, events: [] };
      const safeReason = String(redactValue(requiredString(reason, "reason"))).slice(0, 4000);
      const event = this.appendAuditEvent(
        createEvent(
          "autonomous_authority.revoked",
          { grantId, actorId, reason: safeReason },
          { "work_item.id": grant.missionId, "authority.grant_id": grantId }
        )
      );
      this.db
        .prepare("INSERT INTO autonomous_authority_revocations VALUES (?, ?, ?, ?)")
        .run(grantId, actorId, safeReason, event.id);
      return { value: undefined, events: [event] };
    });
  }

  authorizeChangeSetWithGrant(
    input: {
      grantId: string;
      missionId: string;
      expectedManifestHash: string;
      executingActorId: string;
      policyHash: string;
      policyAuditEventId: string;
    },
    options: PrivilegedTransitionOptions
  ): GrantAuthorization {
    requirePrivilegedTransition(options, "authorize_change_set_with_grant");
    if (options.via !== "policy_gate" || options.actorId !== input.executingActorId)
      throw new ControlStackError("autonomous_authority_binding_mismatch", "authorization actor mismatch");
    return this.write(() => {
      const grant = this.requireActiveAutonomousAuthority(input.grantId, input.missionId, input.executingActorId);
      const snapshot = this.getChangeSet(input.missionId);
      if (!snapshot || snapshot.manifestHash !== input.expectedManifestHash)
        throw new ControlStackError("change_set_revision_conflict", "Change Set head changed");
      assertChangeSetWithinGrant(grant, snapshot);
      if (Date.parse(snapshot.snapshot.definition.expiresAt) <= Date.now())
        throw new ControlStackError("change_set_expired", "Change Set expired");
      assertGrantPolicy(this.db, input.policyAuditEventId, input.policyHash, snapshot, input.executingActorId);
      const replay = this.db
        .prepare(
          "SELECT authorization_id FROM change_set_grant_authorizations WHERE grant_id = ? AND manifest_hash = ?"
        )
        .get(input.grantId, input.expectedManifestHash) as { authorization_id: string } | undefined;
      if (replay) {
        const prior = this.requireActiveGrantAuthorization(
          replay.authorization_id,
          input.expectedManifestHash,
          input.executingActorId
        );
        if (prior.policyHash !== input.policyHash)
          throw new ControlStackError("grant_authorization_policy_mismatch", "authorization policy changed");
        return { value: prior, events: [] };
      }
      const core = grantAuthorizationCoreSchema.parse({
        schemaVersion: "acs.change-set.grant-authorization.v1",
        authorizationId: createId("cs_authorization"),
        grantId: grant.grantId,
        grantHash: grant.grantHash,
        missionId: grant.missionId,
        revision: snapshot.snapshot.revision,
        manifestHash: snapshot.manifestHash,
        subjectInputHash: grant.subjectInputHash,
        executingActorId: input.executingActorId,
        policyHash: input.policyHash,
        policyAuditEventId: input.policyAuditEventId,
        createdAt: new Date().toISOString(),
        expiresAt: snapshot.snapshot.definition.expiresAt
      });
      const authorizationHash = grantAuthorizationHash(core);
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.grant_authorized",
          {
            bindingId: core.authorizationId,
            bindingHash: authorizationHash,
            manifestHash: core.manifestHash,
            grantId: grant.grantId,
            grantHash: grant.grantHash,
            policyHash: core.policyHash
          },
          { "work_item.id": grant.missionId, "change_set.hash": core.manifestHash, "authority.grant_id": grant.grantId }
        )
      );
      const record = { ...core, authorizationHash, auditEventId: event.id };
      this.db
        .prepare("INSERT INTO change_set_grant_authorizations VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(
          core.authorizationId,
          core.grantId,
          core.missionId,
          core.revision,
          core.manifestHash,
          strictCanonicalJsonV1(record),
          authorizationHash,
          event.id
        );
      return { value: record, events: [event] };
    });
  }

  getGrantAuthorization(authorizationId: string): GrantAuthorization | undefined {
    return readGrantAuthorization(this.db, authorizationId);
  }

  getGrantAuthorizationForGrant(grantId: string, manifestHash: string): GrantAuthorization | undefined {
    const row = this.db
      .prepare("SELECT authorization_id FROM change_set_grant_authorizations WHERE grant_id = ? AND manifest_hash = ?")
      .get(grantId, manifestHash) as { authorization_id: string } | undefined;
    return row ? this.getGrantAuthorization(row.authorization_id) : undefined;
  }

  requireActiveGrantAuthorization(
    authorizationId: string,
    manifestHash: string,
    executingActorId: string,
    now = new Date()
  ): GrantAuthorization {
    return this.withTransaction(() => {
      const authorization = this.getGrantAuthorization(authorizationId);
      if (
        !authorization ||
        authorization.manifestHash !== manifestHash ||
        authorization.executingActorId !== executingActorId
      )
        throw new ControlStackError(
          "grant_authorization_binding_mismatch",
          "authorization identity or snapshot mismatch"
        );
      const grant = this.requireActiveAutonomousAuthority(
        authorization.grantId,
        authorization.missionId,
        executingActorId,
        now
      );
      const snapshot = this.getChangeSet(authorization.missionId);
      if (!snapshot || snapshot.manifestHash !== manifestHash)
        throw new ControlStackError("grant_authorization_superseded", "authorization snapshot superseded");
      assertChangeSetWithinGrant(grant, snapshot);
      if (Date.parse(authorization.expiresAt) <= now.getTime())
        throw new ControlStackError("grant_authorization_expired", "authorization expired");
      return authorization;
    });
  }

  requireActiveChangeSetExecutionAuthority(
    reference: { approvalId?: string; authorizationId?: string },
    manifestHash: string,
    executingActorId?: string,
    now = new Date()
  ): ChangeSetExecutionAuthority {
    return this.withTransaction(() => {
      if ((reference.approvalId === undefined) === (reference.authorizationId === undefined))
        throw new ControlStackError("change_set_permit_authority_mismatch", "exactly one authority reference required");
      if (reference.approvalId !== undefined) {
        const record = this.getChangeSetApproval(reference.approvalId);
        if (!record) throw new ControlStackError("change_set_permit_authority_mismatch", "approval not found");
        this.requireActiveChangeSetApproval(
          record.approvalId,
          manifestHash,
          executingActorId ?? record.executingActorId,
          now
        );
        return {
          authorityId: record.approvalId,
          authorityKind: "human_approval",
          missionId: record.missionId,
          revision: record.revision,
          manifestHash: record.manifestHash,
          executingActorId: record.executingActorId,
          humanIssuerActorId: record.approvedByActorId,
          policyActorId: record.approvedByActorId,
          policyHash: record.policyHash,
          policyAuditEventId: record.policyAuditEventId,
          expiresAt: record.expiresAt
        };
      }
      const record = this.getGrantAuthorization(reference.authorizationId!);
      if (!record) throw new ControlStackError("grant_authorization_binding_mismatch", "authorization not found");
      this.requireActiveGrantAuthorization(
        record.authorizationId,
        manifestHash,
        executingActorId ?? record.executingActorId,
        now
      );
      const grant = this.requireActiveAutonomousAuthority(
        record.grantId,
        record.missionId,
        record.executingActorId,
        now
      );
      return {
        authorityId: record.authorizationId,
        authorityKind: "autonomous_grant",
        missionId: record.missionId,
        revision: record.revision,
        manifestHash: record.manifestHash,
        executingActorId: record.executingActorId,
        humanIssuerActorId: grant.issuedByActorId,
        policyActorId: record.executingActorId,
        policyHash: record.policyHash,
        policyAuditEventId: record.policyAuditEventId,
        expiresAt: record.expiresAt,
        grant
      };
    });
  }

  getChangeSetApproval(approvalId: string): ChangeSetApproval | undefined {
    return readChangeSetApproval(this.db, approvalId);
  }
  getChangeSetApprovalByRequest(missionId: string, requestId: string): ChangeSetApproval | undefined {
    return readChangeSetApprovalByRequest(this.db, missionId, requestId);
  }

  grantChangeSetApproval(input: GrantChangeSetApproval, options: PrivilegedTransitionOptions): ChangeSetApproval {
    requirePrivilegedTransition(options, "grant_change_set_approval");
    const parsed = grantChangeSetApprovalSchema.parse(input);
    if (options.via !== "policy_gate" || options.actorId !== parsed.approvedByActorId)
      throw new ControlStackError(
        "change_set_approval_authority_mismatch",
        "approval requires bound Policy Gate authority"
      );
    return this.write(() => {
      const snapshot = this.getChangeSet(parsed.missionId);
      const mission = this.getRequired(parsed.missionId);
      const now = new Date();
      if (!snapshot || snapshot.manifestHash !== parsed.expectedManifestHash)
        throw new ControlStackError("change_set_revision_conflict", "change set head changed");
      if (snapshot.snapshot.definition.subjectInputHash !== executionPlanSubjectInputHash(mission))
        throw new ControlStackError("change_set_input_mismatch", "mission inputs changed");
      if (["succeeded", "failed", "cancelled", "rejected", "quarantined"].includes(mission.status))
        throw new ControlStackError("change_set_mission_terminal", "mission is terminal");
      if (
        Date.parse(parsed.expiresAt) <= now.getTime() ||
        Date.parse(parsed.expiresAt) > Date.parse(snapshot.snapshot.definition.expiresAt)
      )
        throw new ControlStackError("change_set_approval_expired", "approval expiry is outside snapshot lifetime");
      const policy = readVerifiedChangeSetAuthorityEvent(this.db, parsed.policyAuditEventId);
      const decision = policy.body.decision as { decision?: string } | undefined;
      const operations = policy.body.operations as
        Array<{ operationId?: string; decision?: { decision?: string } }> | undefined;
      if (
        policy.name !== "change_set.policy_evaluated" ||
        changeSetPolicyHash(policy.body) !== parsed.policyHash ||
        policy.body.missionId !== parsed.missionId ||
        policy.body.manifestHash !== parsed.expectedManifestHash ||
        policy.body.revision !== snapshot.snapshot.revision ||
        policy.body.actorId !== parsed.approvedByActorId ||
        !["allow", "require_approval"].includes(decision?.decision ?? "") ||
        !Array.isArray(operations) ||
        operations.length !== snapshot.snapshot.definition.operations.length ||
        operations.some(
          (operation, index) =>
            operation.operationId !== snapshot.snapshot.definition.operations[index]?.operationId ||
            !["allow", "require_approval"].includes(operation.decision?.decision ?? "")
        )
      )
        throw new ControlStackError(
          "change_set_approval_policy_mismatch",
          "approval policy does not match current snapshot"
        );
      if (
        operations.some((operation) => operation.decision?.decision === "require_approval") &&
        [mission.requesterSubject, snapshot.createdByActorId, snapshot.snapshot.definition.executingActorId].includes(
          parsed.approvedByActorId
        )
      )
        throw new ControlStackError("change_set_self_approval", "restricted bundle cannot be self-approved");
      const reason = String(redactValue(parsed.reason));
      const replay = this.getChangeSetApprovalByRequest(parsed.missionId, parsed.requestId);
      if (replay) {
        if (
          replay.manifestHash !== parsed.expectedManifestHash ||
          replay.policyHash !== parsed.policyHash ||
          replay.approvedByActorId !== parsed.approvedByActorId ||
          replay.reason !== reason ||
          replay.expiresAt !== parsed.expiresAt
        )
          throw new ControlStackError("change_set_approval_conflict", "approval request identifier reused");
        this.requireActiveChangeSetApproval(replay.approvalId, replay.manifestHash, replay.executingActorId);
        return { value: replay, events: [] };
      }
      const core = changeSetApprovalCoreSchema.parse({
        schemaVersion: "acs.change-set.approval.v1",
        approvalId: createId("cs_approval"),
        missionId: parsed.missionId,
        revision: snapshot.snapshot.revision,
        manifestHash: snapshot.manifestHash,
        requestId: parsed.requestId,
        approvedByActorId: parsed.approvedByActorId,
        executingActorId: snapshot.snapshot.definition.executingActorId,
        subjectInputHash: snapshot.snapshot.definition.subjectInputHash,
        policyHash: parsed.policyHash,
        policyAuditEventId: parsed.policyAuditEventId,
        reason,
        createdAt: now.toISOString(),
        expiresAt: parsed.expiresAt
      });
      const approvalHash = changeSetApprovalHash(core);
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.approved",
          {
            approvalId: core.approvalId,
            missionId: core.missionId,
            manifestHash: core.manifestHash,
            approvedByActorId: core.approvedByActorId,
            approvalHash,
            policyHash: core.policyHash
          },
          { "work_item.id": core.missionId, "change_set.hash": core.manifestHash }
        )
      );
      const record: ChangeSetApproval = { ...core, approvalHash, auditEventId: event.id };
      this.db
        .prepare(
          `INSERT INTO change_set_approvals
        (approval_id, mission_id, revision, manifest_hash, request_id, record_json, approval_hash, audit_event_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          core.approvalId,
          core.missionId,
          core.revision,
          core.manifestHash,
          core.requestId,
          strictCanonicalJsonV1(record),
          approvalHash,
          event.id
        );
      return { value: record, events: [event] };
    });
  }

  requireActiveChangeSetApproval(
    approvalId: string,
    manifestHash: string,
    executingActorId: string,
    now = new Date()
  ): ChangeSetApproval {
    return this.withTransaction(() => {
      const approval = this.getChangeSetApproval(approvalId);
      if (!approval || approval.manifestHash !== manifestHash || approval.executingActorId !== executingActorId)
        throw new ControlStackError("change_set_approval_binding_mismatch", "approval binding mismatch");
      const snapshot = this.getChangeSet(approval.missionId);
      const mission = this.getRequired(approval.missionId);
      if (!snapshot || snapshot.manifestHash !== manifestHash || snapshot.snapshot.revision !== approval.revision)
        throw new ControlStackError("change_set_approval_superseded", "approval snapshot superseded");
      if (approval.subjectInputHash !== executionPlanSubjectInputHash(mission))
        throw new ControlStackError("change_set_input_mismatch", "mission inputs changed");
      if (["succeeded", "failed", "cancelled", "rejected", "quarantined"].includes(mission.status))
        throw new ControlStackError("change_set_mission_terminal", "mission is terminal");
      if (
        Date.parse(approval.expiresAt) <= now.getTime() ||
        Date.parse(snapshot.snapshot.definition.expiresAt) <= now.getTime()
      )
        throw new ControlStackError("change_set_approval_expired", "approval expired");
      if (readChangeSetApprovalRevocation(this.db, approvalId))
        throw new ControlStackError("change_set_approval_revoked", "approval revoked");
      return approval;
    });
  }

  revokeChangeSetApproval(
    approvalId: string,
    actorId: string,
    reason: string,
    options: PrivilegedTransitionOptions
  ): void {
    requirePrivilegedTransition(options, "revoke_change_set_approval");
    if (options.via !== "policy_gate" || options.actorId !== actorId)
      throw new ControlStackError(
        "change_set_approval_authority_mismatch",
        "revocation requires bound Policy Gate authority"
      );
    this.write(() => {
      const approval = this.getChangeSetApproval(approvalId);
      if (!approval) throw new ControlStackError("change_set_approval_binding_mismatch", "approval not found");
      if (readChangeSetApprovalRevocation(this.db, approvalId)) return { value: undefined, events: [] };
      const safeReason = String(redactValue(requiredString(reason, "reason"))).slice(0, 4_000);
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.approval_revoked",
          { approvalId, actorId, reason: safeReason },
          { "work_item.id": approval.missionId }
        )
      );
      this.db
        .prepare("INSERT INTO change_set_approval_revocations VALUES (?, ?, ?, ?)")
        .run(approvalId, actorId, safeReason, event.id);
      return { value: undefined, events: [event] };
    });
  }

  getChangeSetOperationPermit(permitId: string): ChangeSetOperationPermit | undefined {
    return readChangeSetOperationPermit(this.db, permitId);
  }

  getChangeSetOperationPermitForOperation(
    missionId: string,
    manifestHash: string,
    operationId: string
  ): ChangeSetOperationPermit | undefined {
    const row = this.db
      .prepare(
        "SELECT permit_id FROM change_set_operation_permits WHERE mission_id = ? AND manifest_hash = ? AND operation_id = ?"
      )
      .get(missionId, manifestHash, operationId) as { permit_id: string } | undefined;
    return row ? this.getChangeSetOperationPermit(row.permit_id) : undefined;
  }

  bindChangeSetOperationPermit(
    input: BindChangeSetOperationPermit,
    options: PrivilegedTransitionOptions
  ): ChangeSetOperationPermit {
    requirePrivilegedTransition(options, "bind_change_set_operation_permit");
    if (options.via !== "policy_gate")
      throw new ControlStackError("change_set_permit_authority_mismatch", "operation requires Policy Gate authority");
    return this.write(() => {
      const approval = this.requireActiveChangeSetExecutionAuthority(input, input.manifestHash, options.actorId);
      if (approval.missionId !== input.missionId || approval.policyHash !== input.policyHash)
        throw new ControlStackError("change_set_permit_authority_mismatch", "approval policy binding mismatch");
      const snapshot = this.getChangeSet(input.missionId)!;
      const operation = snapshot.snapshot.definition.operations.find((op) => op.operationId === input.operationId);
      const policyEvent = readVerifiedChangeSetAuthorityEvent(this.db, approval.policyAuditEventId);
      const policyOperation = (
        policyEvent.body.operations as Array<{ operationId: string; invocationHash: string }>
      ).find((op) => op.operationId === input.operationId);
      const child = this.getRequired(input.executionWorkItemId);
      const params = child.requestedActions[0]?.params;
      if (
        !operation ||
        operation.runtime !== input.runtime ||
        operation.toolName !== input.toolName ||
        policyOperation?.invocationHash !== input.invocationHash ||
        child.id === input.missionId ||
        child.requesterSubject !== approval.executingActorId ||
        child.requestedActions.length !== 1 ||
        params?.invocationHash !== input.invocationHash ||
        params?.tool !== input.toolName ||
        strictCanonicalJsonV1(params?.changeSetBinding) !==
          strictCanonicalJsonV1({
            missionId: input.missionId,
            manifestHash: input.manifestHash,
            operationId: input.operationId,
            ...(input.approvalId ? { approvalId: input.approvalId } : { authorizationId: input.authorizationId })
          }) ||
        options.actorId !== approval.executingActorId ||
        this.getWorkItemAssignment(child.id)?.selectedWorkerId !== input.workerId ||
        child.status !== "approved"
      )
        throw new ControlStackError("change_set_permit_binding_mismatch", "operation execution binding mismatch");
      const existing = this.getChangeSetOperationPermitForOperation(
        input.missionId,
        input.manifestHash,
        input.operationId
      );
      if (existing) {
        if (
          existing.executionWorkItemId !== child.id ||
          existing.approvalId !== input.approvalId ||
          existing.authorizationId !== input.authorizationId
        )
          throw new ControlStackError("change_set_permit_conflict", "operation already has a canonical execution");
        return { value: existing, events: [] };
      }
      const first = this.db
        .prepare(
          "SELECT permit_id FROM change_set_operation_permits WHERE mission_id = ? AND manifest_hash = ? ORDER BY rowid ASC LIMIT 1"
        )
        .get(input.missionId, input.manifestHash) as { permit_id: string } | undefined;
      const createdAt = new Date().toISOString();
      let grantStartedAt = createdAt;
      if (approval.grant) {
        const usage = this.db
          .prepare(
            `SELECT p.permit_id FROM change_set_operation_permits p
          JOIN change_set_grant_authorizations a ON a.authorization_id = p.authorization_id
          WHERE a.grant_id = ? ORDER BY p.rowid ASC`
          )
          .all(approval.grant.grantId) as { permit_id: string }[];
        if (usage.length >= approval.grant.definition.limits.maxOperations)
          throw new ControlStackError("autonomous_authority_budget_exhausted", "grant operation budget exhausted");
        if (usage[0]) grantStartedAt = this.getChangeSetOperationPermit(usage[0].permit_id)!.createdAt;
      }
      const missionStartedAt = first ? this.getChangeSetOperationPermit(first.permit_id)!.createdAt : createdAt;
      const expiresAt = new Date(
        Math.min(
          Date.parse(approval.expiresAt),
          Date.parse(missionStartedAt) + snapshot.snapshot.definition.constraints.maxRuntimeMs,
          approval.grant ? Date.parse(grantStartedAt) + approval.grant.definition.limits.maxRuntimeMs : Infinity
        )
      ).toISOString();
      if (Date.parse(expiresAt) <= Date.parse(createdAt))
        throw new ControlStackError("change_set_permit_expired", "mission execution time budget exhausted");
      const core = changeSetOperationPermitCoreSchema.parse({
        ...input,
        schemaVersion: input.authorizationId
          ? "acs.change-set.operation-permit.v2"
          : "acs.change-set.operation-permit.v1",
        permitId: createId("cs_permit"),
        revision: snapshot.snapshot.revision,
        executingActorId: approval.executingActorId,
        executionInputHash: executionPlanSubjectInputHash(child),
        createdAt,
        expiresAt
      });
      const permitHash = changeSetOperationPermitHash(core);
      const event = this.appendAuditEvent(
        createEvent(
          "change_set.operation_permitted",
          {
            permitId: core.permitId,
            permitHash,
            missionId: core.missionId,
            manifestHash: core.manifestHash,
            operationId: core.operationId,
            ...(core.approvalId ? { approvalId: core.approvalId } : { bindingId: core.authorizationId }),
            executionWorkItemId: core.executionWorkItemId
          },
          { "work_item.id": core.missionId, "change_set.hash": core.manifestHash, "execution.work_item_id": child.id }
        )
      );
      const record = { ...core, permitHash, auditEventId: event.id };
      this.db
        .prepare(`INSERT INTO change_set_operation_permits VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          core.permitId,
          core.missionId,
          core.revision,
          core.manifestHash,
          core.operationId,
          core.approvalId ?? null,
          core.authorizationId ?? null,
          child.id,
          strictCanonicalJsonV1(record),
          permitHash,
          event.id
        );
      return { value: record, events: [event] };
    });
  }

  requireActiveChangeSetOperationPermit(
    workItemId: string,
    workerId?: string,
    now = new Date()
  ): ChangeSetOperationPermit | undefined {
    return this.withTransaction(() => {
      const child = this.getRequired(workItemId);
      const row = this.db
        .prepare("SELECT permit_id FROM change_set_operation_permits WHERE execution_work_item_id = ?")
        .get(workItemId) as { permit_id: string } | undefined;
      const marker = child.requestedActions[0]?.params.changeSetBinding;
      if (!row && !marker) {
        const retained = this.db
          .prepare(
            `SELECT id FROM audit_events WHERE name = 'change_set.operation_permitted'
          AND CASE WHEN json_valid(body) THEN json_extract(body, '$.executionWorkItemId') = ? ELSE 1 END LIMIT 1`
          )
          .get(workItemId);
        if (retained)
          throw new ControlStackError("change_set_permit_integrity_mismatch", "operation permit projection missing");
        return undefined;
      }
      if (!row) throw new ControlStackError("change_set_permit_integrity_mismatch", "operation permit missing");
      const permit = this.getChangeSetOperationPermit(row.permit_id)!;
      if (
        !marker ||
        permit.executionWorkItemId !== workItemId ||
        permit.executionInputHash !== executionPlanSubjectInputHash(child) ||
        (workerId !== undefined && permit.workerId !== workerId)
      )
        throw new ControlStackError("change_set_permit_binding_mismatch", "operation execution binding changed");
      const approval = this.requireActiveChangeSetExecutionAuthority(
        permit,
        permit.manifestHash,
        permit.executingActorId,
        now
      );
      if (
        approval.policyHash !== permit.policyHash ||
        approval.missionId !== permit.missionId ||
        approval.revision !== permit.revision ||
        Date.parse(permit.expiresAt) > Date.parse(approval.expiresAt)
      )
        throw new ControlStackError("change_set_permit_integrity_mismatch", "operation authority binding changed");
      if (Date.parse(permit.expiresAt) <= now.getTime())
        throw new ControlStackError("change_set_permit_expired", "mission execution time budget exhausted");
      const snapshot = this.getChangeSet(permit.missionId)!;
      const operation = snapshot.snapshot.definition.operations.find((op) => op.operationId === permit.operationId);
      if (!operation || operation.runtime !== permit.runtime || operation.toolName !== permit.toolName)
        throw new ControlStackError("change_set_permit_binding_mismatch", "operation no longer exists");
      // Verified once per transaction and reused for every dependency. Progress
      // reconstruction is a deep integrity check, so calling it per dependency made
      // claim/lease/renew cost grow with the dependency fan-out. Everything here runs
      // inside this transaction's single database snapshot, so the shared result is
      // never stale with respect to a later mutation.
      const dependencyProgress =
        operation.dependsOn.length > 0 ? this.getChangeSetProgress(permit.missionId, permit.manifestHash) : undefined;
      for (const dependency of operation.dependsOn) {
        const previous = this.getChangeSetOperationPermitForOperation(
          permit.missionId,
          permit.manifestHash,
          dependency
        );
        if (
          !previous ||
          dependencyProgress!.operations.find((entry) => entry.operationId === dependency)?.status !== "succeeded"
        )
          throw new ControlStackError("change_set_dependency_pending", "operation dependency has not succeeded");
      }
      const siblings = this.db
        .prepare(
          `SELECT execution_work_item_id FROM change_set_operation_permits
        WHERE mission_id = ? AND manifest_hash = ? AND execution_work_item_id <> ?`
        )
        .all(permit.missionId, permit.manifestHash, workItemId) as Array<{ execution_work_item_id: string }>;
      const states = siblings.map((sibling) => this.getRequired(sibling.execution_work_item_id).status);
      if (
        snapshot.snapshot.definition.constraints.failureBehavior === "stop" &&
        states.some((state) => ["failed", "cancelled", "rejected", "quarantined"].includes(state))
      )
        throw new ControlStackError("change_set_execution_stopped", "sibling operation failed or was cancelled");
      if (
        states.filter((state) => ["running", "verifying"].includes(state)).length >=
        snapshot.snapshot.definition.constraints.maxParallelOperations
      )
        throw new ControlStackError("change_set_parallel_limit", "bundle concurrency limit reached");
      if (approval.grant) {
        const active = this.db
          .prepare(
            `SELECT count(*) AS n FROM change_set_operation_permits p
          JOIN change_set_grant_authorizations a ON a.authorization_id = p.authorization_id
          JOIN work_items w ON w.id = p.execution_work_item_id
          WHERE a.grant_id = ? AND w.id <> ? AND w.status IN ('running','verifying')`
          )
          .get(approval.grant.grantId, workItemId) as { n: number };
        if (active.n >= approval.grant.definition.limits.maxParallelOperations)
          throw new ControlStackError("autonomous_authority_parallel_limit", "grant concurrency limit reached");
      }
      return permit;
    });
  }

  assignWorkItem(input: AssignWorkItemInput, options: PrivilegedTransitionOptions): WorkItemAssignment {
    requirePrivilegedTransition(options, "assign_work_item");
    const parsed = assignWorkItemInputSchema.parse(input);
    if (options.actorId && options.actorId !== parsed.assignedByActorId) {
      throw new ControlStackError("work_item_assignment_actor_mismatch", "assignment actor does not match authority");
    }
    return this.write(() => {
      const item = this.getRequired(parsed.workItemId);
      if (!["draft", "pending_policy", "needs_approval", "approved", "blocked"].includes(item.status)) {
        throw new ControlStackError(
          "work_item_assignment_state_invalid",
          "work item cannot be assigned in its current state"
        );
      }
      const assignment = workItemAssignmentSchema.parse({
        workItemId: parsed.workItemId,
        selectedWorkerId: parsed.selectedWorkerId,
        selectedAgentId: parsed.selectedAgentId,
        routingDecisionId: parsed.routingDecisionId,
        assignedByActorId: parsed.assignedByActorId,
        assignedAt: (parsed.now ?? new Date()).toISOString()
      });
      this.db
        .prepare(
          `INSERT INTO work_item_assignments
        (work_item_id, selected_worker_id, selected_agent_id, routing_decision_id, assigned_by_actor_id, assigned_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(work_item_id) DO UPDATE SET
        selected_worker_id = excluded.selected_worker_id, selected_agent_id = excluded.selected_agent_id,
        routing_decision_id = excluded.routing_decision_id, assigned_by_actor_id = excluded.assigned_by_actor_id, assigned_at = excluded.assigned_at`
        )
        .run(
          assignment.workItemId,
          assignment.selectedWorkerId,
          assignment.selectedAgentId ?? null,
          assignment.routingDecisionId ?? null,
          assignment.assignedByActorId,
          assignment.assignedAt
        );
      const event = this.appendAuditEvent(
        createEvent(
          "work_item.assigned",
          { ...assignment },
          { "work_item.id": item.id, "actor.id": assignment.assignedByActorId }
        )
      );
      return { value: assignment, events: [event] };
    });
  }

  getWorkItemAssignment(workItemId: string): WorkItemAssignment | undefined {
    const row = this.db.prepare("SELECT * FROM work_item_assignments WHERE work_item_id = ?").get(workItemId) as
      | {
          work_item_id: string;
          selected_worker_id: string;
          selected_agent_id: string | null;
          routing_decision_id: string | null;
          assigned_by_actor_id: string;
          assigned_at: string;
        }
      | undefined;
    return row
      ? workItemAssignmentSchema.parse({
          workItemId: row.work_item_id,
          selectedWorkerId: row.selected_worker_id,
          selectedAgentId: row.selected_agent_id ?? undefined,
          routingDecisionId: row.routing_decision_id ?? undefined,
          assignedByActorId: row.assigned_by_actor_id,
          assignedAt: row.assigned_at
        })
      : undefined;
  }

  isWorkItemEligibleForWorker(
    workItem: WorkItem,
    workerId: string,
    adminApprovalActorId?: string,
    rejectJaceCommanderContract = true
  ): boolean {
    const assignment = this.getWorkItemAssignment(workItem.id);
    if (assignment && assignment.selectedWorkerId !== workerId) return false;
    if (this.getChangeSet(workItem.id)) return false;
    const targetedAgents = (workItem.target.services ?? []).filter((id) => this.getRegistryAgent(id));
    if (targetedAgents.length > 0 && !targetedAgents.includes(workerId)) return false;
    if (
      rejectJaceCommanderContract &&
      workItem.requestedActions.some(
        (action) => (action.params as Record<string, unknown> | undefined)?.contract === "acs.jc.v1"
      )
    )
      return false;
    if (adminApprovalActorId) {
      const mode = this.getExecutionMode().mode;
      if (
        mode !== "admin" &&
        (this.hasGrantedApprovalBy(workItem.id, adminApprovalActorId) ||
          this.hasGrantedExecutionPlanApprovalBy(workItem.id, adminApprovalActorId))
      )
        return false;
    }
    return true;
  }

  private assertAdminApprovalModeFence(workItemId: string, options: ClaimOptions): void {
    const mode = this.getExecutionMode().mode;
    if (options.executionModeFence && mode !== "admin") {
      throw new ControlStackError("execution_mode_fence_mismatch", "admin approval requires canonical admin mode");
    }
    const actor = options.adminApprovalActorId ?? options.executionModeFence?.approvedByActorId;
    if (!actor || mode === "admin") return;
    if (this.hasGrantedApprovalBy(workItemId, actor) || this.hasGrantedExecutionPlanApprovalBy(workItemId, actor)) {
      throw new ControlStackError(
        "execution_mode_fence_mismatch",
        "admin approval cannot be consumed outside admin mode"
      );
    }
  }

  findNextApprovedWorkItemForWorker(workerId: string, adminApprovalActorId?: string): WorkItem | undefined {
    const rows = this.db
      .prepare("SELECT * FROM work_items WHERE status = 'approved' ORDER BY created_at, id")
      .all() as unknown as WorkItemRow[];
    return rows
      .map(rowToWorkItem)
      .find((item) => this.isWorkItemEligibleForWorker(item, workerId, adminApprovalActorId));
  }

  get(id: string): WorkItem | undefined {
    const row = this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(id) as unknown as WorkItemRow | undefined;
    return row ? rowToWorkItem(row) : undefined;
  }

  list(input: unknown = {}): WorkItem[] {
    const filter = listWorkItemsSchema.parse(input);
    // When `limit` is omitted, return the full filtered set (internal callers /
    // digests). Public MCP/HTTP list_work_items always supplies a limit so the
    // hard page-size cap applies on that surface.
    if (filter.limit === undefined) {
      const rows = filter.status
        ? (this.db
            .prepare(`SELECT * FROM work_items WHERE status = ? ORDER BY created_at DESC`)
            .all(filter.status) as unknown as WorkItemRow[])
        : (this.db.prepare(`SELECT * FROM work_items ORDER BY created_at DESC`).all() as unknown as WorkItemRow[]);
      return rows.map(rowToWorkItem);
    }
    const rows = filter.status
      ? (this.db
          .prepare(`SELECT * FROM work_items WHERE status = ? ORDER BY created_at DESC LIMIT ?`)
          .all(filter.status, filter.limit) as unknown as WorkItemRow[])
      : (this.db
          .prepare(`SELECT * FROM work_items ORDER BY created_at DESC LIMIT ?`)
          .all(filter.limit) as unknown as WorkItemRow[]);
    return rows.map(rowToWorkItem);
  }

  listDashboardWorkItems(options: DashboardWorkItemsOptions = {}): DashboardWorkItems {
    const requested = options.finishedLimit ?? DEFAULT_DASHBOARD_FINISHED_LIMIT;
    if (!Number.isInteger(requested) || requested < 0) {
      throw new ControlStackError("invalid_dashboard_query", "finishedLimit must be a non-negative integer");
    }
    const finishedLimit = Math.min(requested, MAX_DASHBOARD_FINISHED_LIMIT);
    const terminal = TERMINAL_WORK_ITEM_STATUSES.map(() => "?").join(", ");
    const active = (
      this.db
        .prepare(`SELECT * FROM work_items WHERE status NOT IN (${terminal}) ORDER BY created_at DESC`)
        .all(...TERMINAL_WORK_ITEM_STATUSES) as unknown as WorkItemRow[]
    ).map(rowToWorkItem);
    const finished = (
      this.db
        .prepare(
          `SELECT * FROM work_items WHERE status IN (${terminal}) ORDER BY updated_at DESC, created_at DESC LIMIT ?`
        )
        .all(...TERMINAL_WORK_ITEM_STATUSES, finishedLimit) as unknown as WorkItemRow[]
    ).map(rowToWorkItem);
    const statusCounts: Record<string, number> = {};
    for (const row of this.db
      .prepare(`SELECT status, COUNT(*) AS count FROM work_items GROUP BY status`)
      .all() as unknown as Array<{ status: string; count: number }>) {
      statusCounts[row.status] = Number(row.count);
    }
    const finishedTotal = TERMINAL_WORK_ITEM_STATUSES.reduce((sum, status) => sum + (statusCounts[status] ?? 0), 0);
    return { active, finished, finishedTotal, finishedLimit, statusCounts };
  }

  createExecutionPlan(input: CreateExecutionPlanInput): ExecutionPlanRecord {
    const parsed = createExecutionPlanInputSchema.parse(input);
    const planHash = executionPlanHash(parsed.definition);
    const now = (parsed.now ?? new Date()).toISOString();

    return this.write(() => {
      const workItem = this.getRequired(parsed.workItemId);
      if (parsed.definition.workItemId !== workItem.id) {
        throw new ControlStackError(
          "execution_plan_work_item_mismatch",
          "execution plan work item does not match the target work item"
        );
      }
      const subjectInputHash = executionPlanSubjectInputHash(workItem);
      if (
        parsed.definition.subjectInputHash !== subjectInputHash ||
        parsed.definition.subjectInputHash !== parsed.definition.subjectInputHash.toLowerCase()
      ) {
        throw new ControlStackError(
          "execution_plan_input_mismatch",
          "execution plan is not bound to the current work item inputs"
        );
      }

      const current = this.db
        .prepare(`SELECT * FROM execution_plan_heads WHERE work_item_id = ?`)
        .get(workItem.id) as unknown as ExecutionPlanHeadRow | undefined;
      if (current?.current_plan_hash === planHash) {
        const existing = this.getExecutionPlan(current.current_plan_id);
        if (!existing) {
          throw new ControlStackError("execution_plan_state_invalid", "current execution plan cannot be resolved");
        }
        return { value: existing, events: [] };
      }
      if (current && parsed.expectedCurrentPlanHash !== current.current_plan_hash) {
        throw new ControlStackError(
          "execution_plan_conflict",
          "current execution plan changed or an expected plan hash was not supplied"
        );
      }
      if (!current && parsed.expectedCurrentPlanHash !== undefined) {
        throw new ControlStackError(
          "execution_plan_conflict",
          "expected execution plan hash was supplied before an initial plan existed"
        );
      }
      const activeAttempt = this.db
        .prepare(
          `SELECT attempt_id FROM execution_attempts
           WHERE work_item_id = ?
             AND status IN ('pending', 'leased', 'running', 'cancellation_requested', 'interrupted')
           LIMIT 1`
        )
        .get(workItem.id) as { attempt_id: string } | undefined;
      if (activeAttempt) {
        throw new ControlStackError("execution_plan_in_use", "execution plan cannot change while an attempt is active");
      }

      const planNumber = (current?.revision ?? 0) + 1;
      const planId = createId("plan");
      this.db
        .prepare(
          `INSERT INTO execution_plans
           (plan_id, work_item_id, plan_number, schema_version, definition_json, plan_hash,
            subject_input_hash, created_by_actor_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          planId,
          workItem.id,
          planNumber,
          parsed.definition.schemaVersion,
          JSON.stringify(parsed.definition),
          planHash,
          subjectInputHash,
          parsed.createdByActorId,
          now
        );

      if (current) {
        const changed = this.db
          .prepare(
            `UPDATE execution_plan_heads
             SET current_plan_id = ?, current_plan_hash = ?, revision = ?, updated_at = ?
             WHERE work_item_id = ? AND current_plan_hash = ? AND revision = ?`
          )
          .run(planId, planHash, planNumber, now, workItem.id, current.current_plan_hash, current.revision);
        if (changed.changes !== 1) {
          throw new ControlStackError("execution_plan_conflict", "current execution plan changed concurrently");
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO execution_plan_heads
             (work_item_id, current_plan_id, current_plan_hash, revision, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(workItem.id, planId, planHash, planNumber, now);
      }

      const record = executionPlanRecordSchema.parse({
        planId,
        workItemId: workItem.id,
        planNumber,
        definition: parsed.definition,
        planHash,
        subjectInputHash,
        createdByActorId: parsed.createdByActorId,
        createdAt: now
      });
      const event = this.appendAuditEvent(
        createEvent(
          "execution_plan.created",
          {
            planId,
            workItemId: workItem.id,
            planNumber,
            planHash,
            subjectInputHash,
            replacedPlanHash: current?.current_plan_hash,
            createdByActorId: parsed.createdByActorId
          },
          {
            "work_item.id": workItem.id,
            "plan.id": planId,
            "plan.hash": planHash,
            "plan.number": String(planNumber),
            "actor.id": parsed.createdByActorId
          }
        )
      );
      return { value: record, events: [event] };
    });
  }

  getExecutionPlan(planId: string): ExecutionPlanRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM execution_plans WHERE plan_id = ?`).get(planId) as unknown as
      ExecutionPlanRow | undefined;
    return row ? rowToExecutionPlan(row) : undefined;
  }

  getCurrentExecutionPlan(workItemId: string): ExecutionPlanRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT plans.*
         FROM execution_plan_heads AS heads
         JOIN execution_plans AS plans ON plans.plan_id = heads.current_plan_id
         WHERE heads.work_item_id = ? AND plans.plan_hash = heads.current_plan_hash`
      )
      .get(workItemId) as unknown as ExecutionPlanRow | undefined;
    return row ? rowToExecutionPlan(row) : undefined;
  }

  /** Bounded projection reads retain canonical head and content integrity checks. */
  listCurrentExecutionPlansForWorkItems(workItemIds: readonly string[]): Map<string, ExecutionPlanRecord> {
    const result = new Map<string, ExecutionPlanRecord>();
    const ids = [...new Set(workItemIds)];
    const batchSize = 500;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT plans.*
           FROM execution_plan_heads AS heads
           JOIN execution_plans AS plans ON plans.plan_id = heads.current_plan_id
           WHERE heads.work_item_id IN (${placeholders}) AND plans.plan_hash = heads.current_plan_hash`
        )
        .all(...batch) as unknown as ExecutionPlanRow[];
      for (const row of rows) {
        const plan = rowToExecutionPlan(row);
        result.set(plan.workItemId, plan);
      }
    }
    return result;
  }

  listExecutionPlans(workItemId: string): ExecutionPlanRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM execution_plans WHERE work_item_id = ? ORDER BY plan_number ASC`)
        .all(workItemId) as unknown as ExecutionPlanRow[]
    ).map(rowToExecutionPlan);
  }

  admitExecutionPlan(input: AdmitExecutionPlanInput, options: PrivilegedTransitionOptions): ExecutionPlanAdmission {
    requirePrivilegedTransition(options, "policy_gate");
    if (options.via !== "policy_gate") {
      throw new ControlStackError("policy_gate_required", "execution plan admission requires the policy gate");
    }
    const parsed = admitExecutionPlanInputSchema.parse(input);
    return this.write(() => {
      const current = this.getCurrentExecutionPlan(parsed.workItemId);
      if (!current || current.planHash !== parsed.planHash) {
        throw new ControlStackError("execution_plan_not_current", "only the current execution plan can be admitted");
      }
      const existing = this.db
        .prepare(
          `SELECT * FROM execution_plan_admissions
           WHERE plan_id = ? AND policy_version = ? AND policy_decision_hash = ?`
        )
        .get(current.planId, parsed.policyVersion, parsed.policyDecisionHash) as unknown as
        ExecutionPlanAdmissionRow | undefined;
      if (existing) {
        return { value: rowToExecutionPlanAdmission(existing), events: [] };
      }

      const admissionId = createId("admission");
      const admittedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO execution_plan_admissions
           (admission_id, work_item_id, plan_id, plan_hash, policy_version, policy_decision_hash,
            requires_approval, admitted_by_actor_id, admitted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          admissionId,
          current.workItemId,
          current.planId,
          current.planHash,
          parsed.policyVersion,
          parsed.policyDecisionHash,
          parsed.requiresApproval ? 1 : 0,
          parsed.admittedByActorId,
          admittedAt
        );
      const admission = executionPlanAdmissionSchema.parse({
        admissionId,
        workItemId: current.workItemId,
        planId: current.planId,
        planHash: current.planHash,
        policyVersion: parsed.policyVersion,
        policyDecisionHash: parsed.policyDecisionHash,
        requiresApproval: parsed.requiresApproval,
        admittedByActorId: parsed.admittedByActorId,
        admittedAt
      });
      const event = this.appendAuditEvent(
        createEvent("execution_plan.admitted", admission, {
          "work_item.id": current.workItemId,
          "plan.id": current.planId,
          "plan.hash": current.planHash,
          "policy.version": parsed.policyVersion,
          "policy.decision_hash": parsed.policyDecisionHash,
          "actor.id": parsed.admittedByActorId
        })
      );
      return { value: admission, events: [event] };
    });
  }

  getExecutionPlanAdmission(admissionId: string): ExecutionPlanAdmission | undefined {
    const row = this.db
      .prepare(`SELECT * FROM execution_plan_admissions WHERE admission_id = ?`)
      .get(admissionId) as unknown as ExecutionPlanAdmissionRow | undefined;
    return row ? rowToExecutionPlanAdmission(row) : undefined;
  }

  grantExecutionPlanApproval(
    input: GrantExecutionPlanApprovalInput,
    options: PrivilegedTransitionOptions
  ): ExecutionPlanApproval {
    requirePrivilegedTransition(options, "grant_execution_plan_approval");
    const parsed = grantExecutionPlanApprovalInputSchema.parse(input);
    return this.write(() => {
      const events: StoredAuditEvent[] = [];
      const current = this.getCurrentExecutionPlan(parsed.workItemId);
      if (!current || current.planHash !== parsed.planHash) {
        throw new ControlStackError("execution_plan_not_current", "only the current execution plan can be approved");
      }

      const createdAt = (parsed.now ?? new Date()).toISOString();
      const existing = this.db
        .prepare(
          `SELECT * FROM execution_plan_approvals
           WHERE work_item_id = ? AND plan_hash = ? AND action_hash = ? AND status = 'granted'`
        )
        .get(parsed.workItemId, parsed.planHash, parsed.actionHash) as unknown as ExecutionPlanApprovalRow | undefined;
      if (existing) {
        if (Date.parse(existing.expires_at) > Date.parse(createdAt)) {
          if (existing.approved_by_actor_id !== "acs:admin" || parsed.approvedByActorId === "acs:admin") {
            return { value: rowToExecutionPlanApproval(existing), events: [] };
          }
          const invalidatedAt = createdAt;
          const invalidated = this.db
            .prepare(
              `UPDATE execution_plan_approvals
               SET status = 'invalidated', invalidated_at = ?, invalidation_reason = 'superseded_by_new_approver'
               WHERE approval_id = ? AND status = 'granted' AND approved_by_actor_id = 'acs:admin'`
            )
            .run(invalidatedAt, existing.approval_id);
          if (invalidated.changes !== 1) {
            throw new ControlStackError(
              "execution_plan_approval_conflict",
              "admin approval changed while replacing it with human approval"
            );
          }
          const invalidatedApproval = rowToExecutionPlanApproval({
            ...existing,
            status: "invalidated",
            invalidated_at: invalidatedAt,
            invalidation_reason: "superseded_by_new_approver"
          });
          const invalidationEvent = this.appendAuditEvent(
            createEvent("execution_plan_approval.invalidated", invalidatedApproval, {
              "work_item.id": parsed.workItemId,
              "plan.id": current.planId,
              "plan.hash": current.planHash,
              "action.hash": parsed.actionHash,
              "actor.id": parsed.approvedByActorId
            })
          );
          events.push(invalidationEvent);
        } else {
          const expired = this.db
            .prepare(
              `UPDATE execution_plan_approvals SET status = 'expired' WHERE approval_id = ? AND status = 'granted' AND expires_at <= ?`
            )
            .run(existing.approval_id, createdAt);
          if (expired.changes !== 1) {
            throw new ControlStackError(
              "execution_plan_approval_conflict",
              "expired approval changed while replacing it"
            );
          }
        }
      }

      const approvalId = createId("plan_approval");
      const expiresAt = new Date(Date.parse(createdAt) + (parsed.expiresInMs ?? 10 * 60 * 1_000)).toISOString();
      const reason = parsed.reason ?? "approved";
      const requestHash = executionPlanApprovalRequestHash({
        workItemId: parsed.workItemId,
        planHash: parsed.planHash,
        actionHash: parsed.actionHash
      });

      this.db
        .prepare(
          `INSERT INTO execution_plan_approvals
           (approval_id, work_item_id, plan_id, plan_hash, action_hash, request_hash,
            approved_by_actor_id, reason, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'granted', ?, ?)`
        )
        .run(
          approvalId,
          parsed.workItemId,
          current.planId,
          parsed.planHash,
          parsed.actionHash,
          requestHash,
          parsed.approvedByActorId,
          reason,
          createdAt,
          expiresAt
        );

      const approval = executionPlanApprovalSchema.parse({
        approvalId,
        workItemId: parsed.workItemId,
        planId: current.planId,
        planHash: parsed.planHash,
        actionHash: parsed.actionHash,
        requestHash,
        approvedByActorId: parsed.approvedByActorId,
        reason,
        status: "granted",
        createdAt,
        expiresAt
      });
      const event = this.appendAuditEvent(
        createEvent("execution_plan_approval.granted", approval, {
          "work_item.id": parsed.workItemId,
          "plan.id": current.planId,
          "plan.hash": parsed.planHash,
          "action.hash": parsed.actionHash,
          "actor.id": parsed.approvedByActorId
        })
      );
      events.push(event);
      return { value: approval, events };
    });
  }

  hasExecutionPlanApproval(workItemId: string, planHash: string, actionHash: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM execution_plan_approvals
         WHERE work_item_id = ? AND plan_hash = ? AND action_hash = ? AND status = 'granted' AND expires_at > ?`
      )
      .get(workItemId, planHash, actionHash, new Date().toISOString());
    return Boolean(row);
  }

  getExecutionPlanApproval(
    workItemId: string,
    planHash: string,
    actionHash: string
  ): ExecutionPlanApproval | undefined {
    const row = this.db
      .prepare(
        // idx_execution_plan_approvals_one_granted allows at most one granted row per key; the
        // ORDER BY keeps the choice deterministic (latest grant wins) should that ever not hold.
        `SELECT * FROM execution_plan_approvals
         WHERE work_item_id = ? AND plan_hash = ? AND action_hash = ? AND status = 'granted' AND expires_at > ?
         ORDER BY created_at DESC, approval_id DESC
         LIMIT 1`
      )
      .get(workItemId, planHash, actionHash, new Date().toISOString()) as unknown as
      ExecutionPlanApprovalRow | undefined;
    return row ? rowToExecutionPlanApproval(row) : undefined;
  }

  getExecutionPlanApprovalById(approvalId: string): ExecutionPlanApproval | undefined {
    const row = this.db
      .prepare(`SELECT * FROM execution_plan_approvals WHERE approval_id = ?`)
      .get(approvalId) as unknown as ExecutionPlanApprovalRow | undefined;
    return row ? rowToExecutionPlanApproval(row) : undefined;
  }

  createAttempt(input: CreateAttemptInput, options: PrivilegedTransitionOptions): ExecutionAttempt {
    requirePrivilegedTransition(options, "create_attempt");
    const parsed = createAttemptInputSchema.parse(input);
    return this.write(() => {
      const current = this.getCurrentExecutionPlan(parsed.workItemId);
      if (!current || current.planHash !== parsed.planHash) {
        throw new ControlStackError("execution_plan_not_current", "attempts must bind to the current execution plan");
      }
      // Every claim path creates its attempt here, so this is the single gate for replacement attempts.
      if (this.retryFence === "enforce") {
        const unproven = this.unprovenExecutionAttemptId(parsed.workItemId);
        if (unproven) throw unprovenExecutionError(unproven);
      }
      const maxAttempt = this.db
        .prepare(`SELECT MAX(attempt_number) AS n FROM execution_attempts WHERE work_item_id = ?`)
        .get(parsed.workItemId) as { n: number | null };
      const attemptNumber = (maxAttempt.n ?? 0) + 1;
      const attemptId = createId("attempt");
      const now = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO execution_attempts
           (attempt_id, work_item_id, plan_id, plan_hash, attempt_number, protocol_version, input_hash,
            status, current_fencing_epoch, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
        )
        .run(
          attemptId,
          parsed.workItemId,
          current.planId,
          parsed.planHash,
          attemptNumber,
          WORKER_PROTOCOL_VERSION,
          parsed.inputHash,
          now,
          now
        );
      const attempt = executionAttemptSchema.parse({
        attemptId,
        workItemId: parsed.workItemId,
        planId: current.planId,
        planHash: parsed.planHash,
        attemptNumber,
        protocolVersion: WORKER_PROTOCOL_VERSION,
        inputHash: parsed.inputHash,
        status: "pending",
        currentFencingEpoch: 0,
        createdAt: now,
        updatedAt: now
      });
      const event = this.appendAuditEvent(
        createEvent("execution_attempt.created", attempt, {
          "work_item.id": parsed.workItemId,
          "plan.hash": parsed.planHash,
          "attempt.id": attemptId
        })
      );
      return { value: attempt, events: [event] };
    });
  }

  transitionAttempt(input: TransitionAttemptInput, options: PrivilegedTransitionOptions): ExecutionAttempt {
    requirePrivilegedTransition(options, "transition_attempt");
    const parsed = transitionAttemptInputSchema.parse(input);
    return this.write(() => {
      const current = this.db
        .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
        .get(parsed.attemptId, parsed.workItemId) as unknown as ExecutionAttemptRow | undefined;
      if (!current) throw new ControlStackError("attempt_not_found", "no such execution attempt");
      if (current.claimed_by_worker_id !== parsed.workerId || current.current_fencing_epoch !== parsed.fencingEpoch) {
        throw new ControlStackError("attempt_transition_fence_stale", "attempt transition fence is stale");
      }
      const now = (parsed.now ?? new Date()).toISOString();
      const nowMsForLease = Date.parse(now);
      const authoritativeLease = this.db
        .prepare(
          `SELECT * FROM attempt_leases
           WHERE attempt_id = ? AND work_item_id = ? AND worker_id = ? AND fencing_epoch = ? AND status = 'active'`
        )
        .get(parsed.attemptId, parsed.workItemId, parsed.workerId, parsed.fencingEpoch) as unknown as
        AttemptLeaseRow | undefined;
      if (!authoritativeLease || Date.parse(authoritativeLease.expires_at) <= nowMsForLease) {
        throw new ControlStackError("attempt_transition_fence_stale", "attempt lease is missing, inactive, or expired");
      }
      const terminal = new Set(["succeeded", "failed", "cancelled", "unknown", "quarantined"]);
      const startedAt = parsed.status === "running" ? (current.started_at ?? now) : current.started_at;
      const terminalAt = terminal.has(parsed.status) ? now : null;
      const outcomeCode = terminal.has(parsed.status) ? (parsed.outcomeCode ?? parsed.status) : null;
      const cancellationRequestedAt = parsed.status === "cancellation_requested" ? now : null;
      const updated = this.db
        .prepare(
          `UPDATE execution_attempts
           SET status = ?, started_at = ?, cancellation_requested_at = ?, terminal_at = ?, outcome_code = ?, updated_at = ?
           WHERE attempt_id = ? AND work_item_id = ? AND claimed_by_worker_id = ? AND current_fencing_epoch = ?`
        )
        .run(
          parsed.status,
          startedAt,
          cancellationRequestedAt,
          terminalAt,
          outcomeCode,
          now,
          parsed.attemptId,
          parsed.workItemId,
          parsed.workerId,
          parsed.fencingEpoch
        );
      if (updated.changes !== 1)
        throw new ControlStackError("attempt_transition_conflict", "attempt changed concurrently");
      const row = this.db
        .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ?`)
        .get(parsed.attemptId) as unknown as ExecutionAttemptRow;
      const attempt = rowToExecutionAttempt(row);
      const event = this.appendAuditEvent(
        createEvent(
          "execution_attempt.transitioned",
          {
            attemptId: parsed.attemptId,
            workItemId: parsed.workItemId,
            workerId: parsed.workerId,
            fencingEpoch: parsed.fencingEpoch,
            status: parsed.status,
            outcomeCode: outcomeCode ?? undefined
          },
          {
            "attempt.id": parsed.attemptId,
            "work_item.id": parsed.workItemId,
            "worker.id": parsed.workerId,
            "attempt.status": parsed.status
          }
        )
      );
      return { value: attempt, events: [event] };
    });
  }

  getAttempt(attemptId: string): ExecutionAttempt | undefined {
    const row = this.db.prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ?`).get(attemptId) as unknown as
      ExecutionAttemptRow | undefined;
    return row ? rowToExecutionAttempt(row) : undefined;
  }

  leaseAttempt(input: IssueLeaseInput, options: PrivilegedTransitionOptions): AttemptLease {
    requirePrivilegedTransition(options, "lease_attempt");
    const parsed = issueLeaseInputSchema.parse(input);
    return this.write(() => {
      const attemptRow = this.db
        .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
        .get(parsed.attemptId, parsed.workItemId) as unknown as ExecutionAttemptRow | undefined;
      if (!attemptRow) {
        throw new ControlStackError("attempt_not_found", "no such execution attempt");
      }
      if (attemptRow.status !== "pending" && attemptRow.status !== "interrupted") {
        throw new ControlStackError("attempt_not_leasable", `attempt status ${attemptRow.status} cannot be leased`);
      }

      const nextEpoch = attemptRow.current_fencing_epoch + 1;
      const now = (parsed.now ?? new Date()).toISOString();
      // Renewal is useless if max equals the initial TTL. Default the ceiling to
      // at least one hour (still capped by issueLeaseInputSchema's 24h max).
      const operationPermit = this.requireActiveChangeSetOperationPermit(
        parsed.workItemId,
        parsed.workerId,
        new Date(now)
      );
      const authorityRemainingMs = operationPermit ? Date.parse(operationPermit.expiresAt) - Date.parse(now) : Infinity;
      const maxTtlMs = Math.min(parsed.maxTtlMs ?? Math.max(parsed.ttlMs, 60 * 60 * 1_000), authorityRemainingMs);
      const maxExpiresAt = new Date(Date.parse(now) + maxTtlMs).toISOString();
      const expiresAt = new Date(Date.parse(now) + Math.min(parsed.ttlMs, maxTtlMs)).toISOString();
      const events: StoredAuditEvent[] = [];

      // One active lease per attempt is a DB invariant. Re-leasing an interrupted
      // attempt must revoke the prior holder first and audit the steal so a stale
      // worker cannot keep submitting under the old fencing epoch.
      const previousActive = this.db
        .prepare(`SELECT * FROM attempt_leases WHERE attempt_id = ? AND status = 'active'`)
        .get(parsed.attemptId) as unknown as AttemptLeaseRow | undefined;
      if (previousActive) {
        if (attemptRow.status !== "interrupted") {
          throw new ControlStackError("attempt_lease_conflict", "attempt already has an active lease");
        }
        const stolen = this.db
          .prepare(
            `UPDATE attempt_leases SET status = 'revoked', closed_at = ?
             WHERE lease_id = ? AND status = 'active'`
          )
          .run(now, previousActive.lease_id);
        if (stolen.changes !== 1) {
          throw new ControlStackError("attempt_lease_conflict", "previous attempt lease changed while stealing");
        }
        this.db
          .prepare(
            `UPDATE leases SET status = 'revoked', closed_at = ?
             WHERE lease_id = ? AND status = 'active'`
          )
          .run(now, previousActive.lease_id);
        events.push(
          this.appendAuditEvent(
            createEvent(
              "attempt_lease.stolen",
              {
                previousLeaseId: previousActive.lease_id,
                previousWorkerId: previousActive.worker_id,
                previousFencingEpoch: previousActive.fencing_epoch,
                attemptId: parsed.attemptId,
                workItemId: parsed.workItemId,
                newWorkerId: parsed.workerId,
                stolenAt: now
              },
              {
                "work_item.id": parsed.workItemId,
                "attempt.id": parsed.attemptId,
                "lease.id": previousActive.lease_id,
                "worker.id": previousActive.worker_id,
                "lease.stolen_by": parsed.workerId
              }
            )
          )
        );
      }

      const updated = this.db
        .prepare(
          `UPDATE execution_attempts
           SET status = 'leased', current_fencing_epoch = ?, claimed_by_worker_id = ?, updated_at = ?
           WHERE attempt_id = ? AND work_item_id = ? AND status = ? AND current_fencing_epoch = ?`
        )
        .run(
          nextEpoch,
          parsed.workerId,
          now,
          parsed.attemptId,
          parsed.workItemId,
          attemptRow.status,
          attemptRow.current_fencing_epoch
        );
      if (updated.changes !== 1) {
        throw new ControlStackError("attempt_conflict", "attempt changed concurrently while leasing");
      }

      const leaseId = createId("lease");
      const tokenHash = hashAttemptLeaseToken(parsed.leaseToken);
      this.db
        .prepare(
          `INSERT INTO attempt_leases
           (lease_id, attempt_id, work_item_id, admission_id, approval_id, worker_id, token_hash, plan_hash,
            input_hash, fencing_epoch, protocol_version, policy_version, policy_decision_hash, issued_at,
            expires_at, max_expires_at, last_renewed_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(
          leaseId,
          parsed.attemptId,
          parsed.workItemId,
          parsed.admissionId,
          parsed.approvalId ?? null,
          parsed.workerId,
          tokenHash,
          attemptRow.plan_hash,
          attemptRow.input_hash,
          nextEpoch,
          WORKER_PROTOCOL_VERSION,
          parsed.policyVersion,
          parsed.policyDecisionHash,
          now,
          expiresAt,
          maxExpiresAt,
          now
        );

      const additionalApprovals = parsed.additionalApprovals ?? [];
      for (const additional of additionalApprovals) {
        this.db
          .prepare(
            `INSERT INTO attempt_lease_approvals
             (lease_id, approval_id, attempt_id, work_item_id, action_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(leaseId, additional.approvalId, parsed.attemptId, parsed.workItemId, additional.actionHash, now);
      }

      const lease = attemptLeaseSchema.parse({
        leaseId,
        attemptId: parsed.attemptId,
        workItemId: parsed.workItemId,
        admissionId: parsed.admissionId,
        ...(parsed.approvalId ? { approvalId: parsed.approvalId } : {}),
        ...(additionalApprovals.length
          ? { additionalApprovalIds: additionalApprovals.map((approval) => approval.approvalId) }
          : {}),
        workerId: parsed.workerId,
        tokenHash,
        planHash: attemptRow.plan_hash,
        inputHash: attemptRow.input_hash,
        fencingEpoch: nextEpoch,
        protocolVersion: WORKER_PROTOCOL_VERSION,
        policyVersion: parsed.policyVersion,
        policyDecisionHash: parsed.policyDecisionHash,
        issuedAt: now,
        expiresAt,
        maxExpiresAt,
        lastRenewedAt: now,
        status: "active"
      });
      events.push(
        this.appendAuditEvent(
          createEvent("attempt_lease.issued", lease, {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "lease.id": leaseId,
            "worker.id": parsed.workerId
          })
        )
      );
      return { value: lease, events };
    });
  }

  renewAttemptLease(input: RenewAttemptLeaseInput): AttemptLease {
    const parsed = renewAttemptLeaseInputSchema.parse(input);
    return this.write(() => {
      const nowDate = parsed.now ?? new Date();
      this.requireActiveChangeSetOperationPermit(parsed.workItemId, parsed.workerId, nowDate);
      const now = nowDate.toISOString();
      const nowMs = Date.parse(now);
      const row = this.db
        .prepare(
          `SELECT * FROM attempt_leases
           WHERE lease_id = ? AND attempt_id = ? AND work_item_id = ? AND status = 'active'`
        )
        .get(parsed.leaseId, parsed.attemptId, parsed.workItemId) as unknown as AttemptLeaseRow | undefined;
      if (!row) {
        throw new ControlStackError("attempt_lease_missing", "active attempt lease is required for renewal");
      }
      if (row.worker_id !== parsed.workerId || row.fencing_epoch !== parsed.fencingEpoch) {
        throw new ControlStackError("attempt_fence_mismatch", "lease renewal fence is stale or mismatched");
      }
      if (row.token_hash !== hashAttemptLeaseToken(parsed.leaseToken)) {
        throw new ControlStackError("worker_lease_mismatch", "lease token does not match the active lease");
      }
      if (Date.parse(row.expires_at) <= nowMs) {
        throw new ControlStackError("worker_lease_expired", "worker lease has expired");
      }

      const maxExpiresMs = Date.parse(row.max_expires_at);
      if (!Number.isFinite(maxExpiresMs)) {
        throw new ControlStackError("lease_state_inconsistent", "lease max expiry is invalid");
      }
      const requestedExpiresMs = nowMs + parsed.ttlMs;
      const nextExpiresMs = Math.min(requestedExpiresMs, maxExpiresMs);
      if (nextExpiresMs <= Date.parse(row.expires_at)) {
        throw new ControlStackError("lease_renewal_exhausted", "lease cannot be renewed beyond its maximum duration");
      }
      const expiresAt = new Date(nextExpiresMs).toISOString();

      const renewed = this.db
        .prepare(
          `UPDATE attempt_leases
           SET expires_at = ?, last_renewed_at = ?
           WHERE lease_id = ? AND status = 'active' AND fencing_epoch = ? AND worker_id = ?
             AND expires_at = ? AND last_renewed_at = ? AND max_expires_at = ?`
        )
        .run(
          expiresAt,
          now,
          parsed.leaseId,
          parsed.fencingEpoch,
          parsed.workerId,
          row.expires_at,
          row.last_renewed_at,
          row.max_expires_at
        );
      if (renewed.changes !== 1) {
        throw new ControlStackError("attempt_lease_conflict", "attempt lease changed while renewing");
      }

      // Keep dual lease projections and the work-item expiry display in lockstep.
      this.db
        .prepare(
          `UPDATE leases SET expires_at = ?
           WHERE lease_id = ? AND status = 'active' AND worker_id = ?`
        )
        .run(expiresAt, parsed.leaseId, parsed.workerId);
      this.db
        .prepare(
          `UPDATE work_items SET lease_expires_at = ?
           WHERE id = ? AND status = 'running' AND worker_id = ?`
        )
        .run(expiresAt, parsed.workItemId, parsed.workerId);

      const lease = rowToAttemptLease({
        ...row,
        expires_at: expiresAt,
        last_renewed_at: now
      });
      const event = this.appendAuditEvent(
        createEvent(
          "attempt_lease.renewed",
          {
            leaseId: lease.leaseId,
            attemptId: lease.attemptId,
            workItemId: lease.workItemId,
            workerId: lease.workerId,
            fencingEpoch: lease.fencingEpoch,
            expiresAt: lease.expiresAt,
            maxExpiresAt: lease.maxExpiresAt,
            lastRenewedAt: lease.lastRenewedAt,
            previousExpiresAt: row.expires_at
          },
          {
            "work_item.id": lease.workItemId,
            "attempt.id": lease.attemptId,
            "lease.id": lease.leaseId,
            "worker.id": lease.workerId
          }
        )
      );
      return { value: lease, events: [event] };
    });
  }

  recordActorRoutingDecision(
    input: RecordActorRoutingDecisionInput,
    options: PrivilegedTransitionOptions
  ): ActorRoutingDecision {
    requirePrivilegedTransition(options, "record_actor_routing_decision");
    const parsed = recordActorRoutingDecisionInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM actor_routing_decisions WHERE idempotency_key = ?`)
        .get(parsed.idempotencyKey) as unknown as RoutingDecisionRow | undefined;
      if (existing) return { value: rowToActorRoutingDecision(existing), events: [] };
      const decisionId = createId("routing");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO actor_routing_decisions
        (decision_id, work_item_id, attempt_id, selected_actor_id, eligible_json, excluded_json, scores_json, idempotency_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          decisionId,
          parsed.workItemId,
          parsed.attemptId ?? null,
          parsed.selectedActorId ?? null,
          JSON.stringify(parsed.eligible),
          JSON.stringify(parsed.excluded),
          JSON.stringify(parsed.scores),
          parsed.idempotencyKey,
          createdAt
        );
      const decision = actorRoutingDecisionSchema.parse({ ...parsed, decisionId, createdAt });
      const event = this.appendAuditEvent(
        createEvent("actor.routing_decision.recorded", decision, {
          "work_item.id": decision.workItemId,
          "routing.decision_id": decisionId,
          "actor.id": decision.selectedActorId ?? "none"
        })
      );
      return { value: decision, events: [event] };
    });
  }

  getActorRoutingDecision(decisionId: string): ActorRoutingDecision | undefined {
    const row = this.db
      .prepare(`SELECT * FROM actor_routing_decisions WHERE decision_id = ?`)
      .get(decisionId) as unknown as RoutingDecisionRow | undefined;
    return row ? rowToActorRoutingDecision(row) : undefined;
  }

  getActorRoutingDecisionForWorkItem(workItemId: string): ActorRoutingDecision | undefined {
    const row = this.db
      .prepare(`SELECT * FROM actor_routing_decisions WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(workItemId) as unknown as RoutingDecisionRow | undefined;
    return row ? rowToActorRoutingDecision(row) : undefined;
  }

  getWorkItemRoutingSnapshot(workItemId: string): WorkItemRoutingSnapshot | undefined {
    const row = this.db.prepare(`SELECT id, status FROM work_items WHERE id = ?`).get(workItemId) as
      { id: string; status: string } | undefined;
    if (!row) return undefined;
    const result = this.db
      .prepare(`SELECT 1 AS present FROM execution_results WHERE work_item_id = ?`)
      .get(workItemId) as { present: number } | undefined;
    const attempt = this.db
      .prepare(
        `SELECT 1 AS present FROM execution_attempts WHERE work_item_id = ? AND status IN ('leased', 'running') LIMIT 1`
      )
      .get(workItemId) as { present: number } | undefined;
    return workItemRoutingSnapshotSchema.parse({
      workItemId: row.id,
      status: row.status,
      hasExecutionResult: result !== undefined,
      activeAttempt: attempt !== undefined || row.status === "running" || row.status === "cancelling"
    });
  }

  recordAuthoritativeRoutingEvidence(
    input: RecordAuthoritativeRoutingEvidenceInput,
    options: PrivilegedTransitionOptions
  ): AuthoritativeRoutingEvidence {
    requirePrivilegedTransition(options, "record_actor_routing_decision");
    const parsed = recordAuthoritativeRoutingEvidenceInputSchema.parse(input);
    return this.write(() => {
      const count = this.db
        .prepare(`SELECT COUNT(*) AS count FROM actor_routing_decisions WHERE work_item_id = ?`)
        .get(parsed.workItemId) as { count: number };
      const idempotencyKey = `route.${parsed.workItemId}.${count.count}`;
      const existing = this.db
        .prepare(`SELECT decision_id FROM actor_routing_decisions WHERE idempotency_key = ?`)
        .get(idempotencyKey) as { decision_id: string } | undefined;
      if (existing) {
        const evidence = this.readAuthoritativeRoutingEvidence(existing.decision_id);
        if (!evidence) {
          throw new ControlStackError(
            "routing_evidence_missing",
            `routing decision ${existing.decision_id} has no authoritative evidence`
          );
        }
        return { value: evidence, events: [] };
      }
      const decisionId = createId("routing");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO actor_routing_decisions
        (decision_id, work_item_id, attempt_id, selected_actor_id, eligible_json, excluded_json, scores_json, idempotency_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          decisionId,
          parsed.workItemId,
          parsed.attemptId ?? null,
          parsed.selectedActorId ?? null,
          JSON.stringify(parsed.eligible),
          JSON.stringify(parsed.excluded),
          JSON.stringify(parsed.scores),
          idempotencyKey,
          createdAt
        );
      this.db
        .prepare(
          `INSERT INTO actor_routing_evidence
          (decision_id, mission_id, operation_id, decision, source, reason_code, fallback_reason, confidence, model, lane,
           router_version, prompt_version, candidate_json, constraints_json, normalized_decision_json, supersedes_decision_id, created_at,
           executor_class, strategy, strategy_source, model_class, parallelism, verification_required, checkpoint_policy,
           retry_policy, reasons_json, deterministic_evidence_json, enrichment_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          decisionId,
          parsed.missionId ?? null,
          parsed.operationId ?? parsed.workItemId,
          parsed.decision,
          parsed.source,
          parsed.reasonCode,
          parsed.fallbackReason ?? null,
          parsed.confidence ?? null,
          parsed.model ?? null,
          parsed.lane ?? null,
          parsed.routerVersion,
          parsed.promptVersion,
          JSON.stringify(parsed.candidates),
          JSON.stringify(parsed.constraints),
          JSON.stringify(parsed.normalizedDecision),
          parsed.supersedesDecisionId ?? null,
          createdAt,
          parsed.enrichment?.executorClass ?? null,
          parsed.enrichment?.strategy ?? null,
          parsed.enrichment?.strategySource ?? null,
          parsed.enrichment?.modelClass ?? null,
          parsed.enrichment?.parallelism ?? null,
          parsed.enrichment === undefined ? null : parsed.enrichment.verificationRequired ? 1 : 0,
          parsed.enrichment?.checkpointPolicy ?? null,
          parsed.enrichment?.retryPolicy ?? null,
          parsed.enrichment ? JSON.stringify(parsed.enrichment.reasons) : null,
          parsed.enrichment ? JSON.stringify(parsed.enrichment.deterministicEvidence) : null,
          parsed.enrichment?.version ?? null
        );
      const evidence = this.readAuthoritativeRoutingEvidence(decisionId);
      if (!evidence) {
        throw new ControlStackError("routing_evidence_missing", `routing evidence ${decisionId} was not stored`);
      }
      const event = this.appendAuditEvent(
        createEvent(
          "actor.routing_decision.recorded",
          {
            decisionId,
            workItemId: parsed.workItemId,
            decision: parsed.decision,
            source: parsed.source,
            reasonCode: parsed.reasonCode,
            fallbackReason: parsed.fallbackReason ?? null,
            selectedActorId: parsed.selectedActorId ?? null,
            model: parsed.model ?? null,
            lane: parsed.lane ?? null,
            confidence: parsed.confidence ?? null,
            routerVersion: parsed.routerVersion,
            promptVersion: parsed.promptVersion,
            executorClass: parsed.enrichment?.executorClass ?? null,
            strategy: parsed.enrichment?.strategy ?? null,
            strategySource: parsed.enrichment?.strategySource ?? null
          },
          {
            "work_item.id": parsed.workItemId,
            "routing.decision_id": decisionId,
            "actor.id": parsed.selectedActorId ?? "none"
          }
        )
      );
      return { value: evidence, events: [event] };
    });
  }

  listAuthoritativeRoutingEvidence(workItemId: string): AuthoritativeRoutingEvidence[] {
    const rows = this.db
      .prepare(
        `SELECT evidence.decision_id AS decision_id FROM actor_routing_evidence AS evidence
         JOIN actor_routing_decisions AS decision ON decision.decision_id = evidence.decision_id
         WHERE decision.work_item_id = ?
         ORDER BY decision.rowid ASC`
      )
      .all(workItemId) as Array<{ decision_id: string }>;
    return rows.map((row) => {
      const evidence = this.readAuthoritativeRoutingEvidence(row.decision_id);
      if (!evidence) {
        throw new ControlStackError("routing_evidence_missing", `routing evidence ${row.decision_id} is incomplete`);
      }
      return evidence;
    });
  }

  getLatestAuthoritativeRoutingEvidence(workItemId: string): AuthoritativeRoutingEvidence | undefined {
    const records = this.listAuthoritativeRoutingEvidence(workItemId);
    return records.at(-1);
  }

  recordRoutingExecutionOutcome(
    input: RecordRoutingExecutionOutcomeInput,
    options: PrivilegedTransitionOptions
  ): RoutingExecutionOutcome {
    requirePrivilegedTransition(options, "record_actor_routing_decision");
    const parsed = recordRoutingExecutionOutcomeInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM routing_execution_outcomes WHERE idempotency_key = ?`)
        .get(parsed.idempotencyKey) as unknown as RoutingOutcomeRow | undefined;
      if (existing) return { value: rowToRoutingExecutionOutcome(existing), events: [] };
      const decision = this.db
        .prepare(`SELECT decision_id FROM actor_routing_decisions WHERE decision_id = ?`)
        .get(parsed.decisionId) as { decision_id: string } | undefined;
      if (!decision) {
        throw new ControlStackError(
          "routing_decision_not_found",
          `routing decision ${parsed.decisionId} does not exist`
        );
      }
      const outcomeId = createId("routcome");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO routing_execution_outcomes
          (outcome_id, decision_id, executor_id, model, latency_ms, success, timed_out, verification_result, tests_result, retry_count, idempotency_key, created_at,
           actual_strategy, tool_calls, model_tokens, cost_micro_usd)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          outcomeId,
          parsed.decisionId,
          parsed.executorId,
          parsed.model ?? null,
          parsed.latencyMs,
          parsed.success ? 1 : 0,
          parsed.timedOut ? 1 : 0,
          parsed.verificationResult ?? null,
          parsed.testsResult ?? null,
          parsed.retryCount,
          parsed.idempotencyKey,
          createdAt,
          parsed.actualStrategy ?? null,
          parsed.toolCalls ?? null,
          parsed.modelTokens ?? null,
          parsed.costMicroUsd ?? null
        );
      const row = this.db.prepare(`SELECT * FROM routing_execution_outcomes WHERE outcome_id = ?`).get(outcomeId) as
        RoutingOutcomeRow | undefined;
      if (!row) {
        throw new ControlStackError("routing_outcome_missing", `routing outcome ${outcomeId} was not stored`);
      }
      const outcome = rowToRoutingExecutionOutcome(row);
      const event = this.appendAuditEvent(
        createEvent("actor.routing_outcome.recorded", outcome, {
          "routing.decision_id": outcome.decisionId,
          "actor.id": outcome.executorId
        })
      );
      return { value: outcome, events: [event] };
    });
  }

  listRoutingExecutionOutcomes(decisionId: string): RoutingExecutionOutcome[] {
    const rows = this.db
      .prepare(`SELECT * FROM routing_execution_outcomes WHERE decision_id = ? ORDER BY created_at ASC`)
      .all(decisionId) as unknown as RoutingOutcomeRow[];
    return rows.map((row) => rowToRoutingExecutionOutcome(row));
  }

  /**
   * Record what the Jev shadow observer would have recommended beside the persisted authoritative decision.
   * ADR 0025: shadow only. The authoritative executor, source and candidate set are read from the persisted
   * evidence, never from the caller, and an out-of-set recommendation is stored as `invalid_recommendation`.
   */
  recordRouteShadowObservation(
    input: RecordRouteShadowObservationInput,
    options: PrivilegedTransitionOptions
  ): RouteShadowObservation {
    requirePrivilegedTransition(options, "record_actor_routing_decision");
    const parsed = recordRouteShadowObservationInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM routing_shadow_observations WHERE decision_id = ? AND source = 'jev'`)
        .get(parsed.decisionId) as unknown as RouteShadowRow | undefined;
      if (existing) return { value: rowToRouteShadowObservation(existing), events: [] };
      const row = this.db
        .prepare(
          `SELECT decision.work_item_id, decision.selected_actor_id, evidence.mission_id, evidence.source, evidence.decision,
                  evidence.candidate_json
           FROM actor_routing_decisions AS decision
           JOIN actor_routing_evidence AS evidence ON evidence.decision_id = decision.decision_id
           WHERE decision.decision_id = ?`
        )
        .get(parsed.decisionId) as
        | {
            work_item_id: string;
            selected_actor_id: string | null;
            mission_id: string | null;
            source: "nimble" | "deterministic_fallback";
            decision: "route" | "fallback" | "reject";
            candidate_json: string;
          }
        | undefined;
      if (!row) {
        throw new ControlStackError(
          "routing_decision_not_found",
          `routing decision ${parsed.decisionId} has no authoritative evidence`
        );
      }
      if (row.decision === "reject") {
        throw new ControlStackError(
          "routing_shadow_not_applicable",
          `routing decision ${parsed.decisionId} did not select an executor`
        );
      }
      const candidates = JSON.parse(row.candidate_json) as string[];
      const recommended = parsed.recommendedExecutorId;
      const status: RouteShadowObservation["status"] =
        recommended !== undefined && !candidates.includes(recommended) ? "invalid_recommendation" : parsed.status;
      const agrees = status === "recommended" ? recommended === row.selected_actor_id : null;
      const observationId = createId("rshadow");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO routing_shadow_observations
          (observation_id, decision_id, work_item_id, mission_id, source, mode, status, recommended_executor_id, confidence,
           model, failure_reason, authoritative_executor_id, authoritative_source, agrees, latency_ms, question_set_version,
           candidate_json, probabilities_json, created_at)
          VALUES (?, ?, ?, ?, 'jev', 'shadow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          observationId,
          parsed.decisionId,
          row.work_item_id,
          row.mission_id,
          status,
          recommended ?? null,
          parsed.confidence ?? null,
          parsed.model ?? null,
          parsed.failureReason ?? null,
          row.selected_actor_id,
          row.source,
          agrees === null ? null : agrees ? 1 : 0,
          parsed.latencyMs ?? null,
          parsed.questionSetVersion ?? null,
          row.candidate_json,
          parsed.probabilities ? JSON.stringify(parsed.probabilities) : null,
          createdAt
        );
      const stored = this.db
        .prepare(`SELECT * FROM routing_shadow_observations WHERE observation_id = ?`)
        .get(observationId) as unknown as RouteShadowRow;
      const event = this.appendAuditEvent(
        createEvent(
          "actor.routing_shadow.recorded",
          {
            observationId,
            decisionId: parsed.decisionId,
            workItemId: row.work_item_id,
            source: "jev",
            mode: "shadow",
            status,
            recommendedExecutorId: recommended ?? null,
            authoritativeExecutorId: row.selected_actor_id,
            agrees
          },
          {
            "work_item.id": row.work_item_id,
            "routing.decision_id": parsed.decisionId,
            "actor.id": row.selected_actor_id ?? "none"
          }
        )
      );
      return { value: rowToRouteShadowObservation(stored), events: [event] };
    });
  }

  listRouteShadowObservations(decisionId: string): RouteShadowObservation[] {
    const rows = this.db
      .prepare(`SELECT * FROM routing_shadow_observations WHERE decision_id = ? ORDER BY created_at ASC`)
      .all(decisionId) as unknown as RouteShadowRow[];
    return rows.map((row) => rowToRouteShadowObservation(row));
  }

  /** Routed decisions joined with enrichment, Jev shadow output and the latest outcome. Read-only. */
  listRoutingComparisons(options: { since?: string; limit?: number } = {}): RoutingComparison[] {
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 10_000);
    const rows = this.db
      .prepare(
        `SELECT * FROM routing_comparison_v WHERE (? IS NULL OR decided_at >= ?) ORDER BY decided_at ASC, decision_id ASC LIMIT ?`
      )
      .all(options.since ?? null, options.since ?? null, limit) as unknown as Array<
      Record<string, string | number | null>
    >;
    return rows.map((row) => {
      const set = <K extends string>(key: K, value: unknown) =>
        value === null || value === undefined ? {} : { [key]: value };
      return routingComparisonSchema.parse({
        decisionId: row.decision_id,
        workItemId: row.work_item_id,
        ...set("missionId", row.mission_id),
        decision: row.decision,
        source: row.source,
        reasonCode: row.reason_code,
        ...set("executorId", row.executor_id),
        ...set("nimbleConfidence", row.nimble_confidence),
        ...set("nimbleModel", row.nimble_model),
        ...set("executorClass", row.executor_class),
        ...set("strategy", row.strategy),
        ...set("strategySource", row.strategy_source),
        ...set("parallelism", row.parallelism),
        ...(row.verification_required === null ? {} : { verificationRequired: row.verification_required === 1 }),
        candidates: JSON.parse(String(row.candidate_json)) as string[],
        excluded: Object.keys(JSON.parse(String(row.excluded_json)) as Record<string, unknown>),
        decidedAt: row.decided_at,
        ...set("jevStatus", row.jev_status),
        ...set("jevRecommended", row.jev_recommended),
        ...set("jevConfidence", row.jev_confidence),
        ...(row.jev_agrees === null ? {} : { jevAgrees: row.jev_agrees === 1 }),
        ...set("jevLatencyMs", row.jev_latency_ms),
        ...set("actualExecutor", row.actual_executor),
        ...set("actualStrategy", row.actual_strategy),
        ...(row.success === null ? {} : { success: row.success === 1 }),
        ...(row.timed_out === null ? {} : { timedOut: row.timed_out === 1 }),
        ...set("verificationResult", row.verification_result),
        ...set("wallMs", row.wall_ms),
        ...set("retryCount", row.retry_count),
        ...set("toolCalls", row.tool_calls),
        ...set("modelTokens", row.model_tokens),
        ...set("costMicroUsd", row.cost_micro_usd)
      });
    });
  }

  private readAuthoritativeRoutingEvidence(decisionId: string): AuthoritativeRoutingEvidence | undefined {
    const row = this.db
      .prepare(
        `SELECT decision.*, evidence.mission_id, evidence.operation_id, evidence.decision, evidence.source,
                evidence.reason_code, evidence.fallback_reason, evidence.confidence, evidence.model, evidence.lane,
                evidence.router_version, evidence.prompt_version, evidence.candidate_json, evidence.constraints_json,
                evidence.normalized_decision_json, evidence.supersedes_decision_id, evidence.executor_class, evidence.strategy,
                evidence.strategy_source, evidence.model_class, evidence.parallelism, evidence.verification_required,
                evidence.checkpoint_policy, evidence.retry_policy, evidence.reasons_json,
                evidence.deterministic_evidence_json, evidence.enrichment_version
         FROM actor_routing_decisions AS decision
         JOIN actor_routing_evidence AS evidence ON evidence.decision_id = decision.decision_id
         WHERE decision.decision_id = ?`
      )
      .get(decisionId) as unknown as AuthoritativeEvidenceRow | undefined;
    return row ? rowToAuthoritativeRoutingEvidence(row) : undefined;
  }

  recordActorReliability(input: RecordActorReliabilityInput, options: PrivilegedTransitionOptions): ActorReliability {
    requirePrivilegedTransition(options, "record_actor_reliability");
    const parsed = recordActorReliabilityInputSchema.parse(input);
    return this.write(() => {
      const now = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO actor_reliability_stats (actor_id, success_count, failure_count, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(actor_id) DO UPDATE SET success_count = success_count + excluded.success_count, failure_count = failure_count + excluded.failure_count, updated_at = excluded.updated_at`
        )
        .run(parsed.actorId, parsed.outcome === "success" ? 1 : 0, parsed.outcome === "failure" ? 1 : 0, now);
      const row = this.db
        .prepare(`SELECT * FROM actor_reliability_stats WHERE actor_id = ?`)
        .get(parsed.actorId) as unknown as ReliabilityRow;
      const reliability = actorReliabilitySchema.parse(rowToActorReliability(row));
      const event = this.appendAuditEvent(
        createEvent("actor.reliability.updated", reliability, { "actor.id": parsed.actorId })
      );
      return { value: reliability, events: [event] };
    });
  }

  getActorReliability(actorId: string): ActorReliability | undefined {
    const row = this.db.prepare(`SELECT * FROM actor_reliability_stats WHERE actor_id = ?`).get(actorId) as unknown as
      ReliabilityRow | undefined;
    return row ? rowToActorReliability(row) : undefined;
  }

  recordValidationRun(input: RecordValidationRunInput, options: PrivilegedTransitionOptions): ValidationRun {
    requirePrivilegedTransition(options, "record_validation_run");
    const parsed = recordValidationRunInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM validation_runs WHERE idempotency_key = ?`)
        .get(parsed.idempotencyKey) as unknown as ValidationRunRow | undefined;
      if (existing) return { value: this.loadValidationRun(existing.run_id), events: [] };
      const runId = createId("validation");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO validation_runs (run_id, attempt_id, work_item_id, passed, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(runId, parsed.attemptId, parsed.workItemId, parsed.passed ? 1 : 0, parsed.idempotencyKey, createdAt);
      for (const check of parsed.checks) {
        this.db
          .prepare(
            `INSERT INTO validation_checks (check_id, run_id, name, passed, detail, stdout, stderr) VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            createId("validation-check"),
            runId,
            check.name,
            check.passed ? 1 : 0,
            check.detail,
            redactedBoundedOutput(check.stdout),
            redactedBoundedOutput(check.stderr)
          );
      }
      const run = this.loadValidationRun(runId);
      const event = this.appendAuditEvent(
        createEvent("validation.run.recorded", run, {
          "validation.run_id": runId,
          "attempt.id": run.attemptId,
          "validation.passed": run.passed
        })
      );
      return { value: run, events: [event] };
    });
  }

  getValidationRun(runId: string): ValidationRun | undefined {
    const row = this.db.prepare(`SELECT * FROM validation_runs WHERE run_id = ?`).get(runId) as unknown as
      ValidationRunRow | undefined;
    return row ? this.loadValidationRun(runId) : undefined;
  }

  getValidationRunForAttempt(attemptId: string): ValidationRun | undefined {
    const row = this.db
      .prepare(`SELECT * FROM validation_runs WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(attemptId) as unknown as ValidationRunRow | undefined;
    return row ? this.loadValidationRun(row.run_id) : undefined;
  }

  private loadValidationRun(runId: string): ValidationRun {
    const row = this.db
      .prepare(`SELECT * FROM validation_runs WHERE run_id = ?`)
      .get(runId) as unknown as ValidationRunRow;
    const checks = this.db
      .prepare(`SELECT * FROM validation_checks WHERE run_id = ? ORDER BY rowid ASC`)
      .all(runId) as unknown as ValidationCheckRow[];
    return validationRunSchema.parse({
      runId: row.run_id,
      attemptId: row.attempt_id,
      workItemId: row.work_item_id,
      passed: row.passed === 1,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      checks: checks.map((check) =>
        validationCheckSchema.parse({
          checkId: check.check_id,
          runId: check.run_id,
          name: check.name,
          passed: check.passed === 1,
          detail: check.detail,
          ...(check.stdout === null ? {} : { stdout: check.stdout }),
          ...(check.stderr === null ? {} : { stderr: check.stderr })
        })
      )
    });
  }

  unprovenExecutionAttemptId(workItemId: string): string | undefined {
    const row = this.db.prepare(UNPROVEN_EXECUTION_SQL).get(workItemId, ...FENCE_HOLDING_ATTEMPT_STATUSES) as
      { attemptId: string } | undefined;
    return row?.attemptId;
  }

  recordExecutionScope(input: RecordExecutionScopeInput, options: PrivilegedTransitionOptions): AttemptExecutionScope {
    requirePrivilegedTransition(options, "record_execution_scope");
    const parsed = recordExecutionScopeInputSchema.parse(input);
    return this.write(() => {
      const attempt = this.getAttemptRowForFence(parsed.attemptId, parsed.workItemId);
      // The scope must be bound to the attempt's latest lease epoch and to that exact lease row.
      if (attempt.current_fencing_epoch !== parsed.fencingEpoch) {
        throw new ControlStackError(
          "execution_scope_binding_mismatch",
          "scope is not bound to the current fencing epoch"
        );
      }
      const lease = this.db
        .prepare(
          `SELECT lease_id FROM attempt_leases WHERE attempt_id = ? AND work_item_id = ? AND lease_id = ? AND fencing_epoch = ?`
        )
        .get(parsed.attemptId, parsed.workItemId, parsed.leaseId, parsed.fencingEpoch);
      if (!lease) {
        throw new ControlStackError("execution_scope_binding_mismatch", "scope lease does not belong to this attempt");
      }
      const existing = this.db
        .prepare(`SELECT * FROM attempt_execution_scopes WHERE attempt_id = ?`)
        .get(parsed.attemptId) as unknown as AttemptExecutionScopeRow | undefined;
      if (existing) {
        if (
          existing.lease_id === parsed.leaseId &&
          existing.fencing_epoch === parsed.fencingEpoch &&
          existing.unit_name === parsed.unitName
        ) {
          return { value: rowToAttemptExecutionScope(existing), events: [] };
        }
        throw new ControlStackError("execution_scope_contradiction", "attempt already has a different execution scope");
      }
      const recordedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO attempt_execution_scopes (attempt_id, work_item_id, lease_id, fencing_epoch, unit_name, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(parsed.attemptId, parsed.workItemId, parsed.leaseId, parsed.fencingEpoch, parsed.unitName, recordedAt);
      const scope = rowToAttemptExecutionScope({
        attempt_id: parsed.attemptId,
        work_item_id: parsed.workItemId,
        lease_id: parsed.leaseId,
        fencing_epoch: parsed.fencingEpoch,
        unit_name: parsed.unitName,
        recorded_at: recordedAt
      });
      const event = this.appendAuditEvent(
        createEvent(
          "attempt_execution_scope.recorded",
          { ...scope },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "lease.id": parsed.leaseId
          }
        )
      );
      return { value: scope, events: [event] };
    });
  }

  recordVerifiedCleanup(
    input: RecordVerifiedCleanupInput,
    options: PrivilegedTransitionOptions
  ): AttemptCleanupEvidence {
    requirePrivilegedTransition(options, "record_verified_cleanup");
    const parsed = recordVerifiedCleanupInputSchema.parse(input);
    return this.write(() => {
      const attempt = this.getAttemptRowForFence(parsed.attemptId, parsed.workItemId);
      // A live attempt is still executing. Its scope cannot be evidenced as cleaned up.
      if ((LIVE_ATTEMPT_STATUSES as readonly string[]).includes(attempt.status)) {
        throw new ControlStackError("attempt_still_live", "a live attempt cannot be evidenced as cleaned up");
      }
      const scope = this.db
        .prepare(`SELECT * FROM attempt_execution_scopes WHERE attempt_id = ?`)
        .get(parsed.attemptId) as unknown as AttemptExecutionScopeRow | undefined;
      if (!scope) {
        throw new ControlStackError("execution_scope_missing", "no execution scope is recorded for this attempt");
      }
      if (
        scope.lease_id !== parsed.leaseId ||
        scope.fencing_epoch !== parsed.fencingEpoch ||
        scope.unit_name !== parsed.unitName
      ) {
        throw new ControlStackError(
          "cleanup_evidence_binding_mismatch",
          "cleanup evidence does not match the recorded attempt, lease, epoch and execution unit"
        );
      }
      const existing = this.db
        .prepare(`SELECT * FROM attempt_cleanup_evidence WHERE attempt_id = ?`)
        .get(parsed.attemptId) as unknown as AttemptCleanupEvidenceRow | undefined;
      if (existing) {
        if (
          existing.evidence_hash === parsed.evidenceHash &&
          existing.effects_disposition === parsed.effectsDisposition &&
          existing.effects_evidence_hash === parsed.effectsEvidenceHash
        ) {
          return { value: rowToAttemptCleanupEvidence(existing), events: [] };
        }
        throw new ControlStackError("cleanup_evidence_contradiction", "attempt already has different cleanup evidence");
      }
      const recordedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO attempt_cleanup_evidence
           (attempt_id, work_item_id, lease_id, fencing_epoch, unit_name, verdict, evidence_hash,
            effects_disposition, effects_evidence_hash, observed_at, recorded_at)
           VALUES (?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.attemptId,
          parsed.workItemId,
          parsed.leaseId,
          parsed.fencingEpoch,
          parsed.unitName,
          parsed.evidenceHash,
          parsed.effectsDisposition,
          parsed.effectsEvidenceHash,
          parsed.observedAt,
          recordedAt
        );
      const evidence = rowToAttemptCleanupEvidence({
        attempt_id: parsed.attemptId,
        work_item_id: parsed.workItemId,
        lease_id: parsed.leaseId,
        fencing_epoch: parsed.fencingEpoch,
        unit_name: parsed.unitName,
        verdict: "verified",
        evidence_hash: parsed.evidenceHash,
        effects_disposition: parsed.effectsDisposition,
        effects_evidence_hash: parsed.effectsEvidenceHash,
        observed_at: parsed.observedAt,
        recorded_at: recordedAt
      });
      const event = this.appendAuditEvent(
        createEvent(
          "attempt_cleanup.verified",
          { ...evidence },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "lease.id": parsed.leaseId
          }
        )
      );
      return { value: evidence, events: [event] };
    });
  }

  private getAttemptRowForFence(attemptId: string, workItemId: string): ExecutionAttemptRow {
    const attempt = this.db
      .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
      .get(attemptId, workItemId) as unknown as ExecutionAttemptRow | undefined;
    if (!attempt) throw new ControlStackError("attempt_not_found", "no such execution attempt");
    return attempt;
  }

  recordRecoveryDecision(input: RecordRecoveryDecisionInput, options: PrivilegedTransitionOptions): RecoveryRecord {
    requirePrivilegedTransition(options, "record_recovery_decision");
    const parsed = recordRecoveryDecisionInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM recovery_records WHERE idempotency_key = ?`)
        .get(parsed.idempotencyKey) as unknown as RecoveryRow | undefined;
      if (existing) {
        if (
          existing.attempt_id !== parsed.attemptId ||
          existing.work_item_id !== parsed.workItemId ||
          existing.decision !== parsed.decision ||
          existing.retry_allowed !== Number(parsed.retryAllowed) ||
          existing.reason !== parsed.reason ||
          (existing.retry_after_ms ?? undefined) !== parsed.retryAfterMs
        )
          throw new ControlStackError(
            "recovery_submission_conflict",
            "recovery key belongs to different evidence or decision"
          );
        return {
          value: this.readVerifiedRecoveryRecord(existing),
          events: []
        };
      }
      const attempt = this.getAttempt(parsed.attemptId);
      if (!attempt || attempt.workItemId !== parsed.workItemId)
        throw new ControlStackError(
          "recovery_attempt_binding_mismatch",
          "recovery attempt belongs to another work item"
        );
      if (parsed.retryAllowed !== (parsed.decision === "retryable"))
        throw new ControlStackError("recovery_decision_mismatch", "retry permission must match the recovery decision");
      if (
        parsed.retryAllowed &&
        (attempt.status !== "pending" ||
          attempt.currentFencingEpoch !== 0 ||
          attempt.startedAt !== undefined ||
          this.getActiveLeaseForAttempt(attempt.attemptId) !== undefined)
      )
        throw new ControlStackError(
          "recovery_execution_uncertain",
          "only an unleased, unstarted attempt can be marked retryable"
        );
      const recordId = createId("recovery");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO recovery_records (record_id, attempt_id, work_item_id, decision, retry_allowed, reason, retry_after_ms, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          recordId,
          parsed.attemptId,
          parsed.workItemId,
          parsed.decision,
          parsed.retryAllowed ? 1 : 0,
          parsed.reason,
          parsed.retryAfterMs ?? null,
          parsed.idempotencyKey,
          createdAt
        );
      const { now: _recoveryClock, ...decision } = parsed;
      void _recoveryClock;
      const record = recoveryRecordSchema.parse({ ...decision, recordId, createdAt });
      const event = this.appendAuditEvent(
        createEvent("attempt.recovery_decision.recorded", record, {
          "attempt.id": record.attemptId,
          "recovery.decision": record.decision
        })
      );
      return { value: record, events: [event] };
    });
  }

  getRecoveryDecisionForAttempt(attemptId: string): RecoveryRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM recovery_records WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(attemptId) as unknown as RecoveryRow | undefined;
    return row ? this.readVerifiedRecoveryRecord(row) : undefined;
  }

  private readVerifiedRecoveryRecord(row: RecoveryRow): RecoveryRecord {
    try {
      const record = recoveryRecordSchema.parse({
        recordId: row.record_id,
        attemptId: row.attempt_id,
        workItemId: row.work_item_id,
        decision: row.decision,
        retryAllowed: row.retry_allowed === 1,
        reason: row.reason,
        ...(row.retry_after_ms === null ? {} : { retryAfterMs: row.retry_after_ms }),
        idempotencyKey: row.idempotency_key,
        createdAt: row.created_at
      });
      const attempt = this.getAttempt(record.attemptId);
      const events = this.db
        .prepare(
          "SELECT id FROM audit_events WHERE name = 'attempt.recovery_decision.recorded' AND json_extract(body, '$.recordId') = ?"
        )
        .all(record.recordId) as { id: string }[];
      if (!attempt || attempt.workItemId !== record.workItemId || events.length !== 1)
        throw new Error("recovery provenance missing");
      const event = readVerifiedChangeSetAuthorityEvent(this.db, events[0]!.id);
      if (strictCanonicalJsonV1(event.body) !== strictCanonicalJsonV1(record))
        throw new Error("recovery evidence changed");
      return record;
    } catch {
      throw new ControlStackError("recovery_integrity_mismatch", "persisted recovery evidence is invalid");
    }
  }

  // === ADR 0015 governance projections ===================================

  recordPlanProposal(input: RecordPlanProposalInput, options: PrivilegedTransitionOptions): PlanProposalProjection {
    requirePrivilegedTransition(options, "record_plan_proposal");
    const parsed = recordPlanProposalInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const existing = this.readPlanProposal(parsed.proposalHash);
      if (existing) return { value: existing, events: [] };
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO plan_proposals (proposal_hash, proposal_id, work_item_id, principal_id, proposal_json, created_at, admitted_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          parsed.proposalHash,
          parsed.proposalId,
          parsed.workItemId,
          parsed.principalId,
          JSON.stringify(parsed.proposal),
          createdAt
        );
      const value = this.readPlanProposal(parsed.proposalHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "advisory.plan_proposal_recorded",
          { proposalHash: parsed.proposalHash, workItemId: parsed.workItemId, principalId: parsed.principalId },
          {
            "work_item.id": parsed.workItemId,
            "advisory.principal_id": parsed.principalId,
            "advisory.proposal_hash": parsed.proposalHash,
            "advisory.role": "ADVISORY_REASONER"
          }
        )
      );
      return { value, events: [event] };
    });
  }

  enableAdvisorBinding(input: EnableAdvisorBindingInput, options: PrivilegedTransitionOptions): AdvisorBinding {
    requirePrivilegedTransition(options, "enable_advisor_binding");
    return this.write(() => {
      if (input.subjectKind === "work_item") {
        this.getRequired(input.subjectId);
      }
      const value = enableAdvisorBinding(this.db, input);
      const event = this.appendAuditEvent(
        createEvent(
          "advisory.advisor_binding_enabled",
          {
            subjectId: value.subjectId,
            missionId: value.missionId,
            subjectKind: value.subjectKind,
            executorModelId: value.executorModelId,
            advisorModelId: value.advisorModelId,
            requireBeforeCompletion: value.requireBeforeCompletion,
            bindingHash: value.bindingHash,
            actorId: options.actorId ?? null
          },
          {
            "work_item.id": value.subjectKind === "work_item" ? value.subjectId : value.missionId,
            ...(options.actorId ? { "actor.id": options.actorId } : {})
          }
        )
      );
      return { value, events: [event] };
    });
  }

  disableAdvisorBinding(missionId: string, subjectId: string, options: PrivilegedTransitionOptions): AdvisorBinding {
    requirePrivilegedTransition(options, "disable_advisor_binding");
    return this.write(() => {
      const value = disableAdvisorBinding(this.db, missionId, subjectId, new Date().toISOString());
      const event = this.appendAuditEvent(
        createEvent(
          "advisory.advisor_binding_disabled",
          { subjectId, missionId, actorId: options.actorId ?? null },
          {
            "work_item.id": value.subjectKind === "work_item" ? subjectId : missionId,
            ...(options.actorId ? { "actor.id": options.actorId } : {})
          }
        )
      );
      return { value, events: [event] };
    });
  }

  getAdvisorBinding(missionId: string, subjectId: string): AdvisorBinding | undefined {
    return readAdvisorBinding(this.db, missionId, subjectId);
  }

  listAdvisorBindings(subjectId: string): AdvisorBinding[] {
    return readAdvisorBindingsForSubject(this.db, subjectId);
  }

  assertAdvisorConsultationLease(input: AdvisorLeaseAssertion): void {
    assertAdvisorConsultationLease(this.db, input);
  }

  recordAdvisorConsultation(
    input: RecordAdvisorConsultationInput,
    options: PrivilegedTransitionOptions
  ): AdvisorConsultationRecord {
    requirePrivilegedTransition(options, "record_advisor_consultation");
    return this.write(() => {
      const value = insertAdvisorConsultation(this.db, input);
      const event = this.appendAuditEvent(
        createEvent("advisory.advisor_consultation_recorded", advisorAuditView(value), {
          "work_item.id": value.subjectKind === "work_item" ? value.subjectId : value.missionId,
          "advisory.disposition": value.disposition,
          "advisory.checkpoint": value.checkpoint
        })
      );
      return { value, events: [event] };
    });
  }

  markPlanProposalAdmitted(proposalHash: string, options: PrivilegedTransitionOptions): PlanProposalProjection {
    requirePrivilegedTransition(options, "admit_plan_proposal");
    return this.write(() => {
      const existing = this.readPlanProposal(proposalHash);
      if (!existing) throw new ControlStackError("plan_proposal_missing", `unknown plan proposal ${proposalHash}`);
      if (existing.admittedAt) return { value: existing, events: [] };
      const admittedAt = new Date().toISOString();
      this.db
        .prepare(`UPDATE plan_proposals SET admitted_at = ? WHERE proposal_hash = ? AND admitted_at IS NULL`)
        .run(admittedAt, proposalHash);
      const value = this.readPlanProposal(proposalHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "advisory.plan_proposal_admitted",
          { proposalHash, workItemId: value.workItemId },
          { "work_item.id": value.workItemId, "advisory.proposal_hash": proposalHash }
        )
      );
      return { value, events: [event] };
    });
  }

  getPlanProposal(proposalHash: string): PlanProposalProjection | undefined {
    return this.readPlanProposal(proposalHash);
  }

  private readPlanProposal(proposalHash: string): PlanProposalProjection | undefined {
    const row = this.db.prepare(`SELECT * FROM plan_proposals WHERE proposal_hash = ?`).get(proposalHash) as
      | {
          proposal_hash: string;
          work_item_id: string;
          principal_id: string;
          proposal_json: string;
          created_at: string;
          admitted_at: string | null;
        }
      | undefined;
    return row
      ? {
          proposalHash: row.proposal_hash,
          workItemId: row.work_item_id,
          principalId: row.principal_id,
          proposal: JSON.parse(row.proposal_json) as Record<string, unknown>,
          createdAt: row.created_at,
          admittedAt: row.admitted_at
        }
      : undefined;
  }

  recordEvidenceManifest(
    input: RecordEvidenceManifestInput,
    options: PrivilegedTransitionOptions
  ): EvidenceManifestProjection {
    requirePrivilegedTransition(options, "record_evidence_manifest");
    const parsed = recordEvidenceManifestInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const attempt = this.db
        .prepare(`SELECT 1 FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
        .get(parsed.attemptId, parsed.workItemId) as unknown;
      if (!attempt) {
        throw new ControlStackError(
          "evidence_manifest_attempt_missing",
          `no attempt ${parsed.attemptId} for work item ${parsed.workItemId}`
        );
      }
      const existing = this.readEvidenceManifest(parsed.manifestHash);
      if (existing) {
        if (JSON.stringify(existing.manifest) !== JSON.stringify(parsed.manifest)) {
          throw new ControlStackError(
            "evidence_manifest_conflict",
            "evidence manifest hash conflict: a different manifest body already exists for this content hash"
          );
        }
        return { value: existing, events: [] };
      }
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO evidence_manifests
           (manifest_hash, attempt_id, work_item_id, admitted_plan_hash, plan_hash, action_hash,
            base_workspace_revision, result_workspace_revision, manifest_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.manifestHash,
          parsed.attemptId,
          parsed.workItemId,
          parsed.admittedPlanHash,
          parsed.planHash,
          parsed.actionHash,
          parsed.baseWorkspaceRevision,
          parsed.resultWorkspaceRevision,
          JSON.stringify(parsed.manifest),
          createdAt
        );
      const value = this.readEvidenceManifest(parsed.manifestHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "evidence.manifest_recorded",
          {
            manifestHash: parsed.manifestHash,
            attemptId: parsed.attemptId,
            workItemId: parsed.workItemId,
            admittedPlanHash: parsed.admittedPlanHash,
            baseWorkspaceRevision: parsed.baseWorkspaceRevision,
            resultWorkspaceRevision: parsed.resultWorkspaceRevision
          },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "evidence.manifest_hash": parsed.manifestHash,
            "evidence.admitted_plan_hash": parsed.admittedPlanHash
          }
        )
      );
      return { value, events: [event] };
    });
  }

  getEvidenceManifest(manifestHash: string): EvidenceManifestProjection | undefined {
    return this.readEvidenceManifest(manifestHash);
  }

  getEvidenceManifestForAttempt(attemptId: string): EvidenceManifestProjection | undefined {
    const row = this.db
      .prepare(`SELECT manifest_hash FROM evidence_manifests WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(attemptId) as { manifest_hash: string } | undefined;
    return row ? this.readEvidenceManifest(row.manifest_hash) : undefined;
  }

  private readEvidenceManifest(manifestHash: string): EvidenceManifestProjection | undefined {
    const row = this.db.prepare(`SELECT * FROM evidence_manifests WHERE manifest_hash = ?`).get(manifestHash) as
      | { manifest_hash: string; attempt_id: string; work_item_id: string; manifest_json: string; created_at: string }
      | undefined;
    return row
      ? {
          manifestHash: row.manifest_hash,
          attemptId: row.attempt_id,
          workItemId: row.work_item_id,
          manifest: JSON.parse(row.manifest_json) as Record<string, unknown>,
          createdAt: row.created_at
        }
      : undefined;
  }

  recordReviewFinding(input: RecordReviewFindingInput, options: PrivilegedTransitionOptions): ReviewFindingProjection {
    requirePrivilegedTransition(options, "record_review_finding");
    const parsed = recordReviewFindingInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      // A review finding is advisory EVIDENCE and MUST reference an existing
      // machine evidence manifest (the DB FK also enforces this).
      if (!this.readEvidenceManifest(parsed.evidenceManifestHash)) {
        throw new ControlStackError(
          "review_finding_evidence_missing",
          `review finding references unknown evidence manifest ${parsed.evidenceManifestHash}`
        );
      }
      const existing = this.readReviewFinding(parsed.findingHash);
      if (existing) return { value: existing, events: [] };
      const createdAt = (parsed.now ?? new Date()).toISOString();
      const verifierEngineId =
        options.verifierEngineId === undefined
          ? null
          : resolveReviewEngineId(options.verifierEngineId, this.reviewerCredentialExists);
      this.db
        .prepare(
          `INSERT INTO review_findings
           (finding_hash, finding_id, work_item_id, attempt_id, reviewer_principal_id, reviewer_provider,
            verifier_engine_id, evidence_manifest_hash, verdict, finding_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.findingHash,
          parsed.findingId,
          parsed.workItemId,
          parsed.attemptId,
          parsed.reviewerPrincipalId,
          parsed.reviewerProvider,
          verifierEngineId,
          parsed.evidenceManifestHash,
          parsed.verdict,
          JSON.stringify(parsed.finding),
          createdAt
        );
      const value = this.readReviewFinding(parsed.findingHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "review.finding_recorded",
          {
            findingHash: parsed.findingHash,
            attemptId: parsed.attemptId,
            workItemId: parsed.workItemId,
            reviewerPrincipalId: parsed.reviewerPrincipalId,
            verifierEngineId,
            verdict: parsed.verdict,
            evidenceManifestHash: parsed.evidenceManifestHash
          },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            ...(options.actorId ? { "actor.id": options.actorId } : {}),
            "review.reviewer_principal_id": parsed.reviewerPrincipalId,
            ...(verifierEngineId ? { "review.verifier_engine_id": verifierEngineId } : {}),
            "review.verdict": parsed.verdict,
            "review.evidence_manifest_hash": parsed.evidenceManifestHash,
            "advisory.role": "ADVISORY_REASONER"
          }
        )
      );
      return { value, events: [event] };
    });
  }

  listReviewFindings(attemptId: string): ReviewFindingProjection[] {
    const rows = this.db
      .prepare(`SELECT finding_hash FROM review_findings WHERE attempt_id = ? ORDER BY created_at ASC`)
      .all(attemptId) as Array<{ finding_hash: string }>;
    return rows.map((r) => this.readReviewFinding(r.finding_hash)!);
  }

  private readReviewFinding(findingHash: string): ReviewFindingProjection | undefined {
    const row = this.db.prepare(`SELECT * FROM review_findings WHERE finding_hash = ?`).get(findingHash) as
      | {
          finding_hash: string;
          attempt_id: string;
          work_item_id: string;
          reviewer_principal_id: string;
          reviewer_provider: string;
          verifier_engine_id: string | null;
          evidence_manifest_hash: string;
          verdict: ReviewFindingProjection["verdict"];
          finding_json: string;
          created_at: string;
        }
      | undefined;
    return row
      ? {
          findingHash: row.finding_hash,
          attemptId: row.attempt_id,
          workItemId: row.work_item_id,
          reviewerPrincipalId: row.reviewer_principal_id,
          reviewerProvider: row.reviewer_provider,
          verifierEngineId: row.verifier_engine_id ?? null,
          evidenceManifestHash: row.evidence_manifest_hash,
          verdict: row.verdict,
          finding: JSON.parse(row.finding_json) as Record<string, unknown>,
          createdAt: row.created_at
        }
      : undefined;
  }

  issueReviewerGrant(input: IssueReviewerGrantInput, options: PrivilegedTransitionOptions): ReviewerGrantProjection {
    requirePrivilegedTransition(options, "issue_reviewer_grant");
    const parsed = issueReviewerGrantInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const existing = this.readReviewerGrant(parsed.grantHash);
      if (existing) return { value: existing, events: [] };
      this.db
        .prepare(
          `INSERT INTO reviewer_grants
           (grant_hash, grant_id, principal_id, work_item_id, plan_id, admitted_plan_hash, attempt_id,
            workspace_id, workspace_revision, status, grant_json, issued_at, expires_at, consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, NULL)`
        )
        .run(
          parsed.grantHash,
          parsed.grantId,
          parsed.principalId,
          parsed.workItemId,
          parsed.planId,
          parsed.admittedPlanHash,
          parsed.attemptId,
          parsed.workspaceId,
          parsed.workspaceRevision,
          JSON.stringify(parsed.grant),
          parsed.issuedAt,
          parsed.expiresAt
        );
      const value = this.readReviewerGrant(parsed.grantHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "reviewer.grant_issued",
          {
            grantHash: parsed.grantHash,
            attemptId: parsed.attemptId,
            workItemId: parsed.workItemId,
            principalId: parsed.principalId,
            workspaceRevision: parsed.workspaceRevision
          },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "reviewer.grant_hash": parsed.grantHash,
            "reviewer.principal_id": parsed.principalId
          }
        )
      );
      return { value, events: [event] };
    });
  }

  consumeReviewerGrant(grantHash: string, options: PrivilegedTransitionOptions): ReviewerGrantProjection {
    requirePrivilegedTransition(options, "consume_reviewer_grant");
    return this.write(() => {
      const existing = this.readReviewerGrant(grantHash);
      if (!existing) throw new ControlStackError("reviewer_grant_missing", `unknown reviewer grant ${grantHash}`);
      if (existing.status === "consumed") return { value: existing, events: [] };
      if (existing.status !== "issued") {
        throw new ControlStackError("reviewer_grant_not_consumable", `reviewer grant is ${existing.status}`);
      }
      const consumedAt = new Date().toISOString();
      const changed = this.db
        .prepare(
          `UPDATE reviewer_grants SET status = 'consumed', consumed_at = ? WHERE grant_hash = ? AND status = 'issued'`
        )
        .run(consumedAt, grantHash);
      if (changed.changes !== 1) throw new ControlStackError("reviewer_grant_consume_conflict", "concurrent consume");
      const value = this.readReviewerGrant(grantHash)!;
      const event = this.appendAuditEvent(
        createEvent(
          "reviewer.grant_consumed",
          { grantHash, attemptId: value.attemptId, workItemId: value.workItemId },
          { "work_item.id": value.workItemId, "attempt.id": value.attemptId, "reviewer.grant_hash": grantHash }
        )
      );
      return { value, events: [event] };
    });
  }

  getReviewerGrant(grantHash: string): ReviewerGrantProjection | undefined {
    return this.readReviewerGrant(grantHash);
  }

  private readReviewerGrant(grantHash: string): ReviewerGrantProjection | undefined {
    const row = this.db.prepare(`SELECT * FROM reviewer_grants WHERE grant_hash = ?`).get(grantHash) as
      | {
          grant_hash: string;
          attempt_id: string;
          work_item_id: string;
          principal_id: string;
          status: ReviewerGrantProjection["status"];
          workspace_revision: string;
          admitted_plan_hash: string;
          grant_json: string;
          issued_at: string;
          expires_at: string;
          consumed_at: string | null;
        }
      | undefined;
    return row
      ? {
          grantHash: row.grant_hash,
          attemptId: row.attempt_id,
          workItemId: row.work_item_id,
          principalId: row.principal_id,
          status: row.status,
          workspaceRevision: row.workspace_revision,
          admittedPlanHash: row.admitted_plan_hash,
          grant: JSON.parse(row.grant_json) as Record<string, unknown>,
          issuedAt: row.issued_at,
          expiresAt: row.expires_at,
          consumedAt: row.consumed_at
        }
      : undefined;
  }

  recordAttemptPhase(input: RecordAttemptPhaseInput, options: PrivilegedTransitionOptions): AttemptPhase {
    requirePrivilegedTransition(options, "record_attempt_phase");
    const parsed = recordAttemptPhaseInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const recordedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO attempt_phases (attempt_id, work_item_id, phase, note, recorded_at) VALUES (?, ?, ?, ?, ?)`
        )
        .run(parsed.attemptId, parsed.workItemId, parsed.phase, parsed.note ?? null, recordedAt);
      // The attempt's current phase is a non-authoritative projection derived
      // from the latest attempt_phases row (getAttemptPhase). The work-item
      // lifecycle and the execution_attempts immutable guard are untouched.
      const event = this.appendAuditEvent(
        createEvent(
          `attempt.phase.${parsed.phase}`,
          { attemptId: parsed.attemptId, workItemId: parsed.workItemId, phase: parsed.phase, note: parsed.note },
          { "work_item.id": parsed.workItemId, "attempt.id": parsed.attemptId, "attempt.phase": parsed.phase }
        )
      );
      return { value: parsed.phase, events: [event] };
    });
  }

  getAttemptPhase(attemptId: string): AttemptPhase | undefined {
    const row = this.db
      .prepare(`SELECT phase FROM attempt_phases WHERE attempt_id = ? ORDER BY id DESC LIMIT 1`)
      .get(attemptId) as { phase: string } | undefined;
    return row ? attemptPhaseSchema.parse(row.phase) : undefined;
  }

  recordVerificationRequirement(
    input: RecordVerificationRequirementInput,
    options: PrivilegedTransitionOptions
  ): VerificationRequirementProjection {
    requirePrivilegedTransition(options, "record_verification_requirement");
    const parsed = recordVerificationRequirementInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const existing = this.getVerificationRequirement(parsed.attemptId);
      if (existing) return { value: existing, events: [] };
      const recordedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO verification_requirements
           (attempt_id, work_item_id, policy_version, reviewers_required, requirement_json, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.attemptId,
          parsed.workItemId,
          parsed.policyVersion,
          parsed.reviewersRequired,
          JSON.stringify(parsed.requirement),
          recordedAt
        );
      const value = this.getVerificationRequirement(parsed.attemptId)!;
      const event = this.appendAuditEvent(
        createEvent(
          "verification.requirement_recorded",
          {
            attemptId: parsed.attemptId,
            workItemId: parsed.workItemId,
            policyVersion: parsed.policyVersion,
            reviewersRequired: parsed.reviewersRequired
          },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "verification.policy_version": parsed.policyVersion,
            "verification.reviewers_required": parsed.reviewersRequired
          }
        )
      );
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: parsed.workItemId,
        kind: "verification.started",
        component: "verification",
        actorId: "acs",
        actorType: "system",
        payload: {
          attempt_id: parsed.attemptId,
          policy_version: parsed.policyVersion,
          reviewers_required: parsed.reviewersRequired,
          mode: parsed.reviewersRequired === 0 ? "automatic" : "independent_review"
        }
      });
      return { value, events: [event] };
    });
  }

  getVerificationRequirement(attemptId: string): VerificationRequirementProjection | undefined {
    const row = this.db.prepare(`SELECT * FROM verification_requirements WHERE attempt_id = ?`).get(attemptId) as
      | {
          attempt_id: string;
          work_item_id: string;
          policy_version: string;
          reviewers_required: number;
          requirement_json: string;
          recorded_at: string;
        }
      | undefined;
    return row
      ? {
          attemptId: row.attempt_id,
          workItemId: row.work_item_id,
          policyVersion: row.policy_version,
          reviewersRequired: row.reviewers_required,
          requirement: JSON.parse(row.requirement_json) as Record<string, unknown>,
          recordedAt: row.recorded_at
        }
      : undefined;
  }

  reviewChangeSetOperation(
    workItemId: string,
    input: ChangeSetReviewInput,
    options: PrivilegedTransitionOptions
  ): ReviewFindingProjection {
    requirePrivilegedTransition(options, "review_change_set_operation");
    const parsed = changeSetReviewBodySchema.parse(input);
    return this.write(() => {
      const attempt = this.getAttempt(parsed.attemptId);
      const permitRow = this.db
        .prepare("SELECT permit_id FROM change_set_operation_permits WHERE execution_work_item_id = ?")
        .get(workItemId) as { permit_id: string } | undefined;
      const permit = permitRow ? this.getChangeSetOperationPermit(permitRow.permit_id) : undefined;
      if (!attempt || attempt.workItemId !== workItemId || attempt.status !== "succeeded" || !permit)
        throw new ControlStackError(
          "change_set_review_result_missing",
          "review requires a durably observed successful result"
        );
      if (!options.actorId || [permit.executingActorId, attempt.claimedByWorkerId].includes(options.actorId))
        throw new ControlStackError(
          "change_set_review_self_approval",
          "executor cannot independently review its own work"
        );
      // Reconstruct accepted result and lease integrity before trusting evidence.
      const progress = this.getChangeSetProgress(permit.missionId, permit.manifestHash);
      const operation = progress.operations.find((op) => op.operationId === permit.operationId)!;
      if (!["awaiting_verification", "succeeded", "blocked"].includes(operation.status))
        throw new ControlStackError("change_set_review_result_missing", "operation is not ready for review");
      const evidence = this.getEvidenceManifest(parsed.evidenceManifestHash);
      if (
        !evidence ||
        evidence.attemptId !== attempt.attemptId ||
        evidence.workItemId !== workItemId ||
        evidence.manifest.permitHash !== permit.permitHash ||
        evidence.manifest.manifestHash !== permit.manifestHash ||
        this.getEvidenceManifestForAttempt(attempt.attemptId)?.manifestHash !== parsed.evidenceManifestHash
      )
        throw new ControlStackError(
          "change_set_review_evidence_mismatch",
          "review evidence does not belong to this result"
        );
      assertChangeSetEvidenceAudit(this.db, evidence);
      const finding = {
        schemaVersion: "acs.change-set.review.v1",
        workItemId,
        attemptId: attempt.attemptId,
        evidenceManifestHash: parsed.evidenceManifestHash,
        reviewerPrincipalId: options.actorId,
        verdict: parsed.verdict,
        reason: parsed.reason
      };
      const existing = this.listReviewFindings(attempt.attemptId).find(
        (review) =>
          review.finding.schemaVersion === "acs.change-set.review.v1" && review.reviewerPrincipalId === options.actorId
      );
      if (existing) {
        if (!sameReview(existing.finding, finding))
          throw new ControlStackError(
            "change_set_review_replay_conflict",
            "reviewer already recorded a different decision"
          );
        return { value: existing, events: [] };
      }
      if (this.getVerificationDecision(attempt.attemptId))
        throw new ControlStackError("change_set_review_closed", "verification decision is immutable");
      const findingHash = changeSetReviewHash(finding);
      const review = this.recordReviewFinding(
        {
          findingHash,
          findingId: findingHash,
          workItemId,
          attemptId: attempt.attemptId,
          reviewerPrincipalId: options.actorId,
          reviewerProvider: "acs-authenticated",
          evidenceManifestHash: parsed.evidenceManifestHash,
          verdict: parsed.verdict,
          finding
        },
        options
      );
      const required = changeSetOperationVerification(this.getChangeSet(permit.missionId)!, permit.operationId)!;
      const hashes = verifyChangeSetReviews(
        this.db,
        this,
        attempt.attemptId,
        parsed.evidenceManifestHash,
        required.reviewersRequired,
        [permit.executingActorId, attempt.claimedByWorkerId ?? ""]
      );
      if (parsed.verdict !== "PASS" || hashes.length >= required.reviewersRequired)
        this.recordVerificationDecision(
          {
            attemptId: attempt.attemptId,
            workItemId,
            outcome: parsed.verdict === "PASS" ? "attempt_accepted" : "attempt_rejected",
            evidenceManifestHash: parsed.evidenceManifestHash,
            reviewFindingHashes: parsed.verdict === "PASS" ? hashes : [findingHash],
            verificationPolicyVersion: CHANGE_SET_VERIFICATION_POLICY
          },
          { via: "policy_gate" }
        );
      return { value: review, events: [] };
    });
  }

  recordVerificationDecision(
    input: RecordVerificationDecisionInput,
    options: PrivilegedTransitionOptions
  ): VerificationDecisionProjection {
    requirePrivilegedTransition(options, "record_verification_decision");
    const parsed = recordVerificationDecisionInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      if (!this.readEvidenceManifest(parsed.evidenceManifestHash)) {
        throw new ControlStackError(
          "verification_decision_evidence_missing",
          `verification decision references unknown evidence manifest ${parsed.evidenceManifestHash}`
        );
      }
      if (parsed.verificationPolicyVersion === CHANGE_SET_VERIFICATION_POLICY) {
        const evidence = this.getEvidenceManifest(parsed.evidenceManifestHash)!;
        const permitRow = this.db
          .prepare("SELECT permit_id FROM change_set_operation_permits WHERE execution_work_item_id = ?")
          .get(parsed.workItemId) as { permit_id: string } | undefined;
        const permit = permitRow ? this.getChangeSetOperationPermit(permitRow.permit_id) : undefined;
        const attempt = this.getAttempt(parsed.attemptId);
        if (
          !permit ||
          !attempt ||
          attempt.status !== "succeeded" ||
          evidence.attemptId !== parsed.attemptId ||
          evidence.workItemId !== parsed.workItemId ||
          this.getVerificationDecision(parsed.attemptId)
        )
          throw new ControlStackError(
            "change_set_verification_binding_mismatch",
            "verification requires an observed result and immutable decision"
          );
        this.getChangeSetProgress(permit.missionId, permit.manifestHash);
        assertChangeSetEvidenceAudit(this.db, evidence);
        const required = changeSetOperationVerification(this.getChangeSet(permit.missionId)!, permit.operationId)!;
        if (parsed.outcome === "attempt_accepted") {
          const hashes = verifyChangeSetReviews(
            this.db,
            this,
            parsed.attemptId,
            parsed.evidenceManifestHash,
            required.reviewersRequired,
            [permit.executingActorId, attempt.claimedByWorkerId ?? ""]
          );
          if (
            hashes.length < required.reviewersRequired ||
            !sameReview([...hashes].sort(), [...parsed.reviewFindingHashes].sort())
          )
            throw new ControlStackError(
              "change_set_verification_review_missing",
              "authentic independent reviews required"
            );
        }
      }
      const decidedAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO verification_decisions
           (attempt_id, work_item_id, outcome, evidence_manifest_hash, review_finding_hashes_json,
            verification_policy_version, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.attemptId,
          parsed.workItemId,
          parsed.outcome,
          parsed.evidenceManifestHash,
          JSON.stringify(parsed.reviewFindingHashes),
          parsed.verificationPolicyVersion,
          decidedAt
        );
      const value: VerificationDecisionProjection = {
        attemptId: parsed.attemptId,
        workItemId: parsed.workItemId,
        outcome: parsed.outcome,
        evidenceManifestHash: parsed.evidenceManifestHash,
        reviewFindingHashes: parsed.reviewFindingHashes,
        verificationPolicyVersion: parsed.verificationPolicyVersion,
        decidedAt
      };
      const event = this.appendAuditEvent(
        createEvent(
          "verification.decision",
          { ...value },
          {
            "work_item.id": parsed.workItemId,
            "attempt.id": parsed.attemptId,
            "verification.outcome": parsed.outcome,
            "verification.evidence_manifest_hash": parsed.evidenceManifestHash
          }
        )
      );
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: parsed.workItemId,
        kind: "verification.finished",
        component: "verification",
        actorId: "acs",
        actorType: "system",
        payload: {
          attempt_id: parsed.attemptId,
          outcome: parsed.outcome,
          accepted: parsed.outcome === "attempt_accepted",
          evidence_manifest_hash: parsed.evidenceManifestHash,
          review_finding_count: parsed.reviewFindingHashes.length,
          policy_version: parsed.verificationPolicyVersion
        }
      });
      return { value, events: [event] };
    });
  }

  getVerificationDecision(attemptId: string): VerificationDecisionProjection | undefined {
    const row = this.db
      .prepare(`SELECT * FROM verification_decisions WHERE attempt_id = ? ORDER BY id DESC LIMIT 1`)
      .get(attemptId) as
      | {
          attempt_id: string;
          work_item_id: string;
          outcome: VerificationDecisionProjection["outcome"];
          evidence_manifest_hash: string;
          review_finding_hashes_json: string;
          verification_policy_version: string;
          decided_at: string;
        }
      | undefined;
    return row
      ? {
          attemptId: row.attempt_id,
          workItemId: row.work_item_id,
          outcome: row.outcome,
          evidenceManifestHash: row.evidence_manifest_hash,
          reviewFindingHashes: JSON.parse(row.review_finding_hashes_json) as string[],
          verificationPolicyVersion: row.verification_policy_version,
          decidedAt: row.decided_at
        }
      : undefined;
  }

  isVerificationSatisfiedForAttempt(attemptId: string): { satisfied: boolean; reason: string } {
    const attempt = this.getAttempt(attemptId);
    const permitRow = attempt
      ? (this.db
          .prepare("SELECT permit_id FROM change_set_operation_permits WHERE execution_work_item_id = ?")
          .get(attempt.workItemId) as { permit_id: string } | undefined)
      : undefined;
    if (permitRow) {
      const permit = this.getChangeSetOperationPermit(permitRow.permit_id)!;
      const progress = this.getChangeSetProgress(permit.missionId, permit.manifestHash);
      const operation = progress.operations.find((entry) => entry.operationId === permit.operationId)!;
      return {
        satisfied: operation.status === "succeeded",
        reason:
          operation.status === "succeeded"
            ? "canonical evidence and independent reviews verified"
            : "Change Set completion verification pending"
      };
    }
    const requirement = this.db
      .prepare(`SELECT reviewers_required FROM verification_requirements WHERE attempt_id = ?`)
      .get(attemptId) as { reviewers_required: number } | undefined;
    if (!requirement) {
      return { satisfied: true, reason: "no verification requirement for this attempt" };
    }
    const accepted = this.db
      .prepare(`SELECT 1 FROM verification_decisions WHERE attempt_id = ? AND outcome = 'attempt_accepted' LIMIT 1`)
      .get(attemptId) as unknown;
    return accepted
      ? { satisfied: true, reason: "attempt_accepted verification decision on record" }
      : { satisfied: false, reason: "verification requirement without an attempt_accepted decision" };
  }

  recordPublication(input: RecordPublicationInput, options: PrivilegedTransitionOptions): PublicationRecord {
    requirePrivilegedTransition(options, "record_publication");
    const parsed = recordPublicationInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM publication_records WHERE idempotency_key = ?`)
        .get(parsed.idempotencyKey) as unknown as PublicationRow | undefined;
      if (existing)
        return {
          value: publicationRecordSchema.parse({
            publicationId: existing.publication_id,
            workItemId: existing.work_item_id,
            attemptId: existing.attempt_id,
            branch: existing.branch,
            commitSha: existing.commit_sha,
            pullRequestUrl: existing.pull_request_url,
            idempotencyKey: existing.idempotency_key,
            createdAt: existing.created_at
          }),
          events: []
        };
      const publicationId = createId("publication");
      const createdAt = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO publication_records (publication_id, work_item_id, attempt_id, branch, commit_sha, pull_request_url, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          publicationId,
          parsed.workItemId,
          parsed.attemptId,
          parsed.branch,
          parsed.commitSha,
          parsed.pullRequestUrl,
          parsed.idempotencyKey,
          createdAt
        );
      const record = publicationRecordSchema.parse({ ...parsed, publicationId, createdAt });
      const event = this.appendAuditEvent(
        createEvent("publication.recorded", record, {
          "work_item.id": record.workItemId,
          "attempt.id": record.attemptId,
          "publication.id": record.publicationId
        })
      );
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: record.workItemId,
        kind: "promotion.completed",
        component: "publication",
        actorId: options.actorId ?? "acs",
        actorType: "system",
        payload: {
          attempt_id: record.attemptId,
          publication_id: record.publicationId,
          commit_sha: record.commitSha,
          transport: "pull_request"
        }
      });
      return { value: record, events: [event] };
    });
  }

  recordPublicationBlocked(
    input: RecordPublicationBlockedInput,
    options: PrivilegedTransitionOptions
  ): PublicationBlockedRecord {
    requirePrivilegedTransition(options, "record_publication_blocked");
    const parsed = recordPublicationBlockedInputSchema.parse(input);
    return this.write(() => {
      this.getRequired(parsed.workItemId);
      const attempt = this.getAttempt(parsed.attemptId);
      if (!attempt || attempt.workItemId !== parsed.workItemId) {
        throw new ControlStackError(
          "publication_block_attempt_mismatch",
          "promotion block must reference an attempt owned by the work item"
        );
      }

      const record: PublicationBlockedRecord = {
        workItemId: parsed.workItemId,
        attemptId: parsed.attemptId,
        stage: parsed.stage,
        reasonCode: parsed.reasonCode,
        externalState: parsed.externalState,
        recordedAt: (parsed.now ?? new Date()).toISOString()
      };
      const event = this.appendAuditEvent(
        createEvent(
          "publication.blocked",
          { ...record },
          {
            "work_item.id": record.workItemId,
            "attempt.id": record.attemptId,
            "publication.stage": record.stage,
            "publication.reason_code": record.reasonCode,
            "publication.external_state": record.externalState
          }
        )
      );
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: record.workItemId,
        kind: "promotion.blocked",
        component: "publication",
        actorId: options.actorId ?? "acs",
        actorType: "system",
        payload: {
          attempt_id: record.attemptId,
          stage: record.stage,
          reason_code: record.reasonCode,
          external_state: record.externalState
        }
      });
      return { value: record, events: [event] };
    });
  }

  getPublicationByIdempotency(idempotencyKey: string): PublicationRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM publication_records WHERE idempotency_key = ?`)
      .get(idempotencyKey) as unknown as PublicationRow | undefined;
    return row
      ? publicationRecordSchema.parse({
          publicationId: row.publication_id,
          workItemId: row.work_item_id,
          attemptId: row.attempt_id,
          branch: row.branch,
          commitSha: row.commit_sha,
          pullRequestUrl: row.pull_request_url,
          idempotencyKey: row.idempotency_key,
          createdAt: row.created_at
        })
      : undefined;
  }

  listPublications(workItemId?: string): PublicationRecord[] {
    const rows = (workItemId
      ? this.db
          .prepare(`SELECT * FROM publication_records WHERE work_item_id = ? ORDER BY created_at DESC`)
          .all(workItemId)
      : this.db
          .prepare(`SELECT * FROM publication_records ORDER BY created_at DESC`)
          .all()) as unknown as PublicationRow[];
    return rows.map((row) =>
      publicationRecordSchema.parse({
        publicationId: row.publication_id,
        workItemId: row.work_item_id,
        attemptId: row.attempt_id,
        branch: row.branch,
        commitSha: row.commit_sha,
        pullRequestUrl: row.pull_request_url,
        idempotencyKey: row.idempotency_key,
        createdAt: row.created_at
      })
    );
  }

  getActiveLeaseForAttempt(attemptId: string): AttemptLease | undefined {
    const row = this.db
      .prepare(`SELECT * FROM attempt_leases WHERE attempt_id = ? ORDER BY issued_at DESC LIMIT 1`)
      .get(attemptId) as unknown as AttemptLeaseRow | undefined;
    return row ? rowToAttemptLease(row) : undefined;
  }

  recordWorkspaceAllocation(
    input: RecordWorkspaceAllocationInput,
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation {
    requirePrivilegedTransition(options, "record_workspace_allocation");
    const parsed = recordWorkspaceAllocationInputSchema.parse(input);
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ?`)
        .get(parsed.allocationId) as unknown as WorkspaceAllocationRow | undefined;
      if (existing) {
        if (existing.work_item_id !== parsed.workItemId || existing.host_path !== parsed.hostPath) {
          throw new ControlStackError(
            "workspace_allocation_conflict",
            "allocation id already recorded with a different binding"
          );
        }
        return { value: rowToWorkspaceAllocation(existing), events: [] };
      }

      const attemptId = parsed.attemptId ?? parsed.workItemId;
      const leaseId = parsed.leaseId ?? parsed.workItemId;
      const workerId = parsed.workerId ?? "legacy";
      const fencingEpoch = parsed.fencingEpoch ?? 0;
      const hasAttemptAuthority =
        parsed.attemptId !== undefined ||
        parsed.leaseId !== undefined ||
        parsed.workerId !== undefined ||
        parsed.fencingEpoch !== undefined;
      const isLegacyAuthority =
        attemptId === parsed.workItemId && leaseId === parsed.workItemId && workerId === "legacy" && fencingEpoch === 0;
      if (hasAttemptAuthority && !isLegacyAuthority) {
        if (!parsed.attemptId || !parsed.leaseId || !parsed.workerId || parsed.fencingEpoch === undefined) {
          throw new ControlStackError(
            "workspace_allocation_authority_invalid",
            "attempt-scoped workspace allocation requires the complete lease authority tuple"
          );
        }
        const nowMs = Date.parse((parsed.now ?? new Date()).toISOString());
        const authoritativeLease = this.db
          .prepare(
            `SELECT * FROM attempt_leases WHERE attempt_id = ? AND work_item_id = ? AND lease_id = ? AND worker_id = ? AND fencing_epoch = ? AND status = 'active'`
          )
          .get(parsed.attemptId, parsed.workItemId, parsed.leaseId, parsed.workerId, parsed.fencingEpoch) as unknown as
          AttemptLeaseRow | undefined;
        const authoritativeAttempt = this.db
          .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
          .get(parsed.attemptId, parsed.workItemId) as unknown as ExecutionAttemptRow | undefined;
        if (
          !authoritativeLease ||
          Date.parse(authoritativeLease.expires_at) <= nowMs ||
          !authoritativeAttempt ||
          authoritativeAttempt.claimed_by_worker_id !== parsed.workerId ||
          authoritativeAttempt.current_fencing_epoch !== parsed.fencingEpoch ||
          (authoritativeAttempt.status !== "leased" && authoritativeAttempt.status !== "running")
        ) {
          throw new ControlStackError(
            "workspace_allocation_authority_invalid",
            "workspace allocation authority is stale, expired, or mismatched"
          );
        }
      }
      const activeForAttempt = this.db
        .prepare(`SELECT allocation_id FROM workspace_allocations WHERE attempt_id = ? AND status <> 'torn_down'`)
        .get(attemptId) as { allocation_id: string } | undefined;
      if (activeForAttempt) {
        throw new ControlStackError(
          "workspace_allocation_conflict",
          `attempt ${attemptId} already has an allocation (${activeForAttempt.allocation_id})`
        );
      }

      const now = (parsed.now ?? new Date()).toISOString();
      this.db
        .prepare(
          `INSERT INTO workspace_allocations
             (allocation_id, work_item_id, attempt_id, lease_id, worker_id, fencing_epoch,
              host_path, branch, base_ref, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
        )
        .run(
          parsed.allocationId,
          parsed.workItemId,
          attemptId,
          leaseId,
          workerId,
          fencingEpoch,
          parsed.hostPath,
          parsed.branch,
          parsed.baseRef,
          now
        );

      const allocation = workspaceAllocationSchema.parse({
        allocationId: parsed.allocationId,
        workItemId: parsed.workItemId,
        attemptId,
        leaseId,
        workerId,
        fencingEpoch,
        hostPath: parsed.hostPath,
        branch: parsed.branch,
        baseRef: parsed.baseRef,
        status: "active",
        createdAt: now,
        cleanupAttempts: 0
      });
      const event = this.appendAuditEvent(
        createEvent("workspace_allocation.recorded", allocation, {
          "work_item.id": parsed.workItemId,
          "workspace.allocation_id": parsed.allocationId
        })
      );
      return { value: allocation, events: [event] };
    });
  }

  getWorkspaceAllocation(allocationId: string): WorkspaceAllocation | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ?`)
      .get(allocationId) as unknown as WorkspaceAllocationRow | undefined;
    return row ? rowToWorkspaceAllocation(row) : undefined;
  }

  getActiveWorkspaceAllocationForWorkItem(workItemId: string): WorkspaceAllocation | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE work_item_id = ? AND status <> 'torn_down'`)
      .get(workItemId) as unknown as WorkspaceAllocationRow | undefined;
    return row ? rowToWorkspaceAllocation(row) : undefined;
  }

  getActiveWorkspaceAllocationForAttempt(attemptId: string): WorkspaceAllocation | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE attempt_id = ? AND status <> 'torn_down'`)
      .get(attemptId) as unknown as WorkspaceAllocationRow | undefined;
    return row ? rowToWorkspaceAllocation(row) : undefined;
  }

  getWorkspaceAllocationByHostPath(hostPath: string): WorkspaceAllocation | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE host_path = ? AND status <> 'torn_down'`)
      .get(hostPath) as unknown as WorkspaceAllocationRow | undefined;
    return row ? rowToWorkspaceAllocation(row) : undefined;
  }

  closeWorkspaceAllocation(allocationId: string, options: PrivilegedTransitionOptions): WorkspaceAllocation {
    requirePrivilegedTransition(options, "close_workspace_allocation");
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ?`)
        .get(allocationId) as unknown as WorkspaceAllocationRow | undefined;
      if (!existing) {
        throw new ControlStackError("workspace_allocation_not_found", "no such workspace allocation");
      }
      if (existing.status === "torn_down") {
        return { value: rowToWorkspaceAllocation(existing), events: [] };
      }

      const now = new Date().toISOString();
      const updated = this.db
        .prepare(
          `UPDATE workspace_allocations SET status = 'torn_down', torn_down_at = ?
           WHERE allocation_id = ? AND status IN ('active', 'cleanup_requested', 'cleanup_failed')`
        )
        .run(now, allocationId);
      if (updated.changes !== 1) {
        throw new ControlStackError("workspace_allocation_conflict", "allocation changed concurrently while closing");
      }

      const allocation = rowToWorkspaceAllocation({ ...existing, status: "torn_down", torn_down_at: now });
      const event = this.appendAuditEvent(
        createEvent("workspace_allocation.torn_down", allocation, {
          "work_item.id": existing.work_item_id,
          "workspace.allocation_id": allocationId
        })
      );
      return { value: allocation, events: [event] };
    });
  }

  claimSchedulerFiring(input: ClaimSchedulerFiringInput, options: PrivilegedTransitionOptions): SchedulerFiringClaim {
    requirePrivilegedTransition(options, "claim_scheduler_firing");
    const parsed = claimSchedulerFiringInputSchema.parse(input);
    const staleClaimMs = parsed.staleClaimMs ?? 5 * 60 * 1_000;
    const now = parsed.now ?? new Date();
    const nowIso = now.toISOString();
    const scheduledFiringTimeIso = parsed.scheduledFiringTime.toISOString();

    return this.write<SchedulerFiringClaim>(() => {
      const existing = this.db
        .prepare(`SELECT * FROM scheduler_firings WHERE schedule_id = ? AND scheduled_firing_time = ?`)
        .get(parsed.scheduleId, scheduledFiringTimeIso) as unknown as SchedulerFiringRow | undefined;

      if (!existing) {
        const firingId = createId("firing");
        this.db
          .prepare(
            `INSERT INTO scheduler_firings
             (firing_id, schedule_id, scheduled_firing_time, idempotency_key, status, claimed_at)
             VALUES (?, ?, ?, ?, 'claimed', ?)`
          )
          .run(firingId, parsed.scheduleId, scheduledFiringTimeIso, parsed.idempotencyKey, nowIso);
        const firing = rowToSchedulerFiring({
          firing_id: firingId,
          schedule_id: parsed.scheduleId,
          scheduled_firing_time: scheduledFiringTimeIso,
          idempotency_key: parsed.idempotencyKey,
          status: "claimed",
          work_item_id: null,
          claimed_at: nowIso,
          completed_at: null
        });
        const event = this.appendAuditEvent(
          createEvent("scheduler_firing.claimed", firing, {
            "schedule.id": parsed.scheduleId,
            "firing.id": firingId
          })
        );
        return { value: { firing, owned: true }, events: [event] };
      }

      if (existing.status !== "claimed") {
        return { value: { firing: rowToSchedulerFiring(existing), owned: false }, events: [] };
      }

      const claimedAtMs = Date.parse(existing.claimed_at);
      const isStale = now.getTime() - claimedAtMs > staleClaimMs;
      if (!isStale) {
        return { value: { firing: rowToSchedulerFiring(existing), owned: false }, events: [] };
      }

      // The process that made the original claim appears to have crashed
      // before completing it - reclaim so this call can retry the work
      // item creation, rather than leaving the firing stuck forever.
      const reclaimedAt = new Date(Math.max(now.getTime(), claimedAtMs + 1)).toISOString();
      const reclaimed = this.db
        .prepare(`UPDATE scheduler_firings SET claimed_at = ? WHERE firing_id = ? AND status = 'claimed'`)
        .run(reclaimedAt, existing.firing_id);
      if (reclaimed.changes !== 1) {
        const fresh = this.db
          .prepare(`SELECT * FROM scheduler_firings WHERE firing_id = ?`)
          .get(existing.firing_id) as unknown as SchedulerFiringRow;
        return { value: { firing: rowToSchedulerFiring(fresh), owned: false }, events: [] };
      }
      const firing = rowToSchedulerFiring({ ...existing, claimed_at: reclaimedAt });
      const event = this.appendAuditEvent(
        createEvent("scheduler_firing.reclaimed", firing, {
          "schedule.id": parsed.scheduleId,
          "firing.id": existing.firing_id
        })
      );
      return { value: { firing, owned: true }, events: [event] };
    });
  }

  recordSchedulerFiringWorkItem(
    firingId: string,
    workItemId: string,
    options: PrivilegedTransitionOptions
  ): SchedulerFiring {
    requirePrivilegedTransition(options, "record_scheduler_firing_work_item");
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT * FROM scheduler_firings WHERE firing_id = ?`)
        .get(firingId) as unknown as SchedulerFiringRow | undefined;
      if (!existing) {
        throw new ControlStackError("scheduler_firing_not_found", `no such scheduler firing: ${firingId}`);
      }
      if (existing.status === "claimed" && existing.work_item_id === workItemId) {
        // Already recorded by a prior attempt that then crashed before the
        // callback completed - idempotent no-op so a retry can proceed
        // straight to invoking the callback.
        return { value: rowToSchedulerFiring(existing), events: [] };
      }
      const updated = this.db
        .prepare(
          `UPDATE scheduler_firings SET work_item_id = ?
           WHERE firing_id = ? AND status = 'claimed' AND work_item_id IS NULL`
        )
        .run(workItemId, firingId);
      if (updated.changes !== 1) {
        throw new ControlStackError(
          "scheduler_firing_conflict",
          `firing ${firingId} cannot record work item ${workItemId} (not claimed, or already bound to a different work item)`
        );
      }
      const row = this.db
        .prepare(`SELECT * FROM scheduler_firings WHERE firing_id = ?`)
        .get(firingId) as unknown as SchedulerFiringRow;
      const firing = rowToSchedulerFiring(row);
      const event = this.appendAuditEvent(
        createEvent("scheduler_firing.work_item_recorded", firing, {
          "firing.id": firingId,
          "work_item.id": workItemId
        })
      );
      return { value: firing, events: [event] };
    });
  }

  completeSchedulerFiring(firingId: string, workItemId: string, options: PrivilegedTransitionOptions): SchedulerFiring {
    requirePrivilegedTransition(options, "complete_scheduler_firing");
    return this.write(() => {
      const now = new Date().toISOString();
      const updated = this.db
        .prepare(
          `UPDATE scheduler_firings SET status = 'completed', work_item_id = ?, completed_at = ?
           WHERE firing_id = ? AND status = 'claimed' AND (work_item_id IS NULL OR work_item_id = ?)`
        )
        .run(workItemId, now, firingId, workItemId);
      if (updated.changes !== 1) {
        throw new ControlStackError(
          "scheduler_firing_conflict",
          `firing ${firingId} is not in a claimed state (already completed/failed, or unknown id)`
        );
      }
      const row = this.db
        .prepare(`SELECT * FROM scheduler_firings WHERE firing_id = ?`)
        .get(firingId) as unknown as SchedulerFiringRow;
      const firing = rowToSchedulerFiring(row);
      const event = this.appendAuditEvent(
        createEvent("scheduler_firing.completed", firing, { "firing.id": firingId, "work_item.id": workItemId })
      );
      return { value: firing, events: [event] };
    });
  }

  requestWorkspaceCleanup(
    input: { allocationId: string; leaseId: string; workerId: string; fencingEpoch: number },
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation {
    requirePrivilegedTransition(options, "request_workspace_cleanup");
    return this.write(() => {
      const row = this.db
        .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ?`)
        .get(input.allocationId) as unknown as WorkspaceAllocationRow | undefined;
      if (!row) throw new ControlStackError("workspace_allocation_not_found", "no such workspace allocation");
      if (
        row.lease_id !== input.leaseId ||
        row.worker_id !== input.workerId ||
        row.fencing_epoch !== input.fencingEpoch
      ) {
        throw new ControlStackError("workspace_cleanup_fence_stale", "workspace cleanup fence is stale");
      }
      if (row.status === "torn_down") return { value: rowToWorkspaceAllocation(row), events: [] };
      if (!this.isWorkspaceCleanupAuthorityCurrent(row, input)) {
        throw new ControlStackError(
          "workspace_cleanup_fence_stale",
          "workspace cleanup lease is missing, inactive, expired, or superseded"
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE workspace_allocations SET status = 'cleanup_requested', cleanup_attempts = cleanup_attempts + 1, cleanup_requested_at = ?, cleanup_last_error = NULL WHERE allocation_id = ?`
        )
        .run(now, input.allocationId);
      const updated = {
        ...row,
        status: "cleanup_requested",
        cleanup_attempts: row.cleanup_attempts + 1,
        cleanup_requested_at: now,
        cleanup_last_error: null
      };
      return { value: rowToWorkspaceAllocation(updated), events: [] };
    });
  }

  /**
   * Whether the caller's presented worker/lease/epoch authority is still
   * current for this allocation's attempt - re-verified against the
   * attempt's own live current_fencing_epoch/claimed_by_worker_id, not the
   * tuple copied onto the allocation at provision time. A terminal attempt
   * (succeeded/failed/cancelled/unknown/quarantined) can never be
   * re-leased, so a matching epoch there is sufficient; a still-live
   * attempt additionally requires its lease to still be active and
   * unexpired, since a still-live attempt *can* be re-leased out from
   * under a stale worker.
   */
  private isWorkspaceCleanupAuthorityCurrent(
    row: WorkspaceAllocationRow,
    input: { leaseId: string; workerId: string; fencingEpoch: number }
  ): boolean {
    const isLegacyAuthority =
      row.attempt_id === row.work_item_id && row.lease_id === row.work_item_id && row.worker_id === "legacy";
    if (isLegacyAuthority) return true;

    const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "unknown", "quarantined"]);
    const attemptRow = this.db
      .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
      .get(row.attempt_id, row.work_item_id) as unknown as ExecutionAttemptRow | undefined;
    const epochCurrent =
      attemptRow !== undefined &&
      attemptRow.current_fencing_epoch === input.fencingEpoch &&
      attemptRow.claimed_by_worker_id === input.workerId;
    if (!epochCurrent || !attemptRow) return false;
    if (terminalStatuses.has(attemptRow.status)) return true;

    const nowMs = Date.now();
    const authoritativeLease = this.db
      .prepare(
        `SELECT * FROM attempt_leases
         WHERE lease_id = ? AND attempt_id = ? AND work_item_id = ? AND worker_id = ? AND fencing_epoch = ? AND status = 'active'`
      )
      .get(input.leaseId, row.attempt_id, row.work_item_id, input.workerId, input.fencingEpoch) as unknown as
      AttemptLeaseRow | undefined;
    return Boolean(authoritativeLease) && Date.parse(authoritativeLease!.expires_at) > nowMs;
  }

  getWorkspaceCleanupAuthority(input: {
    workItemId: string;
    attemptId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch: number;
    workspaceAllocationId: string;
  }): boolean {
    const row = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ? AND work_item_id = ? AND attempt_id = ?`)
      .get(input.workspaceAllocationId, input.workItemId, input.attemptId) as unknown as
      WorkspaceAllocationRow | undefined;
    if (!row) return false;
    return this.isWorkspaceCleanupAuthorityCurrent(row, input);
  }

  recordWorkspaceCleanupFailure(
    allocationId: string,
    error: string,
    options: PrivilegedTransitionOptions
  ): WorkspaceAllocation {
    requirePrivilegedTransition(options, "record_workspace_cleanup_failure");
    return this.write(() => {
      const row = this.db
        .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ?`)
        .get(allocationId) as unknown as WorkspaceAllocationRow | undefined;
      if (!row) throw new ControlStackError("workspace_allocation_not_found", "no such workspace allocation");
      if (row.status === "torn_down") return { value: rowToWorkspaceAllocation(row), events: [] };
      this.db
        .prepare(
          `UPDATE workspace_allocations SET status = 'cleanup_failed', cleanup_last_error = ? WHERE allocation_id = ?`
        )
        .run(error, allocationId);
      return {
        value: rowToWorkspaceAllocation({ ...row, status: "cleanup_failed", cleanup_last_error: error }),
        events: []
      };
    });
  }

  getCommandAuthority(input: {
    workItemId: string;
    attemptId: string;
    leaseId: string;
    workerId: string;
    fencingToken: number;
    workspaceAllocationId: string;
  }): CommandAuthority | undefined {
    const attemptRow = this.db
      .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
      .get(input.attemptId, input.workItemId) as unknown as ExecutionAttemptRow | undefined;
    if (!attemptRow) return undefined;

    const leaseRow = this.db
      .prepare(`SELECT * FROM attempt_leases WHERE lease_id = ? AND attempt_id = ? AND work_item_id = ?`)
      .get(input.leaseId, input.attemptId, input.workItemId) as unknown as AttemptLeaseRow | undefined;
    if (!leaseRow) return undefined;

    const allocationRow = this.db
      .prepare(`SELECT * FROM workspace_allocations WHERE allocation_id = ? AND work_item_id = ?`)
      .get(input.workspaceAllocationId, input.workItemId) as unknown as WorkspaceAllocationRow | undefined;
    if (!allocationRow) return undefined;

    const now = Date.now();
    const valid =
      leaseRow.status === "active" &&
      Date.parse(leaseRow.expires_at) > now &&
      leaseRow.worker_id === input.workerId &&
      leaseRow.fencing_epoch === input.fencingToken &&
      attemptRow.current_fencing_epoch === input.fencingToken &&
      attemptRow.claimed_by_worker_id === input.workerId &&
      (attemptRow.status === "leased" ||
        attemptRow.status === "running" ||
        attemptRow.status === "cancellation_requested") &&
      allocationRow.status === "active" &&
      allocationRow.attempt_id === input.attemptId &&
      allocationRow.lease_id === input.leaseId &&
      allocationRow.worker_id === input.workerId &&
      allocationRow.fencing_epoch === input.fencingToken;
    if (!valid) return undefined;

    return commandAuthoritySchema.parse({
      attempt: rowToExecutionAttempt(attemptRow),
      lease: rowToAttemptLease(leaseRow),
      workspaceAllocation: rowToWorkspaceAllocation(allocationRow)
    });
  }

  getMissionTrace(missionId: string, query: MissionTraceQuery = {}): MissionTrace {
    if (this.transactionDepth > 0) return readMissionTrace(this.db, this, missionId, query);
    this.db.exec("BEGIN");
    try {
      const trace = readMissionTrace(this.db, this, missionId, query);
      this.db.exec("COMMIT");
      return trace;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  readEvents(options: ReadEventsOptions = {}): StoredAuditEvent[] {
    const limit = normalizeEventLimit(options.limit);
    const where: string[] = [];
    const params: Array<number | string> = [];

    if (options.afterSequence !== undefined) {
      if (!Number.isInteger(options.afterSequence) || options.afterSequence < 0) {
        throw new ControlStackError("invalid_event_query", "afterSequence must be a non-negative integer");
      }
      where.push("sequence > ?");
      params.push(options.afterSequence);
    }
    if (options.beforeSequence !== undefined) {
      if (!Number.isInteger(options.beforeSequence) || options.beforeSequence < 0) {
        throw new ControlStackError("invalid_event_query", "beforeSequence must be a non-negative integer");
      }
      where.push("sequence < ?");
      params.push(options.beforeSequence);
    }
    if (options.name) {
      where.push("name = ?");
      params.push(options.name);
    }
    if (options.workItemId) {
      where.push(`json_extract(attributes, '$."work_item.id"') = ?`);
      params.push(options.workItemId);
    }
    if (options.agentId) {
      where.push(
        `(
          json_extract(attributes, '$."agent.id"') = ?
          OR json_extract(attributes, '$."worker.id"') = ?
          OR json_extract(attributes, '$."connector.id"') = ?
          OR json_extract(attributes, '$."auth.connector_id"') = ?
        )`
      );
      params.push(options.agentId, options.agentId, options.agentId, options.agentId);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    if (options.afterSequence !== undefined) {
      return (
        this.db
          .prepare(`SELECT * FROM audit_events ${whereSql} ORDER BY sequence ASC LIMIT ?`)
          .all(...params, limit) as unknown as EventRow[]
      ).map(rowToEvent);
    }
    return (
      this.db
        .prepare(
          `SELECT * FROM (SELECT * FROM audit_events ${whereSql} ORDER BY sequence DESC LIMIT ?) ORDER BY sequence ASC`
        )
        .all(...params, limit) as unknown as EventRow[]
    ).map(rowToEvent);
  }

  listConnectors(): RegisteredConnector[] {
    return (
      this.db
        .prepare(`SELECT * FROM connector_records ORDER BY display_name ASC, id ASC`)
        .all() as unknown as ConnectorRow[]
    ).map(rowToConnector);
  }

  getConnector(id: string): RegisteredConnector | undefined {
    const row = this.db.prepare(`SELECT * FROM connector_records WHERE id = ?`).get(id) as unknown as
      ConnectorRow | undefined;
    return row ? rowToConnector(row) : undefined;
  }

  listTunnelSessions(connectorId?: string): RegisteredTunnelSession[] {
    const rows = connectorId
      ? (this.db
          .prepare(
            `SELECT * FROM tunnel_sessions
             WHERE connector_id = ?
             ORDER BY updated_at DESC, tunnel_id ASC, session_id ASC`
          )
          .all(connectorId) as unknown as TunnelSessionRow[])
      : (this.db
          .prepare(
            `SELECT * FROM tunnel_sessions ORDER BY updated_at DESC, connector_id ASC, tunnel_id ASC, session_id ASC`
          )
          .all() as unknown as TunnelSessionRow[]);
    return rows.map(rowToTunnelSession);
  }

  listActors(): RegistryActor[] {
    return (this.db.prepare(`SELECT * FROM actors ORDER BY display_name ASC`).all() as unknown as ActorRow[]).map(
      rowToActor
    );
  }

  /** True only for a registered actor of type HUMAN. An unknown id is not an operator. */
  isHumanOperator(actorId: string): boolean {
    const row = this.db.prepare(`SELECT actor_type FROM actors WHERE id = ?`).get(actorId) as
      { actor_type: string } | undefined;
    return row?.actor_type === "HUMAN";
  }

  /**
   * The actor a worker acts as, or `undefined`. This is the only mapping from a worker id to an authority-bearing identity
   * and it fails closed. The worker id is never treated as an actor id. All of these must hold:
   *
   * - the worker id is a plain identifier, and exactly one actor carries the reference `worker:<workerId>`;
   * - that actor is an AGENT or SERVICE, never a HUMAN or SYSTEM actor;
   * - the actor's latest `actor.registered` audit event matches its current type and reference, and names a registering
   *   actor that is a HUMAN operator. `POST /actors` is open to any mutation credential and overwrites an existing
   *   actor, so a row in `actors` alone is not evidence that an operator bound this worker.
   *
   * The audit event is read from the hash-chained ledger; callers that rely on it must assert chain integrity first.
   */
  resolveVerifiedWorkerActor(workerId: string): string | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(workerId)) return undefined;
    const rows = this.db
      .prepare(`SELECT * FROM actors WHERE external_ref = ?`)
      .all(`${WORKER_ACTOR_REF_PREFIX}${workerId}`) as unknown as ActorRow[];
    if (rows.length !== 1) return undefined;
    const actor = rowToActor(rows[0]!);
    if (actor.actorType !== "AGENT" && actor.actorType !== "SERVICE") return undefined;
    const event = this.db
      .prepare(
        `SELECT body FROM audit_events
         WHERE name = 'actor.registered' AND json_extract(attributes, '$."registered_actor.id"') = ?
         ORDER BY sequence DESC LIMIT 1`
      )
      .get(actor.id) as { body: string } | undefined;
    if (!event) return undefined;
    let registered: { actorType?: unknown; externalRef?: unknown; registeredByActorId?: unknown };
    try {
      registered = JSON.parse(event.body) as typeof registered;
    } catch {
      return undefined;
    }
    if (registered.actorType !== actor.actorType || registered.externalRef !== actor.externalRef) return undefined;
    if (typeof registered.registeredByActorId !== "string" || !this.isHumanOperator(registered.registeredByActorId)) {
      return undefined;
    }
    return actor.id;
  }

  resolveActorId(candidates: string[]): string | undefined {
    const normalized = [...new Set(candidates.map((candidate) => candidate.trim()).filter(Boolean))];
    for (const candidate of normalized) {
      const row = this.db
        .prepare(`SELECT id FROM actors WHERE id = ? OR external_ref = ? ORDER BY id ASC LIMIT 1`)
        .get(candidate, candidate) as { id: string } | undefined;
      if (row) {
        return row.id;
      }
    }
    return undefined;
  }

  listRegistryAgents(): RegistryAgentDetail[] {
    const rows = this.db.prepare(`SELECT * FROM agents ORDER BY name ASC`).all() as unknown as AgentRow[];
    if (rows.length === 0) return [];
    // The registry listing is read on every runtime reconcile tick and on
    // every gateway agents request, so the per-agent heartbeat/capability
    // reads it used to issue were paid per poll rather than per change.
    // Resolve both relations in one statement each and join them in memory.
    const heartbeats = this.latestHeartbeatsByAgent();
    const capabilities = this.capabilitiesByAgent();
    return rows.map((row) => {
      const agent = rowToAgent(row);
      const heartbeat = heartbeats.get(agent.id);
      return {
        ...agent,
        capabilities: capabilities.get(agent.id) ?? [],
        ...(heartbeat ? { latestHeartbeat: heartbeat } : {})
      };
    });
  }

  getRegistryAgent(id: string): RegistryAgentDetail | undefined {
    const row = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as unknown as AgentRow | undefined;
    return row ? this.agentDetail(rowToAgent(row)) : undefined;
  }

  verifyAuditChain(): AuditChainVerification {
    return verifyAuditChain(this.readAllEvents());
  }

  assertAuditChainIntegrity(): void {
    this.assertAuditIntegrityFreshForWrite();
  }

  readinessHealth(): StoreHealth {
    const checks = {
      read: this.readHealth(),
      write: this.writeHealth(),
      ...this.readinessDatabaseChecks,
      auditChain: this.auditChainValid ? this.readinessDatabaseChecks.auditChain : failHealth("audit_chain_invalid"),
      liveness: this.livenessHealth()
    };
    return { ok: Object.values(checks).every((check) => check.ok), checks };
  }

  health(): StoreHealth {
    // The data version belongs to the state BEFORE inspection. A concurrent
    // database commit during the inspection must force revalidation on write.
    const version = this.readAuditDataVersion();
    const database = inspectControlPlaneDatabase(this.db, { auditShadow: this.auditShadowFor() });
    this.auditChainValid = database.checks.auditChain.ok;
    this.readinessDatabaseChecks = { ...database.checks };
    this.auditChainVerifiedDataVersion = version;
    this.auditChainVerifiedAtMs = Date.now();
    const checks = {
      read: this.readHealth(),
      write: this.writeHealth(),
      ...database.checks,
      liveness: this.livenessHealth()
    };
    return { ok: Object.values(checks).every((check) => check.ok), checks };
  }

  transition(id: string, status: WorkItemStatus, options?: PrivilegedTransitionOptions): WorkItem {
    if (status === "running") {
      throw new ControlStackError("worker_claim_required", "running work items must be claimed by a worker");
    }
    if (
      status === "approved" ||
      status === "pending_policy" ||
      status === "needs_approval" ||
      status === "blocked" ||
      status === "cancelled" ||
      status === "rejected"
    ) {
      requirePrivilegedTransition(options, status);
    }
    return this.transitionWithEvent(id, status, {
      actorId: options?.actorId,
      leaseToken: options?.leaseToken
    });
  }

  approveWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem {
    requirePrivilegedTransition(options, "approve");
    return this.transitionWithEvent(id, "approved", { actorId: options?.actorId });
  }

  blockWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem {
    requirePrivilegedTransition(options, "block");
    return this.transitionWithEvent(id, "blocked", {
      actorId: options?.actorId,
      leaseToken: options?.leaseToken
    });
  }

  unblockWorkItem(id: string, options?: PrivilegedTransitionOptions): WorkItem {
    requirePrivilegedTransition(options, "unblock");
    return this.transitionWithEvent(id, "pending_policy", { actorId: options?.actorId });
  }

  cancelWorkItem(id: string, input: unknown = {}, options?: PrivilegedTransitionOptions): WorkItem {
    requirePrivilegedTransition(options, "cancel");
    const parsed = cancelRequestSchema.parse(input);
    const attributes: Record<string, string> = { "work_item.cancelled_by": parsed.actor };
    if (parsed.reason) {
      attributes["work_item.cancel_reason"] = parsed.reason;
    }
    return this.transitionWithEvent(id, "cancelled", {
      actorId: options?.actorId,
      eventBody: { actor: parsed.actor, reason: parsed.reason },
      eventAttributes: attributes
    });
  }

  rejectWorkItem(id: string, input: unknown = {}, options?: PrivilegedTransitionOptions): WorkItem {
    requirePrivilegedTransition(options, "reject");
    const parsed = rejectRequestSchema.parse(input);
    const attributes: Record<string, string> = { "work_item.rejected_by": parsed.actor };
    if (parsed.reason) {
      attributes["work_item.reject_reason"] = parsed.reason;
    }
    return this.transitionWithEvent(id, "rejected", {
      actorId: options?.actorId,
      eventBody: { actor: parsed.actor, reason: parsed.reason },
      eventAttributes: attributes
    });
  }

  registerConnector(input: ConnectorRegistration): RegisteredConnector {
    return this.write(() => {
      const now = (input.now ?? new Date()).toISOString();
      const displayName = input.displayName ?? input.id;
      const allowedScopes = uniqueNonEmpty(input.allowedScopes, "allowedScopes");
      const actorId = requiredActorId(input.actorId);
      this.getActorRequired(actorId);
      const existing = this.db.prepare(`SELECT public_key_pem FROM connector_records WHERE id = ?`).get(input.id) as
        { public_key_pem: string } | undefined;
      if (existing && existing.public_key_pem !== input.publicKeyPem) {
        throw new ControlStackError(
          "connector_key_rotation_required",
          `connector key rotation requires /connectors/${input.id}/rotate-key`
        );
      }
      this.db
        .prepare(
          `INSERT INTO connector_records
           (id, display_name, public_key_pem, allowed_scopes_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             display_name = excluded.display_name,
             allowed_scopes_json = excluded.allowed_scopes_json,
             status = 'active',
             updated_at = excluded.updated_at`
        )
        .run(input.id, displayName, input.publicKeyPem, JSON.stringify(allowedScopes), now, now);
      const connector = this.getConnectorRequired(input.id);
      const attributes: Record<string, string> = {
        "connector.id": connector.id,
        "connector.status": connector.status
      };
      attributes["actor.id"] = actorId;
      const event = this.appendAuditEvent(
        createEvent(
          "connector.registered",
          {
            connectorId: connector.id,
            displayName: connector.displayName,
            allowedScopes: connector.allowedScopes,
            publicKeyFingerprint: publicKeyFingerprint(connector.publicKeyPem),
            status: connector.status,
            actorId
          },
          attributes
        )
      );
      return { value: connector, events: [event] };
    });
  }

  rotateConnectorKey(input: ConnectorKeyRotation): RegisteredConnector {
    return this.write(() => {
      const now = (input.now ?? new Date()).toISOString();
      this.getActorRequired(input.actorId);
      const before = this.getConnectorRequired(input.id);
      const beforeFingerprint = publicKeyFingerprint(before.publicKeyPem);
      const afterFingerprint = publicKeyFingerprint(input.publicKeyPem);
      if (beforeFingerprint === afterFingerprint) {
        throw new ControlStackError("connector_key_unchanged", `connector key is unchanged: ${input.id}`);
      }
      this.db
        .prepare(`UPDATE connector_records SET public_key_pem = ?, updated_at = ? WHERE id = ?`)
        .run(input.publicKeyPem, now, input.id);
      const connector = this.getConnectorRequired(input.id);
      const event = this.appendAuditEvent(
        createEvent(
          "connector.key_rotated",
          {
            connectorId: connector.id,
            reason: input.reason,
            actorId: input.actorId,
            beforePublicKeyFingerprint: beforeFingerprint,
            publicKeyFingerprint: afterFingerprint
          },
          {
            "connector.id": connector.id,
            "actor.id": input.actorId
          }
        )
      );
      return { value: connector, events: [event] };
    });
  }

  registerActor(input: ActorRegistration): RegistryActor {
    return this.write(() => {
      const now = (input.now ?? new Date()).toISOString();
      assertOneOf(input.actorType, actorTypes, "actorType");
      let registeredByActor: RegistryActor | undefined;
      if (input.registeredByActorId) {
        registeredByActor = this.getActorRequired(input.registeredByActorId);
      }
      this.db
        .prepare(
          `INSERT INTO actors (id, actor_type, display_name, external_ref, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             actor_type = excluded.actor_type,
             display_name = excluded.display_name,
             external_ref = excluded.external_ref`
        )
        .run(
          requiredString(input.id, "id"),
          input.actorType,
          requiredString(input.displayName, "displayName"),
          optionalString(input.externalRef),
          now
        );
      const actor = this.getActorRequired(input.id);
      const auditActor = registeredByActor ?? actor;
      const event = this.appendAuditEvent(
        createEvent(
          "actor.registered",
          {
            actorId: actor.id,
            actorType: actor.actorType,
            displayName: actor.displayName,
            externalRef: actor.externalRef,
            registeredByActorId: input.registeredByActorId
          },
          {
            "actor.id": auditActor.id,
            "actor.type": auditActor.actorType,
            "registered_actor.id": actor.id,
            "registered_actor.type": actor.actorType
          }
        )
      );
      return { value: actor, events: [event] };
    });
  }

  createRegistryAgent(input: RegistryAgentInput): RegistryAgentDetail {
    return this.write(() => {
      const now = (input.now ?? new Date()).toISOString();
      this.getActorRequired(input.actorId);
      assertOneOf(input.acpRole, acpRoles, "acpRole");
      assertOneOf(input.status ?? "UNKNOWN", registryStatuses, "status");
      if (this.getRegistryAgent(input.id)) {
        throw new ControlStackError("agent_conflict", `agent already exists: ${input.id}`);
      }
      this.db
        .prepare(
          `INSERT INTO agents
           (id, name, kind, acp_role, provider, model, endpoint, status, last_heartbeat_at, last_error, created_at, updated_at, created_by_actor_id, updated_by_actor_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
        )
        .run(
          requiredString(input.id, "id"),
          requiredString(input.name, "name"),
          requiredString(input.kind, "kind"),
          input.acpRole,
          optionalString(input.provider),
          optionalString(input.model),
          optionalString(input.endpoint),
          input.status ?? "UNKNOWN",
          redactedOptionalString(input.lastError),
          now,
          now,
          input.actorId,
          input.actorId
        );
      const agent = this.getRegistryAgentRequired(input.id);
      const event = this.appendAuditEvent(
        createEvent("agent.created", { ...agent }, { "agent.id": agent.id, "actor.id": input.actorId })
      );
      return { value: agent, events: [event] };
    });
  }

  updateRegistryAgent(id: string, input: RegistryAgentUpdate): RegistryAgentDetail {
    return this.write(() => {
      const now = (input.now ?? new Date()).toISOString();
      this.getActorRequired(input.actorId);
      const current = this.getRegistryAgentRequired(id);
      if (input.acpRole) assertOneOf(input.acpRole, acpRoles, "acpRole");
      if (input.status) assertOneOf(input.status, registryStatuses, "status");
      this.db
        .prepare(
          `UPDATE agents
           SET name = ?, kind = ?, acp_role = ?, provider = ?, model = ?, endpoint = ?, status = ?, last_error = ?, updated_at = ?, updated_by_actor_id = ?
           WHERE id = ?`
        )
        .run(
          input.name === undefined ? current.name : requiredString(input.name, "name"),
          input.kind === undefined ? current.kind : requiredString(input.kind, "kind"),
          input.acpRole ?? current.acpRole,
          input.provider === undefined ? (current.provider ?? null) : optionalString(input.provider),
          input.model === undefined ? (current.model ?? null) : optionalString(input.model),
          input.endpoint === undefined ? (current.endpoint ?? null) : optionalString(input.endpoint),
          input.status ?? current.status,
          input.lastError === undefined ? (current.lastError ?? null) : redactedOptionalString(input.lastError),
          now,
          input.actorId,
          id
        );
      const agent = this.getRegistryAgentRequired(id);
      const event = this.appendAuditEvent(
        createEvent("agent.updated", { ...agent }, { "agent.id": agent.id, "actor.id": input.actorId })
      );
      return { value: agent, events: [event] };
    });
  }

  replaceAgentCapabilities(
    agentId: string,
    capabilities: RegistryCapabilityInput[],
    actorId: string
  ): RegistryCapability[] {
    return this.write(() => {
      const now = new Date().toISOString();
      this.getActorRequired(actorId);
      this.getRegistryAgentRequired(agentId);
      const rows = capabilities.map((capability) => ({
        id: createId("cap"),
        name: requiredString(capability.name, "name"),
        description: optionalString(capability.description),
        inputSchema: normalizeInputSchema(capability.inputSchema)
      }));
      this.db.prepare(`DELETE FROM capabilities WHERE agent_id = ?`).run(agentId);
      for (const capability of rows) {
        this.db
          .prepare(
            `INSERT INTO capabilities
             (id, agent_id, name, description, input_schema, created_at, updated_at, created_by_actor_id, updated_by_actor_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            capability.id,
            agentId,
            capability.name,
            capability.description,
            capability.inputSchema,
            now,
            now,
            actorId,
            actorId
          );
      }
      this.db
        .prepare(`UPDATE agents SET updated_at = ?, updated_by_actor_id = ? WHERE id = ?`)
        .run(now, actorId, agentId);
      const replaced = this.listAgentCapabilities(agentId);
      const event = this.appendAuditEvent(
        createEvent(
          "agent.capabilities_replaced",
          { agentId, capabilities: replaced },
          { "agent.id": agentId, "actor.id": actorId }
        )
      );
      return { value: replaced, events: [event] };
    });
  }

  listAgentCapabilities(agentId: string): RegistryCapability[] {
    this.getRegistryAgentBaseRequired(agentId);
    return this.capabilitiesForAgent(agentId);
  }

  recordAgentHeartbeat(
    agentId: string,
    input: RegistryHeartbeatInput
  ): { agent: RegistryAgentDetail; heartbeat: RegistryHeartbeat } {
    return this.write(() => {
      const observedAt = (input.now ?? new Date()).toISOString();
      this.getActorRequired(input.actorId);
      this.getRegistryAgentRequired(agentId);
      assertOneOf(input.status, registryStatuses, "status");
      const lastError = redactedOptionalString(input.lastError);
      const result = this.db
        .prepare(
          `INSERT INTO heartbeats (agent_id, status, current_task, last_error, observed_at, actor_id)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(agentId, input.status, optionalString(input.currentTask), lastError, observedAt, input.actorId);
      const errorBefore =
        (this.db.prepare(`SELECT last_error FROM agents WHERE id = ?`).get(agentId) as { last_error: string | null })
          .last_error ?? null;
      this.db
        .prepare(
          `UPDATE agents
           SET status = ?, last_heartbeat_at = ?,
               last_error = CASE
                 WHEN ? IS NOT NULL THEN ?
                 WHEN ? = 1 AND (
                   last_error = 'heartbeat expired'
                   OR EXISTS (
                     SELECT 1 FROM (
                       SELECT h.actor_id, h.last_error FROM heartbeats h
                       WHERE h.agent_id = ? AND h.last_error IS NOT NULL
                       ORDER BY h.id DESC LIMIT 1
                     ) latest
                     -- The stored error must still be the one this actor reported: PATCH /api/agents/:id rewrites
                     -- only the agents row, so a different current error was not written by that heartbeat.
                     WHERE latest.actor_id = ? AND latest.last_error = agents.last_error
                   )
                 ) THEN NULL
                 ELSE last_error
               END,
               updated_at = ?, updated_by_actor_id = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          observedAt,
          lastError,
          lastError,
          input.clearLastError ? 1 : 0,
          agentId,
          input.actorId,
          observedAt,
          input.actorId,
          agentId
        );
      const heartbeat = rowToHeartbeat(
        this.db.prepare(`SELECT * FROM heartbeats WHERE id = ?`).get(result.lastInsertRowid) as unknown as HeartbeatRow
      );
      const agent = this.getRegistryAgentRequired(agentId);
      const event = this.appendAuditEvent(
        createEvent(
          "agent.heartbeat",
          {
            agentId,
            heartbeat,
            status: agent.status,
            lastHeartbeatAt: agent.lastHeartbeatAt,
            // Lets replay tell a heartbeat that preserved the previous error from one that erased it.
            lastErrorCleared: errorBefore !== null && (agent.lastError ?? null) === null,
            agentLastError: agent.lastError ?? null
          },
          { "agent.id": agentId, "agent.status": agent.status, "actor.id": input.actorId }
        )
      );
      return { value: { agent, heartbeat }, events: [event] };
    });
  }

  reconcileStaleAgents(options: LivenessReconciliationOptions = {}): RegistryAgentDetail[] {
    return this.write(() => {
      const now = options.now ?? new Date();
      const nowIso = now.toISOString();
      const actorId = options.actorId ?? "actor_system_bootstrap";
      this.getActorRequired(actorId);
      const rows = this.db
        .prepare(
          `SELECT * FROM agents
           WHERE status IN ('AVAILABLE', 'BUSY', 'DEGRADED')
           ORDER BY id ASC`
        )
        .all() as unknown as AgentRow[];
      const reconciled: RegistryAgentDetail[] = [];
      const events: StoredAuditEvent[] = [];

      for (const row of rows) {
        if (!isHeartbeatExpired(row.last_heartbeat_at, row.updated_at, now, this.heartbeatTtlMs)) {
          continue;
        }
        const result = this.db
          .prepare(
            `UPDATE agents
             SET status = 'OFFLINE',
                 last_error = CASE WHEN last_error IS NULL THEN 'heartbeat expired' ELSE last_error END,
                 updated_at = ?, updated_by_actor_id = ?
             WHERE id = ? AND status = ? AND last_heartbeat_at IS ? AND updated_at = ?`
          )
          .run(nowIso, actorId, row.id, row.status, row.last_heartbeat_at, row.updated_at);
        if (result.changes !== 1) {
          continue;
        }
        const agent = this.getRegistryAgentRequired(row.id);
        reconciled.push(agent);
        events.push(
          this.appendAuditEvent(
            createEvent(
              "agent.reconciled",
              {
                agentId: row.id,
                previousStatus: row.status,
                status: agent.status,
                lastHeartbeatAt: row.last_heartbeat_at,
                reason: "heartbeat_expired",
                heartbeatTtlMs: this.heartbeatTtlMs,
                actorId
              },
              {
                "agent.id": row.id,
                "agent.status": agent.status,
                "actor.id": actorId,
                "liveness.reason": "heartbeat_expired"
              }
            )
          )
        );
      }

      return { value: reconciled, events };
    });
  }

  registerTunnelSession(input: TunnelSessionRegistration): RegisteredTunnelSession {
    return this.write(() => {
      const connector = this.getConnectorRequired(input.connectorId);
      if (connector.status !== "active") {
        throw new ControlStackError("connector_revoked", `connector is not active: ${input.connectorId}`);
      }
      const actorId = requiredActorId(input.actorId);
      this.getActorRequired(actorId);
      const now = (input.now ?? new Date()).toISOString();
      const issuedAt = input.issuedAt ?? now;
      assertFutureIso(input.expiresAt, now, "expiresAt");
      this.db
        .prepare(
          `INSERT INTO tunnel_sessions
           (connector_id, tunnel_id, session_id, status, issued_at, expires_at, last_heartbeat_at, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?, NULL, ?, ?)
           ON CONFLICT(connector_id, tunnel_id, session_id) DO UPDATE SET
             status = 'active',
             issued_at = excluded.issued_at,
             expires_at = excluded.expires_at,
             last_heartbeat_at = NULL,
             updated_at = excluded.updated_at`
        )
        .run(input.connectorId, input.tunnelId, input.sessionId, issuedAt, input.expiresAt, now, now);
      const session = this.getTunnelSessionRequired(input);
      const attributes: Record<string, string> = {
        "connector.id": session.connectorId,
        "tunnel.id": session.tunnelId,
        "tunnel.session_id": session.sessionId,
        "tunnel.session_status": session.status
      };
      attributes["actor.id"] = actorId;
      const event = this.appendAuditEvent(
        createEvent("tunnel_session.registered", { ...session, actorId }, attributes)
      );
      return { value: session, events: [event] };
    });
  }

  heartbeatTunnelSession(input: TunnelSessionRef): RegisteredTunnelSession {
    return this.write(() => {
      const actorId = requiredActorId(input.actorId);
      this.getActorRequired(actorId);
      const now = (input.now ?? new Date()).toISOString();
      const result = this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET last_heartbeat_at = ?, updated_at = ?
           WHERE connector_id = ? AND tunnel_id = ? AND session_id = ? AND status = 'active' AND expires_at > ?`
        )
        .run(now, now, input.connectorId, input.tunnelId, input.sessionId, now);
      if (result.changes !== 1) {
        throw new ControlStackError("tunnel_session_not_active", `tunnel session is not active: ${input.sessionId}`);
      }
      const session = this.getTunnelSessionRequired(input);
      const attributes: Record<string, string> = {
        "connector.id": session.connectorId,
        "tunnel.id": session.tunnelId,
        "tunnel.session_id": session.sessionId
      };
      attributes["actor.id"] = actorId;
      const event = this.appendAuditEvent(createEvent("tunnel_session.heartbeat", { ...session, actorId }, attributes));
      return { value: session, events: [event] };
    });
  }

  reconcileStaleTunnelSessions(options: LivenessReconciliationOptions = {}): RegisteredTunnelSession[] {
    return this.write(() => {
      const now = options.now ?? new Date();
      const nowIso = now.toISOString();
      const actorId = options.actorId ?? "actor_system_bootstrap";
      this.getActorRequired(actorId);
      const rows = this.db
        .prepare(`SELECT * FROM tunnel_sessions WHERE status = 'active' ORDER BY connector_id, tunnel_id, session_id`)
        .all() as unknown as TunnelSessionRow[];
      const reconciled: RegisteredTunnelSession[] = [];
      const events: StoredAuditEvent[] = [];

      for (const row of rows) {
        const sessionExpired =
          !Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= now.getTime();
        const heartbeatExpired = isHeartbeatExpired(row.last_heartbeat_at, row.issued_at, now, this.heartbeatTtlMs);
        if (!sessionExpired && !heartbeatExpired) {
          continue;
        }
        const result = this.db
          .prepare(
            `UPDATE tunnel_sessions
             SET status = 'revoked', updated_at = ?
             WHERE connector_id = ? AND tunnel_id = ? AND session_id = ?
               AND status = 'active' AND expires_at = ? AND last_heartbeat_at IS ?`
          )
          .run(nowIso, row.connector_id, row.tunnel_id, row.session_id, row.expires_at, row.last_heartbeat_at);
        if (result.changes !== 1) {
          continue;
        }
        const session = this.getTunnelSessionRequired({
          connectorId: row.connector_id,
          tunnelId: row.tunnel_id,
          sessionId: row.session_id
        });
        const reason = sessionExpired ? "session_expired" : "heartbeat_expired";
        reconciled.push(session);
        events.push(
          this.appendAuditEvent(
            createEvent(
              "tunnel_session.reconciled",
              { ...session, previousStatus: "active", reason, heartbeatTtlMs: this.heartbeatTtlMs, actorId },
              {
                "connector.id": session.connectorId,
                "tunnel.id": session.tunnelId,
                "tunnel.session_id": session.sessionId,
                "tunnel.session_status": session.status,
                "actor.id": actorId,
                "liveness.reason": reason
              }
            )
          )
        );
      }

      return { value: reconciled, events };
    });
  }

  revokeTunnelSession(input: TunnelSessionRef): RegisteredTunnelSession {
    return this.write(() => {
      const actorId = requiredActorId(input.actorId);
      this.getActorRequired(actorId);
      const now = (input.now ?? new Date()).toISOString();
      const result = this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET status = 'revoked', updated_at = ?
           WHERE connector_id = ? AND tunnel_id = ? AND session_id = ?`
        )
        .run(now, input.connectorId, input.tunnelId, input.sessionId);
      if (result.changes !== 1) {
        throw new ControlStackError("tunnel_session_not_found", `tunnel session not found: ${input.sessionId}`);
      }
      const session = this.getTunnelSessionRequired(input);
      const attributes: Record<string, string> = {
        "connector.id": session.connectorId,
        "tunnel.id": session.tunnelId,
        "tunnel.session_id": session.sessionId,
        "tunnel.session_status": session.status
      };
      attributes["actor.id"] = actorId;
      const event = this.appendAuditEvent(createEvent("tunnel_session.revoked", { ...session, actorId }, attributes));
      return { value: session, events: [event] };
    });
  }

  getTunnelSession(input: TunnelSessionRef): TunnelSessionAuthorizationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT s.*, c.public_key_pem, c.allowed_scopes_json, c.status AS connector_status
         FROM tunnel_sessions s
         JOIN connector_records c ON c.id = s.connector_id
         WHERE s.connector_id = ? AND s.tunnel_id = ? AND s.session_id = ?`
      )
      .get(input.connectorId, input.tunnelId, input.sessionId) as unknown as TunnelSessionJoinRow | undefined;
    return row ? rowToTunnelSessionAuthorization(row) : undefined;
  }

  recordConnectorRequest(input: ConnectorRequestRecord): StoredAuditEvent {
    return this.write(() => {
      const attributes: Record<string, string> = {
        "connector.actor": input.actor,
        "connector.source": input.source,
        "connector.route": input.route,
        "connector.tool": input.toolName
      };
      if (input.workItemId) attributes["work_item.id"] = input.workItemId;
      if (input.requestId) attributes["connector.request_id"] = input.requestId;
      if (input.authMethod) attributes["auth.method"] = input.authMethod;
      if (input.authSubject) attributes["auth.subject"] = input.authSubject;
      if (input.authIssuer) attributes["auth.issuer"] = input.authIssuer;
      if (input.authConnectorId) attributes["auth.connector_id"] = input.authConnectorId;
      if (input.authTunnelId) attributes["auth.tunnel_id"] = input.authTunnelId;
      if (input.authSessionId) attributes["auth.session_id"] = input.authSessionId;
      if (input.mcpClientId) attributes["mcp.client_id"] = input.mcpClientId;
      if (input.mcpLane) attributes["mcp.lane"] = input.mcpLane;
      const event = this.appendAuditEvent(createEvent("connector.requested", { ...input }, attributes));
      return { value: event, events: [event] };
    });
  }

  recordLocalAgentEvent(input: LocalAgentEventRecord): StoredAuditEvent {
    return this.write(() => {
      assertOneOf(input.eventType, localAgentEventTypes, "eventType");
      const attributes: Record<string, string | number | boolean> = {
        "agent.id": requiredString(input.agentId, "agentId"),
        "local_agent.actor": requiredString(input.actor, "actor"),
        "local_agent.event_type": input.eventType
      };
      if (input.eventType === "custom") {
        const name = requiredString(input.name ?? "", "name");
        if (name.length > 128) {
          throw new ControlStackError("invalid_agent_registration", "name must be at most 128 characters");
        }
        attributes["local_agent.event_name"] = name;
      }
      if (input.requestId) attributes["local_agent.request_id"] = input.requestId;
      if (input.requestHash) attributes["local_agent.request_hash"] = input.requestHash;
      if (input.scope) attributes["local_agent.scope"] = input.scope;
      if (input.target) attributes["local_agent.target"] = input.target;
      const event = this.appendAuditEvent(createEvent(`local_agent.${input.eventType}`, { ...input }, attributes));
      return { value: event, events: [event] };
    });
  }

  recordAgentTimelineEvent(input: AgentTimelineEventRecord): StoredAuditEvent {
    return this.write(() => {
      this.getActorRequired(input.actorId);
      assertOneOf(input.eventType, acpTimelineEventTypes, "eventType");
      const attributes: Record<string, string> = {
        "agent.id": requiredString(input.agentId, "agentId"),
        "actor.id": input.actorId,
        "acp.event_type": input.eventType
      };
      if (input.method) attributes["acp.method"] = input.method;
      if (input.messageId) attributes["acp.message_id"] = input.messageId;
      if (input.sessionId) attributes["acp.session_id"] = input.sessionId;
      if (input.workItemId) attributes["work_item.id"] = input.workItemId;
      const event = this.appendAuditEvent(
        createEvent(
          `acp.${input.eventType}`,
          {
            agentId: input.agentId,
            eventType: input.eventType,
            method: input.method,
            messageId: input.messageId,
            sessionId: input.sessionId,
            workItemId: input.workItemId,
            ...(input.body ?? {})
          },
          attributes
        )
      );
      return { value: event, events: [event] };
    });
  }

  recordExecutionEvent(input: ExecutionAuditEventRecord): StoredAuditEvent {
    if (!executionAuditEventNames.has(input.name)) {
      throw new ControlStackError(
        "execution_audit_event_name_invalid",
        `recordExecutionEvent only accepts execution.* / desktop_commander.* events, got ${input.name}`
      );
    }
    const workItemId = requiredString(input.workItemId, "workItemId");
    const suppliedAttributes = input.attributes ?? {};
    const attributeString = (key: string): string => {
      const value = suppliedAttributes[key];
      return typeof value === "string" ? value : "";
    };
    const attemptId = requiredString(input.attemptId ?? attributeString("attempt.id"), "attemptId");
    const leaseId = requiredString(input.leaseId ?? attributeString("lease.id"), "leaseId");
    const workerId = requiredString(input.workerId ?? attributeString("worker.id"), "workerId");
    const suppliedFencingEpoch =
      input.fencingEpoch ??
      (typeof suppliedAttributes["lease.fencing_epoch"] === "number"
        ? suppliedAttributes["lease.fencing_epoch"]
        : undefined);
    if (suppliedFencingEpoch !== undefined && (!Number.isInteger(suppliedFencingEpoch) || suppliedFencingEpoch <= 0)) {
      throw new ControlStackError("execution_audit_fence_invalid", "fencingEpoch must be a positive integer");
    }
    return this.write(() => {
      const fencingEpoch = this.assertExecutionAuditAuthority({
        workItemId,
        attemptId,
        leaseId,
        workerId,
        fencingEpoch: suppliedFencingEpoch
      });
      const attributes: Record<string, AttributeValue> = {
        ...suppliedAttributes,
        "work_item.id": workItemId,
        "attempt.id": attemptId,
        "lease.id": leaseId,
        "worker.id": workerId,
        "lease.fencing_epoch": fencingEpoch
      };
      const event = this.appendAuditEvent(
        createEvent(
          input.name,
          { ...(input.body ?? {}), workItemId, attemptId, leaseId, workerId, fencingEpoch },
          attributes
        )
      );
      const body = input.body ?? {};
      const bodyString = (key: string): string => {
        const value = body[key];
        return typeof value === "string" ? value : "";
      };
      const bodyNumber = (key: string): number | undefined => {
        const value = body[key];
        return typeof value === "number" && Number.isFinite(value) ? value : undefined;
      };
      const bodyBoolean = (key: string): boolean | undefined => {
        const value = body[key];
        return typeof value === "boolean" ? value : undefined;
      };
      if (input.name === "desktop_commander.capability_issued" || input.name === "jace_commander.capability_issued") {
        const isDc = input.name === "desktop_commander.capability_issued";
        this.enqueueWorkItemLifecycleTraceNonBlocking({
          instance: this.traceInstance,
          releaseSha: this.releaseSha,
          workItemId,
          kind: "capability.issued",
          component: "capability-issuer",
          capabilityId: bodyString("capabilityId") || attributeString("capability.id"),
          actorId: workerId,
          actorType: "agent",
          payload: {
            contract: isDc ? "acs.dc.v1" : "acs.jc.v1",
            tool: bodyString("tool") || attributeString(isDc ? "desktop_commander.tool" : "jace_commander.tool"),
            runtime_id: bodyString("runtimeId"),
            attempt_id: attemptId,
            lease_id: leaseId,
            lease_epoch: fencingEpoch,
            action_hash: attributeString("action.hash"),
            invocation_hash: attributeString(
              isDc ? "desktop_commander.invocation_hash" : "jace_commander.invocation_hash"
            ),
            request_hash: bodyString("requestHash") || attributeString("execution.request_hash"),
            key_id: bodyString("keyId"),
            expires_at: bodyString("expiresAt"),
            approval_bound: attributeString("approval.id").length > 0
          }
        });
      }

      const traceExecutionBoundary = (
        kind: "executor.started" | "tool.call.started" | "tool.call.finished",
        payload: Record<string, unknown>
      ): void => {
        const tool = typeof payload.tool === "string" ? payload.tool : "";
        const actionHash = attributeString("action.hash");
        const invocationHash = attributeString("desktop_commander.invocation_hash");
        const argumentsDigest = typeof payload.arguments_digest === "string" ? payload.arguments_digest : "";
        const argumentCount = payload.argument_count;
        const durationMs = payload.duration_ms;
        const truncated = payload.truncated;
        const isError = payload.is_error;
        const status = payload.status;
        const resultHash = payload.result_hash;
        const hashPattern = /^[a-f0-9]{64}$/u;
        const invalidStart =
          kind === "tool.call.started" &&
          (!hashPattern.test(argumentsDigest) || !Number.isSafeInteger(argumentCount) || (argumentCount as number) < 0);
        const invalidFinish =
          kind === "tool.call.finished" &&
          (!Number.isFinite(durationMs) ||
            (durationMs as number) < 0 ||
            typeof truncated !== "boolean" ||
            typeof isError !== "boolean" ||
            (status !== "succeeded" && status !== "failed") ||
            typeof resultHash !== "string" ||
            (resultHash.length > 0 && !hashPattern.test(resultHash)));
        if (
          tool.length === 0 ||
          !hashPattern.test(actionHash) ||
          !hashPattern.test(invocationHash) ||
          invalidStart ||
          invalidFinish
        ) {
          this.reportTraceFailure(
            { kind, workItemId },
            "trace_execution_evidence_incomplete",
            "execution trace correlation fields are missing or invalid"
          );
          return;
        }
        this.enqueueWorkItemLifecycleTraceNonBlocking({
          instance: this.traceInstance,
          releaseSha: this.releaseSha,
          workItemId,
          kind,
          component: "execution",
          actorId: workerId,
          actorType: "agent",
          payload: {
            executor: "desktop_commander",
            attempt_id: attemptId,
            lease_id: leaseId,
            lease_epoch: fencingEpoch,
            action_hash: actionHash,
            invocation_hash: invocationHash,
            ...payload
          }
        });
      };

      if (input.name === "execution.started") {
        traceExecutionBoundary("executor.started", {
          tool: bodyString("toolName") || attributeString("desktop_commander.tool")
        });
      } else if (input.name === "desktop_commander.tool_called") {
        traceExecutionBoundary("tool.call.started", {
          tool: bodyString("toolName") || attributeString("desktop_commander.tool"),
          arguments_digest: bodyString("argumentsDigest"),
          argument_count: bodyNumber("argumentCount")
        });
      } else if (input.name === "desktop_commander.tool_succeeded" || input.name === "desktop_commander.tool_failed") {
        const durationMs = bodyNumber("durationMs");
        const truncated = bodyBoolean("truncated");
        const isError = bodyBoolean("isError");
        traceExecutionBoundary("tool.call.finished", {
          tool: bodyString("toolName") || attributeString("desktop_commander.tool"),
          status: input.name === "desktop_commander.tool_succeeded" ? "succeeded" : "failed",
          duration_ms: durationMs,
          result_hash: bodyString("resultHash") || attributeString("execution.result_hash"),
          truncated,
          is_error: isError,
          ...(bodyString("outcome") ? { outcome: bodyString("outcome") } : {}),
          ...(bodyString("errorCode") ? { error_code: bodyString("errorCode") } : {})
        });
      }
      return { value: event, events: [event] };
    });
  }

  recordPolicyDecision(input: PolicyDecisionRecord): StoredAuditEvent {
    return this.write(() => {
      const event = this.appendAuditEvent(
        createEvent(
          "policy.decided",
          { ...input },
          {
            "work_item.id": input.workItemId,
            "action.hash": input.actionHash,
            "policy.decision": input.decision
          }
        )
      );
      return { value: event, events: [event] };
    });
  }

  recordApproval(input: ApprovalRecord): ApprovalGrant {
    return this.write(() => {
      const existing = this.db
        .prepare(`SELECT status FROM approval_records WHERE work_item_id = ? AND action_hash = ?`)
        .get(input.workItemId, input.actionHash) as { status: string } | undefined;
      if (existing?.status === "consumed") {
        throw new ControlStackError(
          "approval_already_consumed",
          `approval was already consumed for action hash: ${input.actionHash}`
        );
      }
      const createdAt = input.createdAt ?? new Date().toISOString();
      const expiresAt =
        input.expiresAt ?? new Date(Date.parse(createdAt) + (input.expiresInMs ?? 10 * 60 * 1000)).toISOString();
      const reason = input.reason ?? "approved";
      const requestHash = input.requestHash ?? approvalRequestHash(input.workItemId, input.actionHash);
      this.db
        .prepare(
          `INSERT INTO approval_records
           (work_item_id, action_hash, request_hash, approval_token_hash, approved_by, reason, status, created_at, expires_at, consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'granted', ?, ?, NULL)
           ON CONFLICT(work_item_id, action_hash) DO UPDATE SET
             request_hash = excluded.request_hash,
             approval_token_hash = excluded.approval_token_hash,
             approved_by = excluded.approved_by,
             reason = excluded.reason,
             status = 'granted',
             created_at = excluded.created_at,
             expires_at = excluded.expires_at,
             consumed_at = NULL`
        )
        .run(input.workItemId, input.actionHash, requestHash, "", input.approvedBy, reason, createdAt, expiresAt);
      const event = this.appendAuditEvent(
        createEvent(
          "approval.granted",
          {
            workItemId: input.workItemId,
            actionHash: input.actionHash,
            approvedBy: input.approvedBy,
            reason,
            createdAt,
            expiresAt,
            requestHash,
            status: "granted"
          },
          {
            "work_item.id": input.workItemId,
            "action.hash": input.actionHash,
            "approval.request_hash": requestHash,
            "approval.approved_by": input.approvedBy
          }
        )
      );
      this.enqueueApprovalTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: input.workItemId,
        actionHash: input.actionHash,
        requestHash,
        actorId: input.approvedBy,
        actorType: input.approvedBy === "acs:admin" ? "system" : "human",
        kind: "acs.approval.granted",
        reason,
        status: "granted"
      });
      return {
        value: {
          workItemId: input.workItemId,
          actionHash: input.actionHash,
          requestHash,
          expiresAt,
          status: "granted",
          event
        },
        events: [event]
      };
    });
  }

  getApprovalGrant(
    workItemId: string,
    actionHash: string
  ): { approvedBy: string; status: string; expiresAt: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT approved_by, status, expires_at FROM approval_records WHERE work_item_id = ? AND action_hash = ?`
      )
      .get(workItemId, actionHash) as unknown as
      { approved_by: string; status: string; expires_at: string } | undefined;
    return row ? { approvedBy: row.approved_by, status: row.status, expiresAt: row.expires_at } : undefined;
  }

  hasApproval(workItemId: string, actionHash: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM approval_records
         WHERE work_item_id = ? AND action_hash = ? AND status = 'granted' AND expires_at > ?`
      )
      .get(workItemId, actionHash, new Date().toISOString());
    return Boolean(row);
  }

  consumeApproval(
    workItemId: string,
    actionHash: string,
    options: Date | ConsumeApprovalOptions = {}
  ): StoredAuditEvent {
    return this.write(() => {
      const parsed = options instanceof Date ? { now: options } : options;
      const now = parsed.now ?? new Date();
      const consumedAt = now.toISOString();
      const row = this.db
        .prepare(
          `SELECT request_hash, status, expires_at FROM approval_records
           WHERE work_item_id = ? AND action_hash = ?`
        )
        .get(workItemId, actionHash) as unknown as
        { request_hash: string; status: string; expires_at: string } | undefined;

      if (!row) {
        throw new ControlStackError("approval_missing", `approval missing for action hash: ${actionHash}`);
      }
      if (parsed.requestHash && row.request_hash !== parsed.requestHash) {
        throw new ControlStackError("approval_request_mismatch", `approval request hash does not match: ${actionHash}`);
      }
      if (row.status !== "granted") {
        throw new ControlStackError("approval_not_granted", `approval is not granted for action hash: ${actionHash}`);
      }
      if (row.expires_at <= consumedAt) {
        throw new ControlStackError("approval_expired", `approval expired for action hash: ${actionHash}`);
      }

      const result = this.db
        .prepare(
          `UPDATE approval_records
           SET status = 'consumed', consumed_at = ?
           WHERE work_item_id = ? AND action_hash = ? AND status = 'granted'`
        )
        .run(consumedAt, workItemId, actionHash);
      if (result.changes !== 1) {
        throw new ControlStackError("approval_conflict", `approval changed while consuming: ${actionHash}`);
      }

      const event = this.appendAuditEvent(
        createEvent(
          "approval.consumed",
          { workItemId, actionHash, requestHash: row.request_hash, consumedAt, status: "consumed" },
          {
            "work_item.id": workItemId,
            "action.hash": actionHash,
            "approval.request_hash": row.request_hash
          }
        )
      );
      this.enqueueApprovalTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId,
        actionHash,
        requestHash: row.request_hash,
        actorId: "system",
        actorType: "system",
        kind: "acs.approval.consumed",
        reason: "consumed",
        status: "consumed"
      });
      return { value: event, events: [event] };
    });
  }

  startWorkItem(id: string, workerId = "local-worker", options: ClaimOptions = {}): ClaimedWorkItem {
    if (options.allowDirectStartForTests !== true) {
      throw new ControlStackError(
        "worker_claim_required",
        "direct startWorkItem is test-only; use claimNextApprovedWorkItem"
      );
    }
    assertTestOnlyStoreApiAllowed("startWorkItem direct-start path");
    const leaseToken = createLeaseToken();
    const leaseMs = options.leaseMs ?? this.leaseMs;
    return this.write(() => {
      const current = this.getRequired(id);
      if (this.getChangeSet(id))
        throw new ControlStackError(
          "change_set_mission_not_executable",
          "execute approved child operations, not their aggregate mission"
        );
      const updated = transitionWorkItem(current, "running");
      const startedAt = updated.updatedAt;
      const expiresAt = leaseExpiresAt(startedAt, leaseMs);
      const actionHash = executionActionHash(current);
      const leaseId = createId("lease");
      const result = this.db
        .prepare(
          `UPDATE work_items
           SET status = ?, updated_at = ?, worker_id = ?, started_at = ?, lease_expires_at = ?, lease_token_hash = ?
           WHERE id = ? AND status = ?`
        )
        .run(
          updated.status,
          updated.updatedAt,
          workerId,
          startedAt,
          expiresAt,
          hashLeaseToken(id, workerId, leaseToken),
          id,
          current.status
        );
      if (result.changes !== 1) {
        throw new ControlStackError("work_item_conflict", `work item changed while claiming: ${id}`);
      }
      this.insertLease({ leaseId, workItemId: id, workerId, leaseToken, actionHash, issuedAt: startedAt, expiresAt });
      const event = this.appendAuditEvent(
        workItemStatusEvent(
          updated,
          { workerId, leaseId, actionHash, leaseExpiresAt: expiresAt },
          { "worker.id": workerId, "lease.id": leaseId, "action.hash": actionHash }
        )
      );
      return {
        value: { ...updated, workerId, leaseToken, leaseId, actionHash, startedAt, leaseExpiresAt: expiresAt },
        events: [event]
      };
    });
  }

  claimNextApprovedWorkItem(workerId: string, options: ClaimOptions = {}): ClaimedWorkItem | undefined {
    return this.write(() => {
      const current = this.findNextApprovedWorkItemForWorker(workerId, options.adminApprovalActorId);
      if (!current) {
        return { value: undefined, events: [] };
      }
      if (options.executionModeFence) this.assertAdminApprovalModeFence(current.id, options);
      if (options.attemptAuthority) {
        return this.claimAttemptAuthoritatively(current, workerId, options);
      }
      if (options.allowLegacyClaimForTests !== true) {
        throw new ControlStackError(
          "attempt_authority_required",
          "legacy work-item claims are test-only; production claims require persisted attempt authority"
        );
      }
      assertTestOnlyStoreApiAllowed("claimNextApprovedWorkItem legacy claim path");
      const updated = transitionWorkItem(current, "running");
      const startedAt = updated.updatedAt;
      const leaseExpiry = leaseExpiresAt(startedAt, options.leaseMs ?? this.leaseMs);
      const leaseToken = createLeaseToken();
      const leaseHash = hashLeaseToken(updated.id, workerId, leaseToken);
      const actionHash = executionActionHash(current);
      const leaseId = createId("lease");
      const result = this.db
        .prepare(
          `UPDATE work_items
           SET status = ?, updated_at = ?, worker_id = ?, started_at = ?, lease_expires_at = ?, lease_token_hash = ?
           WHERE id = ? AND status = 'approved'`
        )
        .run(updated.status, updated.updatedAt, workerId, startedAt, leaseExpiry, leaseHash, updated.id);
      if (result.changes !== 1) {
        throw new ControlStackError("work_item_conflict", `work item changed while claiming: ${updated.id}`);
      }
      this.insertLease({
        leaseId,
        workItemId: updated.id,
        workerId,
        leaseToken,
        actionHash,
        issuedAt: startedAt,
        expiresAt: leaseExpiry
      });

      return {
        value: { ...updated, workerId, leaseToken, leaseId, actionHash, startedAt, leaseExpiresAt: leaseExpiry },
        events: [
          this.appendAuditEvent(
            workItemStatusEvent(
              updated,
              { workerId, leaseId, actionHash, leaseExpiresAt: leaseExpiry },
              { "worker.id": workerId, "lease.id": leaseId, "action.hash": actionHash }
            )
          )
        ]
      };
    });
  }

  private claimAttemptAuthoritatively(
    current: WorkItem,
    workerId: string,
    options: ClaimOptions
  ): { value: ClaimedWorkItem; events: StoredAuditEvent[] } {
    const operationPermit = this.requireActiveChangeSetOperationPermit(current.id, workerId);
    if (operationPermit) {
      const operation = this.getChangeSet(operationPermit.missionId)!.snapshot.definition.operations.find(
        (op) => op.operationId === operationPermit.operationId
      )!;
      const count = this.db
        .prepare("SELECT count(*) AS n FROM execution_attempts WHERE work_item_id = ?")
        .get(current.id) as { n: number };
      if (count.n >= operation.retry.maxAttempts)
        throw new ControlStackError("change_set_retry_limit", "approved operation attempt budget exhausted");
    }
    const authority = options.attemptAuthority;
    if (!authority) {
      throw new ControlStackError("attempt_authority_required", "persisted attempt authority is required");
    }
    const plan = this.getCurrentExecutionPlan(current.id);
    if (!plan || plan.planHash !== authority.planHash) {
      throw new ControlStackError("execution_plan_not_current", "claim plan does not match the current plan");
    }
    const admission = this.getExecutionPlanAdmission(authority.admissionId);
    if (
      !admission ||
      admission.workItemId !== current.id ||
      admission.planHash !== plan.planHash ||
      admission.policyVersion !== authority.policyVersion ||
      admission.policyDecisionHash !== authority.policyDecisionHash
    ) {
      throw new ControlStackError(
        "execution_plan_admission_mismatch",
        "claim admission does not match the current plan"
      );
    }
    if (admission.requiresApproval && !authority.approvalId) {
      throw new ControlStackError("execution_plan_approval_required", "claim requires a plan-bound approval");
    }

    const actionHash = executionActionHash(current);
    const workspaceHash = stableHash({
      domain: "acs.attempt-workspace.v1",
      workItemId: current.id,
      cwd: current.target.cwd,
      repo: current.target.repo
    });
    const inputHash = executionAttemptInputHash({
      workItemId: current.id,
      planHash: plan.planHash,
      subjectInputHash: plan.subjectInputHash,
      actionHash,
      workspaceHash
    });
    const attempt = this.createAttempt(
      { workItemId: current.id, planHash: plan.planHash, inputHash },
      { via: "domain_service" }
    );
    const leaseToken = createLeaseToken();
    const lease = this.leaseAttempt(
      {
        attemptId: attempt.attemptId,
        workItemId: current.id,
        admissionId: authority.admissionId,
        ...(authority.approvalId ? { approvalId: authority.approvalId } : {}),
        additionalApprovals: authority.additionalApprovals ?? [],
        workerId,
        leaseToken,
        policyVersion: authority.policyVersion,
        policyDecisionHash: authority.policyDecisionHash,
        ttlMs: options.leaseMs ?? this.leaseMs
      },
      { via: "domain_service" }
    );
    if (operationPermit) {
      const specification = changeSetOperationVerification(
        this.getChangeSet(operationPermit.missionId)!,
        operationPermit.operationId
      );
      if (specification)
        this.recordVerificationRequirement(
          { attemptId: attempt.attemptId, workItemId: current.id, ...specification },
          { via: "policy_gate" }
        );
    }
    const updated = transitionWorkItem(current, "running");
    const startedAt = updated.updatedAt;
    const attemptStarted = this.db
      .prepare(
        `UPDATE execution_attempts
         SET status = 'running', started_at = ?, updated_at = ?
         WHERE attempt_id = ? AND status = 'leased' AND current_fencing_epoch = ? AND claimed_by_worker_id = ?`
      )
      .run(startedAt, startedAt, attempt.attemptId, lease.fencingEpoch, workerId);
    if (attemptStarted.changes !== 1) {
      throw new ControlStackError("attempt_conflict", "attempt changed while starting");
    }
    const workItemStarted = this.db
      .prepare(
        `UPDATE work_items
         SET status = ?, updated_at = ?, worker_id = ?, started_at = ?, lease_expires_at = ?, lease_token_hash = ?
         WHERE id = ? AND status = 'approved'`
      )
      .run(
        updated.status,
        updated.updatedAt,
        workerId,
        startedAt,
        lease.expiresAt,
        hashLeaseToken(updated.id, workerId, leaseToken),
        updated.id
      );
    if (workItemStarted.changes !== 1) {
      throw new ControlStackError("work_item_conflict", `work item changed while claiming: ${updated.id}`);
    }
    this.insertLease({
      leaseId: lease.leaseId,
      workItemId: updated.id,
      workerId,
      leaseToken,
      actionHash,
      issuedAt: lease.issuedAt,
      expiresAt: lease.expiresAt
    });

    const running: ClaimedWorkItem = {
      ...updated,
      workerId,
      leaseToken,
      leaseId: lease.leaseId,
      actionHash,
      attemptId: attempt.attemptId,
      planHash: plan.planHash,
      inputHash,
      fencingEpoch: lease.fencingEpoch,
      workspaceHash,
      startedAt,
      leaseExpiresAt: lease.expiresAt
    };
    const event = this.appendAuditEvent(
      workItemStatusEvent(
        updated,
        {
          workerId,
          attemptId: attempt.attemptId,
          leaseId: lease.leaseId,
          planHash: plan.planHash,
          inputHash,
          fencingEpoch: lease.fencingEpoch,
          workspaceHash,
          actionHash,
          leaseExpiresAt: lease.expiresAt
        },
        {
          "worker.id": workerId,
          "attempt.id": attempt.attemptId,
          "lease.id": lease.leaseId,
          "plan.hash": plan.planHash,
          "action.hash": actionHash
        }
      )
    );
    return { value: running, events: [event] };
  }

  /**
   * Sibling of claimNextApprovedWorkItem that claims one exact work item by
   * id instead of "the oldest approved item", closing a TOCTOU gap where a
   * caller that inspected a specific work item (e.g. to resume a proxied
   * Desktop Commander call) could otherwise have a *different* approved
   * item silently claimed out from under it.
   *
   * expectedActionHash is defense-in-depth, not the caller's authority: it
   * must equal the executionActionHash freshly recomputed here, from the
   * row loaded inside this same write() transaction, immediately before
   * the atomic UPDATE. A caller-supplied hash that does not match current
   * canonical state is rejected; nothing about the claim is ever decided
   * from a hash the caller asserts on its own.
   */
  claimApprovedWorkItemById(
    id: string,
    expectedActionHash: string,
    workerId: string,
    options: ClaimOptions = {}
  ): ClaimedWorkItem | undefined {
    return this.write(() => {
      const row = this.db
        .prepare(`SELECT * FROM work_items WHERE id = ? AND status = 'approved'`)
        .get(id) as unknown as WorkItemRow | undefined;
      if (!row) {
        return { value: undefined, events: [] };
      }

      if (this.getChangeSet(id))
        throw new ControlStackError(
          "change_set_mission_not_executable",
          "execute approved child operations, not their aggregate mission"
        );
      const current = rowToWorkItem(row);
      const actualActionHash = executionActionHash(current);
      const assignment = this.getWorkItemAssignment(id);
      if (assignment && assignment.selectedWorkerId !== workerId) {
        throw new ControlStackError("work_item_assignment_mismatch", "work item is assigned to another worker");
      }
      this.assertAdminApprovalModeFence(id, options);
      if (!this.isWorkItemEligibleForWorker(current, workerId, options.adminApprovalActorId, false)) {
        const targetedAgents = (current.target.services ?? []).filter((agentId) => this.getRegistryAgent(agentId));
        if (targetedAgents.length > 0 && !targetedAgents.includes(workerId)) {
          throw new ControlStackError("worker_target_mismatch", "work item targets a different registered agent");
        }
        return { value: undefined, events: [] };
      }
      if (actualActionHash !== expectedActionHash) {
        throw new ControlStackError(
          "execution_action_hash_mismatch",
          `execution action hash does not match the current work item: ${id}`
        );
      }

      if (options.attemptAuthority) {
        return this.claimAttemptAuthoritatively(current, workerId, options);
      }
      if (options.allowLegacyClaimForTests !== true) {
        throw new ControlStackError(
          "attempt_authority_required",
          "legacy work-item claims are test-only; production claims require persisted attempt authority"
        );
      }

      const updated = transitionWorkItem(current, "running");
      const startedAt = updated.updatedAt;
      const leaseExpiry = leaseExpiresAt(startedAt, options.leaseMs ?? this.leaseMs);
      const leaseToken = createLeaseToken();
      const leaseHash = hashLeaseToken(updated.id, workerId, leaseToken);
      const leaseId = createId("lease");
      const result = this.db
        .prepare(
          `UPDATE work_items
           SET status = ?, updated_at = ?, worker_id = ?, started_at = ?, lease_expires_at = ?, lease_token_hash = ?
           WHERE id = ? AND status = 'approved'`
        )
        .run(updated.status, updated.updatedAt, workerId, startedAt, leaseExpiry, leaseHash, updated.id);
      if (result.changes !== 1) {
        throw new ControlStackError("work_item_conflict", `work item changed while claiming: ${updated.id}`);
      }
      this.insertLease({
        leaseId,
        workItemId: updated.id,
        workerId,
        leaseToken,
        actionHash: actualActionHash,
        issuedAt: startedAt,
        expiresAt: leaseExpiry
      });

      return {
        value: {
          ...updated,
          workerId,
          leaseToken,
          leaseId,
          actionHash: actualActionHash,
          startedAt,
          leaseExpiresAt: leaseExpiry
        },
        events: [
          this.appendAuditEvent(
            workItemStatusEvent(
              updated,
              { workerId, leaseId, actionHash: actualActionHash, leaseExpiresAt: leaseExpiry },
              { "worker.id": workerId, "lease.id": leaseId, "action.hash": actualActionHash }
            )
          )
        ]
      };
    });
  }

  /**
   * Fence active attempt leases that consume execution capacity without a durable
   * admission reservation. Such a lease cannot be capacity-accounted, so leaving it
   * alive would either over-admit (capacity consumed but unreserved) or wedge new
   * admission until natural expiry. Fencing is deterministic, single-transaction
   * and audited; afterwards the lease is no longer active and reconciliation
   * recovers without operator action.
   */
  fenceLeasesWithoutAdmissionReservation(
    input: {
      workerIds: readonly string[];
      reservedAttemptIds: ReadonlySet<string>;
      now?: Date;
    },
    options?: { busyTimeoutMs?: number }
  ): WorkItem[] {
    if (options?.busyTimeoutMs === undefined) {
      return this.fenceLeasesWithoutAdmissionReservationInTransaction(input);
    }
    // Callers on a latency-sensitive path, notably the readiness probe, must not
    // block on a contended write lock. Bound the wait so SQLITE_BUSY surfaces and the
    // caller can report the real database state instead of stalling the probe for the
    // default five seconds. The write itself stays fail-closed: if it cannot take the
    // lock it changes nothing and the caller treats reconciliation as unavailable.
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs))}`);
    try {
      return this.fenceLeasesWithoutAdmissionReservationInTransaction(input);
    } finally {
      this.db.exec("PRAGMA busy_timeout = 5000");
    }
  }

  private fenceLeasesWithoutAdmissionReservationInTransaction(input: {
    workerIds: readonly string[];
    reservedAttemptIds: ReadonlySet<string>;
    now?: Date;
  }): WorkItem[] {
    if (input.workerIds.length === 0) return [];
    return this.write(() => {
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();
      const placeholders = input.workerIds.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT l.* FROM leases l
           LEFT JOIN attempt_leases a ON a.lease_id = l.lease_id AND a.status = 'active'
           WHERE l.status = 'active' AND l.worker_id IN (${placeholders})
             AND COALESCE(a.expires_at, l.expires_at) > ?
           ORDER BY l.issued_at ASC`
        )
        .all(...input.workerIds, nowIso) as unknown as LeaseRow[];
      const fenced: WorkItem[] = [];
      for (const lease of rows) {
        const attemptLease = this.db
          .prepare(`SELECT * FROM attempt_leases WHERE lease_id = ? AND status = 'active'`)
          .get(lease.lease_id) as unknown as AttemptLeaseRow | undefined;
        const attemptId = attemptLease?.attempt_id;
        // A reserved lease is capacity-accounted; never disturb it here.
        if (attemptId && input.reservedAttemptIds.has(attemptId)) continue;
        const currentRow = this.getRowRequired(lease.work_item_id);
        // Only in-flight execution can be fenced. Anything else is reported by the
        // caller's own reconciliation rather than mutated here.
        if (currentRow.status !== "running" || currentRow.worker_id !== lease.worker_id) continue;
        const reason =
          "execution lease held capacity without a durable admission reservation; fenced by reconciliation";
        const result = this.derivedResultInput(lease, "blocked", nowIso, reason);
        if (attemptLease) {
          const fencedAttempt = this.db
            .prepare(
              `UPDATE execution_attempts
               SET status = 'unknown', terminal_at = ?, outcome_code = 'admission_reservation_missing',
                   recovery_reason = ?, updated_at = ?
               WHERE attempt_id = ? AND status = 'running'
                 AND current_fencing_epoch = ? AND claimed_by_worker_id = ?`
            )
            .run(nowIso, reason, nowIso, attemptLease.attempt_id, attemptLease.fencing_epoch, attemptLease.worker_id);
          if (fencedAttempt.changes !== 1)
            throw new ControlStackError(
              "attempt_fence_mismatch",
              `unreserved attempt lease is stale or inconsistent: ${lease.lease_id}`
            );
        }
        this.appendAuditEvent(
          createEvent(
            "attempt_lease.fenced_without_admission",
            {
              leaseId: lease.lease_id,
              attemptId: attemptId ?? null,
              workItemId: lease.work_item_id,
              workerId: lease.worker_id,
              fencingEpoch: attemptLease?.fencing_epoch ?? null,
              expiresAt: attemptLease?.expires_at ?? lease.expires_at,
              fencedAt: nowIso,
              reason
            },
            {
              "work_item.id": lease.work_item_id,
              "attempt.id": attemptId ?? "",
              "lease.id": lease.lease_id,
              "worker.id": lease.worker_id
            }
          )
        );
        // Accept the derived terminal result while the legacy lease projection is
        // still active: execution_results_binding_guard requires that binding. The
        // lease is closed immediately afterwards, which releases the capacity.
        fenced.push(
          this.acceptResultInTransaction(result, {
            now: nowIso,
            allowDerivedOutcome: true,
            allowAttemptProjection: Boolean(attemptLease)
          }).value
        );
        this.db
          .prepare(
            `UPDATE attempt_leases SET status = 'revoked', closed_at = ? WHERE lease_id = ? AND status = 'active'`
          )
          .run(nowIso, lease.lease_id);
        this.db
          .prepare(`UPDATE leases SET status = 'revoked', closed_at = ? WHERE lease_id = ? AND status = 'active'`)
          .run(nowIso, lease.lease_id);
      }
      return { value: fenced, events: [] };
    });
  }

  countActiveAttemptLeases(now = new Date(), workerIds?: readonly string[]): number {
    if (workerIds?.length === 0) return 0;
    const workerFilter = workerIds ? ` AND worker_id IN (${workerIds.map(() => "?").join(",")})` : "";
    const nowIso = now.toISOString();
    // Prefer authoritative attempt_leases, but also count legacy `leases` rows that
    // have no active attempt_leases twin (test-only legacy claims / dual projection).
    const row = this.db
      .prepare(
        `SELECT
           (
             SELECT COUNT(*) FROM attempt_leases
             WHERE status = 'active' AND expires_at > ?${workerFilter}
           ) + (
             SELECT COUNT(*) FROM leases
             WHERE status = 'active' AND expires_at > ?${workerFilter}
               AND lease_id NOT IN (
                 SELECT lease_id FROM attempt_leases WHERE status = 'active'
               )
           ) AS count`
      )
      .get(nowIso, ...(workerIds ?? []), nowIso, ...(workerIds ?? [])) as { count: number };
    return Number(row?.count ?? 0);
  }

  bindAdmissionPermit(input: {
    attemptId: string;
    workItemId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch: number;
    actionHash: string;
    planHash: string;
    inputHash: string;
    lane: "jc" | "dc";
    executionClass: "execution" | "wait";
  }): void {
    if (!["jc", "dc"].includes(input.lane) || !["execution", "wait"].includes(input.executionClass)) {
      throw new ControlStackError("admission_binding_invalid", "invalid admission capacity binding");
    }
    this.write(() => {
      const lease = this.getActiveLeaseForAttempt(input.attemptId);
      const attempt = this.getAttempt(input.attemptId);
      const item = this.getRequired(input.workItemId);
      if (
        !lease ||
        lease.status !== "active" ||
        Date.parse(lease.expiresAt) <= Date.now() ||
        lease.leaseId !== input.leaseId ||
        lease.workItemId !== input.workItemId ||
        lease.workerId !== input.workerId ||
        lease.fencingEpoch !== input.fencingEpoch ||
        lease.planHash !== input.planHash ||
        lease.inputHash !== input.inputHash ||
        attempt?.status !== "running" ||
        attempt.workItemId !== input.workItemId ||
        attempt.planHash !== input.planHash ||
        attempt.inputHash !== input.inputHash ||
        attempt.currentFencingEpoch !== input.fencingEpoch ||
        attempt.claimedByWorkerId !== input.workerId ||
        item.status !== "running" ||
        executionActionHash(item) !== input.actionHash
      ) {
        throw new ControlStackError(
          "admission_binding_invalid",
          "admission reservation does not match current lease authority"
        );
      }
      this.db
        .prepare(
          `INSERT INTO admission_permits
        (attempt_id, work_item_id, lease_id, worker_id, fencing_epoch, action_hash, plan_hash, input_hash, lane, execution_class, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.attemptId,
          input.workItemId,
          input.leaseId,
          input.workerId,
          input.fencingEpoch,
          input.actionHash,
          input.planHash,
          input.inputHash,
          input.lane,
          input.executionClass,
          new Date().toISOString()
        );
      const event = this.appendAuditEvent(
        createEvent(
          "execution_admission.bound",
          { ...input },
          { "work_item.id": input.workItemId, "attempt.id": input.attemptId }
        )
      );
      return { value: undefined, events: [event] };
    });
  }

  releaseAdmissionPermit(attemptId: string): boolean {
    return this.write(() => {
      const lease = this.getActiveLeaseForAttempt(attemptId);
      if (lease?.status === "active" && Date.parse(lease.expiresAt) > Date.now()) return { value: false, events: [] };
      const result = this.db.prepare("DELETE FROM admission_permits WHERE attempt_id = ?").run(attemptId);
      return { value: result.changes > 0, events: [] };
    });
  }

  getAdmissionPermit(attemptId: string) {
    const row = this.db.prepare(`SELECT * FROM admission_permits WHERE attempt_id = ?`).get(attemptId) as
      AdmissionPermitRow | undefined;
    return row ? mapAdmissionPermitRow(row) : undefined;
  }

  listAdmissionPermits() {
    const rows = this.db
      .prepare(`SELECT * FROM admission_permits ORDER BY created_at`)
      .all() as unknown as AdmissionPermitRow[];
    return rows.map(mapAdmissionPermitRow);
  }

  recordSystemEvent(input: {
    name: string;
    body?: Record<string, unknown>;
    attributes?: Record<string, string | number | boolean>;
  }): StoredAuditEvent {
    return this.write(() => {
      const name = requiredString(input.name, "name");
      const event = this.appendAuditEvent(createEvent(name, input.body ?? {}, input.attributes ?? {}));
      return { value: event, events: [event] };
    });
  }

  recordSystemEventOnceForWorkItem(input: {
    name: string;
    workItemId: string;
    body?: Record<string, unknown>;
    attributes?: Record<string, string | number | boolean>;
  }): StoredAuditEvent {
    return this.write(() => {
      const name = requiredString(input.name, "name");
      const workItemId = requiredString(input.workItemId, "workItemId");
      const existing = this.db
        .prepare(
          `SELECT * FROM audit_events WHERE name = ? AND json_extract(attributes, '$."work_item.id"') = ? LIMIT 1`
        )
        .get(name, workItemId) as unknown as EventRow | undefined;
      if (existing) return { value: rowToEvent(existing), events: [] };

      const attributes = { ...(input.attributes ?? {}), "work_item.id": workItemId };
      const event = this.appendAuditEvent(createEvent(name, input.body ?? {}, attributes));
      return { value: event, events: [event] };
    });
  }

  recordSystemEventOnce(input: {
    name: string;
    uniqueAttribute: string;
    body?: Record<string, unknown>;
    attributes: Record<string, string | number | boolean>;
  }): { event: StoredAuditEvent; recorded: boolean } {
    const name = requiredString(input.name, "name");
    const key = requiredString(input.uniqueAttribute, "uniqueAttribute");
    // The key becomes part of a JSON path, so only plain dotted identifiers are accepted.
    if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u.test(key)) {
      throw new ControlStackError("invalid_request", "uniqueAttribute must be a dotted identifier");
    }
    const value = input.attributes[key];
    if (typeof value !== "string" || value.length === 0) {
      throw new ControlStackError("invalid_request", `attributes must carry the unique attribute ${key} as a string`);
    }
    return this.write((): { value: { event: StoredAuditEvent; recorded: boolean }; events: StoredAuditEvent[] } => {
      const existing = this.db
        .prepare(`SELECT * FROM audit_events WHERE name = ? AND json_extract(attributes, ?) = ? LIMIT 1`)
        .get(name, `$."${key}"`, value) as unknown as EventRow | undefined;
      if (existing) return { value: { event: rowToEvent(existing), recorded: false }, events: [] };
      const event = this.appendAuditEvent(createEvent(name, input.body ?? {}, input.attributes));
      return { value: { event, recorded: true }, events: [event] };
    });
  }

  getExecutionMode(now: Date = new Date()): {
    mode: "strict" | "admin" | null;
    raw: string | null;
    updatedAt: string | null;
    updatedBy: string | null;
    reason: string | null;
    expiresAt: string | null;
    expired: boolean;
  } {
    const row = this.db
      .prepare(`SELECT mode, updated_at, updated_by, reason, sticky_admin FROM execution_mode_state WHERE id = 1`)
      .get() as { mode?: string; updated_at?: string; updated_by?: string; reason?: string } | undefined;
    if (!row || typeof row.mode !== "string") {
      return { mode: null, raw: null, updatedAt: null, updatedBy: null, reason: null, expiresAt: null, expired: false };
    }
    const updatedAt = typeof row.updated_at === "string" ? row.updated_at : null;
    const updatedBy = typeof row.updated_by === "string" ? row.updated_by : null;
    const reason = typeof row.reason === "string" ? row.reason : null;
    if (row.mode === "admin") {
      // Sticky by default: with no explicit TTL an admin row stays admin until an
      // operator explicitly disables it. A caller that asked for a bounded
      // elevation still gets the fail-safe fallback to strict once that TTL
      // elapses; the stored row is never rewritten on read.
      //
      // A row whose canonical timestamp cannot be parsed is CORRUPT, and is treated
      // as expired in BOTH modes. Honoring a sticky no-expiry row before validating
      // its timestamp would let database corruption or tampering yield indefinite
      // admin authority.
      const setAt = updatedAt === null ? Number.NaN : Date.parse(updatedAt);
      if (!Number.isFinite(setAt)) {
        return { mode: "strict", raw: "strict", updatedAt, updatedBy, reason, expiresAt: null, expired: true };
      }
      // An explicit TTL configured by this deployment always wins.
      // Otherwise the row itself decides: sticky_admin = 1 means the operator
      // enabled it under sticky semantics (no expiry); a legacy row predates that
      // marker and keeps the former one-hour bound, so an upgrade never silently
      // widens a previously time-limited elevation.
      const sticky = (row as { sticky_admin?: unknown }).sticky_admin === 1;
      const ttlMs =
        this.adminModeTtlMs !== ADMIN_MODE_NO_EXPIRY
          ? this.adminModeTtlMs
          : sticky
            ? ADMIN_MODE_NO_EXPIRY
            : LEGACY_ADMIN_MODE_TTL_MS;
      if (ttlMs === ADMIN_MODE_NO_EXPIRY) {
        return { mode: "admin", raw: "admin", updatedAt, updatedBy, reason, expiresAt: null, expired: false };
      }
      const expiresMs = setAt + ttlMs;
      if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
        return { mode: "strict", raw: "strict", updatedAt, updatedBy, reason, expiresAt: null, expired: true };
      }
      return {
        mode: "admin",
        raw: "admin",
        updatedAt,
        updatedBy,
        reason,
        expiresAt: new Date(expiresMs).toISOString(),
        expired: false
      };
    }
    const mode = row.mode === "strict" ? "strict" : null;
    return { mode, raw: row.mode, updatedAt, updatedBy, reason, expiresAt: null, expired: false };
  }

  /**
   * Persist strict mode when a stored admin row has outlived its TTL, so the lapse is
   * recorded in the audit chain. Returns true when it wrote. Safe to call repeatedly.
   */
  expireAdminModeIfDue(now: Date = new Date()): boolean {
    const current = this.getExecutionMode(now);
    if (!current.expired) return false;
    this.setExecutionMode({
      mode: "strict",
      updatedBy: "acs:admin-expiry",
      reason: "admin execution mode expired"
    });
    return true;
  }

  setExecutionMode(input: { mode: "strict" | "admin"; updatedBy: string; reason: string }): {
    mode: "strict" | "admin";
    updatedAt: string;
    updatedBy: string;
    reason: string;
  } {
    return this.write(() => {
      if (input.mode !== "strict" && input.mode !== "admin") {
        throw new ControlStackError("execution_mode_invalid", "execution mode must be strict or admin");
      }
      const updatedBy = requiredString(input.updatedBy, "updatedBy");
      const reason = requiredString(input.reason, "reason");
      const updatedAt = new Date().toISOString();
      // Only an admin elevation explicitly enabled under sticky semantics is
      // marked sticky. Enabling strict always clears the marker, so returning to
      // strict and re-enabling later re-applies the operator's current choice.
      const stickyAdmin = input.mode === "admin" && this.adminModeTtlMs === ADMIN_MODE_NO_EXPIRY ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO execution_mode_state (id, mode, updated_at, updated_by, reason, sticky_admin)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             mode = excluded.mode,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by,
             reason = excluded.reason,
             sticky_admin = excluded.sticky_admin`
        )
        .run(input.mode, updatedAt, updatedBy, reason, stickyAdmin);
      const event = this.appendAuditEvent(
        createEvent(
          "execution_mode.changed",
          { mode: input.mode, updatedBy, reason },
          {
            "execution_mode.mode": input.mode,
            "execution_mode.actor": updatedBy
          }
        )
      );
      return {
        value: { mode: input.mode, updatedAt, updatedBy, reason },
        events: [event]
      };
    });
  }

  hasGrantedApprovalBy(workItemId: string, approvedBy: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM approval_records WHERE work_item_id = ? AND approved_by = ? AND status = 'granted'`
      )
      .get(workItemId, approvedBy) as { found?: number } | undefined;
    return row?.found === 1;
  }

  hasGrantedExecutionPlanApprovalBy(workItemId: string, approvedByActorId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM execution_plan_approvals WHERE work_item_id = ? AND approved_by_actor_id = ? AND status = 'granted' LIMIT 1`
      )
      .get(workItemId, approvedByActorId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  failExpiredLeases(now = new Date()): WorkItem[] {
    return this.write(() => {
      const nowIso = now.toISOString();
      // Prefer the authoritative attempt-lease clock when dual projections exist so
      // renewals that extend attempt_leases (and legacy leases) keep expiry clear.
      const rows = this.db
        .prepare(
          `SELECT leases.*
           FROM leases
           LEFT JOIN attempt_leases
             ON attempt_leases.lease_id = leases.lease_id AND attempt_leases.status = 'active'
           WHERE leases.status = 'active'
             AND COALESCE(attempt_leases.expires_at, leases.expires_at) <= ?
           ORDER BY leases.issued_at ASC`
        )
        .all(nowIso) as unknown as LeaseRow[];
      const failed: WorkItem[] = [];
      const events: StoredAuditEvent[] = [];

      for (const lease of rows) {
        const currentRow = this.getRowRequired(lease.work_item_id);
        if (currentRow.status !== "running" || currentRow.worker_id !== lease.worker_id) {
          throw new ControlStackError(
            "lease_state_inconsistent",
            `active lease state is inconsistent: ${lease.lease_id}`
          );
        }
        const input = this.derivedResultInput(lease, "lease_expired", nowIso, "worker lease expired");
        const attemptLease = this.db
          .prepare(`SELECT * FROM attempt_leases WHERE lease_id = ? AND status = 'active'`)
          .get(lease.lease_id) as unknown as AttemptLeaseRow | undefined;
        if (attemptLease) {
          const expiredAttempt = this.db
            .prepare(
              `UPDATE execution_attempts
               SET status = 'unknown', terminal_at = ?, outcome_code = 'lease_expired',
                   recovery_reason = 'worker lease expired', updated_at = ?
               WHERE attempt_id = ? AND status = 'running'
                 AND current_fencing_epoch = ? AND claimed_by_worker_id = ?`
            )
            .run(nowIso, nowIso, attemptLease.attempt_id, attemptLease.fencing_epoch, attemptLease.worker_id);
          if (expiredAttempt.changes !== 1) {
            throw new ControlStackError("attempt_fence_mismatch", "expired attempt lease is stale or inconsistent");
          }
          const expiredAttemptLease = this.db
            .prepare(
              `UPDATE attempt_leases SET status = 'expired', closed_at = ?
               WHERE lease_id = ? AND status = 'active'`
            )
            .run(nowIso, attemptLease.lease_id);
          if (expiredAttemptLease.changes !== 1) {
            throw new ControlStackError("attempt_lease_conflict", "attempt lease changed while expiring");
          }
          events.push(
            this.appendAuditEvent(
              createEvent(
                "attempt_lease.expired",
                {
                  leaseId: attemptLease.lease_id,
                  attemptId: attemptLease.attempt_id,
                  workItemId: attemptLease.work_item_id,
                  workerId: attemptLease.worker_id,
                  fencingEpoch: attemptLease.fencing_epoch,
                  expiresAt: attemptLease.expires_at,
                  expiredAt: nowIso
                },
                {
                  "work_item.id": attemptLease.work_item_id,
                  "attempt.id": attemptLease.attempt_id,
                  "lease.id": attemptLease.lease_id,
                  "worker.id": attemptLease.worker_id
                }
              )
            )
          );
        }
        const accepted = this.acceptResultInTransaction(input, {
          now: nowIso,
          allowDerivedOutcome: true,
          allowAttemptProjection: Boolean(attemptLease)
        });
        failed.push(accepted.value);
        events.push(...accepted.events);
      }

      return { value: failed, events };
    });
  }

  submitWorkResult(input: unknown): WorkItem {
    const parsed = submitWorkResultSchema.parse(input);
    const accepted = this.write(() => {
      const result = this.acceptResultInTransaction(parsed);
      const isNewResult = result.events.some((event) => event.name === "execution_result.accepted");
      if (isNewResult) {
        const resultId = typeof result.value.result?.resultId === "string" ? result.value.result.resultId : "";
        this.enqueueResultTraceNonBlocking({
          instance: this.traceInstance,
          releaseSha: this.releaseSha,
          workItemId: parsed.workItemId,
          workerId: parsed.workerId,
          resultId,
          outcome: parsed.outcome
        });
      }
      return result;
    });
    this.enqueueObservationAfterAuthority(accepted.id);
    return accepted;
  }

  recordDerivedWorkResult(input: unknown): WorkItem {
    const parsed = submitWorkResultSchema.parse(input);
    if (parsed.outcome !== "blocked" && parsed.outcome !== "lease_expired") {
      throw new ControlStackError("result_outcome_invalid", "only ACS-derived outcomes may use this path");
    }
    const accepted = this.write(() => {
      const nowIso = new Date().toISOString();
      const attemptLease = this.db
        .prepare(`SELECT * FROM attempt_leases WHERE lease_id = ? AND status = 'active'`)
        .get(parsed.leaseId) as unknown as AttemptLeaseRow | undefined;
      if (attemptLease) {
        const terminalAttempt = this.db
          .prepare(
            `UPDATE execution_attempts
             SET status = 'failed', terminal_at = ?, outcome_code = ?, recovery_reason = ?, updated_at = ?
             WHERE attempt_id = ? AND status = 'running'
               AND current_fencing_epoch = ? AND claimed_by_worker_id = ?`
          )
          .run(
            nowIso,
            parsed.outcome,
            parsed.summary,
            nowIso,
            attemptLease.attempt_id,
            attemptLease.fencing_epoch,
            attemptLease.worker_id
          );
        if (terminalAttempt.changes !== 1) {
          throw new ControlStackError("attempt_fence_mismatch", "derived attempt result is stale or inconsistent");
        }
        const closedAttemptLease = this.db
          .prepare(
            `UPDATE attempt_leases SET status = 'consumed', closed_at = ?
             WHERE lease_id = ? AND status = 'active'`
          )
          .run(nowIso, attemptLease.lease_id);
        if (closedAttemptLease.changes !== 1) {
          throw new ControlStackError("attempt_lease_conflict", "attempt lease changed while recording derived result");
        }
      }
      const {
        attemptId: _attemptId,
        planHash: _planHash,
        inputHash: _inputHash,
        fencingEpoch: _fencingEpoch,
        ...legacyInput
      } = parsed;
      return this.acceptResultInTransaction(legacyInput, {
        now: nowIso,
        allowDerivedOutcome: true,
        allowAttemptProjection: Boolean(attemptLease)
      });
    });
    this.enqueueObservationAfterAuthority(accepted.id);
    return accepted;
  }

  claimNextObservation(now: Date = new Date()): ObservationOutboxEntry | undefined {
    return this.write(() => ({ value: claimNextObservationRow(this.db, now), events: [] }));
  }

  loadCanonicalTrace(
    workItemId: string,
    traceId: string,
    maxEvents: number = OBSERVATION_OUTBOX_MAX_PROJECTION_EVENTS
  ): CanonicalTraceEvent[] {
    const limit = boundedObservationInteger(maxEvents, OBSERVATION_OUTBOX_MAX_PROJECTION_EVENTS, 1, 1000);
    return loadCanonicalTraceRows(this.db, workItemId, traceId, limit);
  }

  completeObservation(observationId: string, completion: ObservationCompletion, now: Date = new Date()): void {
    this.write(() => {
      completeObservationRow(this.db, observationId, completion, now);
      return { value: undefined, events: [] };
    });
  }

  retryObservation(observationId: string, error: string, now: Date = new Date()): "pending" | "failed" {
    return this.write(() => ({ value: retryObservationRow(this.db, observationId, error, now), events: [] }));
  }

  getObservationCapacity(): ObservationCapacity {
    return readObservationCapacity(this.db, this.observationMaxQueued);
  }

  private enqueueObservationAfterAuthority(workItemId: string): void {
    if (!this.observationEnabled) return;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        enqueueObservationRow(
          this.db,
          {
            questionSetVersion: this.observationQuestionSetVersion,
            classifierVersion: this.observationClassifierVersion,
            maxQueued: this.observationMaxQueued,
            maxAttempts: this.observationMaxAttempts
          },
          workItemId
        );
        this.db.exec("COMMIT");
      } catch {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // The observation transaction may already be closed.
        }
      }
    } catch {
      // Observation is strictly post-authority and best effort.
    }
  }

  getExecutionResult(resultId: string): StoredExecutionResult | undefined {
    if (!resultId) return undefined;
    const row = this.db.prepare(`SELECT * FROM execution_results WHERE result_id = ?`).get(resultId) as unknown as
      ExecutionResultRow | undefined;
    return row ? rowToExecutionResult(row) : undefined;
  }

  getExecutionResultForIdempotency(idempotencyKey: string): StoredExecutionResult | undefined {
    const row = this.db
      .prepare(`SELECT * FROM execution_results WHERE idempotency_key = ?`)
      .get(idempotencyKey) as unknown as ExecutionResultRow | undefined;
    return row ? rowToExecutionResult(row) : undefined;
  }

  private acceptResultInTransaction(
    input: PersistedResultInput,
    options: { now?: string; allowDerivedOutcome?: boolean; allowAttemptProjection?: boolean } = {}
  ): { value: WorkItem; events: StoredAuditEvent[] } {
    if ((input.outcome === "blocked" || input.outcome === "lease_expired") && options.allowDerivedOutcome !== true) {
      throw new ControlStackError("result_outcome_forbidden", "ACS-derived result outcomes are not worker-submittable");
    }

    const now = options.now ?? new Date().toISOString();
    const payloadHash = resultPayloadHash(input);
    if (input.attemptId) {
      return this.acceptAttemptResultInTransaction({ ...input, attemptId: input.attemptId }, payloadHash, now);
    }
    const authoritativeLease = this.db.prepare(`SELECT 1 FROM attempt_leases WHERE lease_id = ?`).get(input.leaseId);
    if (authoritativeLease && options.allowAttemptProjection !== true) {
      throw new ControlStackError(
        "attempt_binding_required",
        "attemptId, planHash, inputHash, and fencingEpoch are required for this lease"
      );
    }
    const existingByKey = this.db
      .prepare(`SELECT * FROM execution_results WHERE idempotency_key = ?`)
      .get(input.idempotencyKey) as unknown as ExecutionResultRow | undefined;
    if (existingByKey) {
      if (existingByKey.payload_hash !== payloadHash || existingByKey.work_item_id !== input.workItemId) {
        throw new ControlStackError("result_conflict", "result idempotency key conflicts with an accepted result");
      }
      const replayed = this.getRequired(input.workItemId);
      return { value: replayed, events: [] };
    }

    const existingForWorkItem = this.db
      .prepare(`SELECT result_id FROM execution_results WHERE work_item_id = ?`)
      .get(input.workItemId) as { result_id: string } | undefined;
    if (existingForWorkItem) {
      throw new ControlStackError("result_conflict", "work item already has an accepted result");
    }

    const row = this.getRowRequired(input.workItemId);
    if (row.status !== "running") {
      throw new ControlStackError("work_item_not_running", "work item is not accepting a result");
    }
    const lease = this.db.prepare(`SELECT * FROM leases WHERE lease_id = ?`).get(input.leaseId) as unknown as
      LeaseRow | undefined;
    if (!lease) {
      throw new ControlStackError("worker_lease_missing", "active worker lease is required");
    }
    if (
      lease.work_item_id !== input.workItemId ||
      lease.worker_id !== input.workerId ||
      row.worker_id !== input.workerId
    ) {
      throw new ControlStackError("worker_lease_mismatch", "worker lease does not match the submitted result");
    }
    if (!row.lease_token_hash || !isStoredLeaseHash(row.lease_token_hash)) {
      throw new ControlStackError("worker_lease_missing", "active worker lease is required");
    }
    if (row.lease_token_hash !== lease.token_hash) {
      throw new ControlStackError("worker_lease_mismatch", "worker lease does not match the submitted result");
    }
    if (lease.action_hash !== input.actionHash) {
      throw new ControlStackError("worker_action_hash_mismatch", "worker action hash does not match the active lease");
    }
    const expiresAt = Date.parse(lease.expires_at);
    if (!Number.isFinite(expiresAt)) {
      throw new ControlStackError("lease_state_inconsistent", "worker lease expiry is invalid");
    }
    if (input.outcome === "lease_expired") {
      if (expiresAt > Date.parse(now)) {
        throw new ControlStackError("lease_state_inconsistent", "lease-expired result is not justified by lease state");
      }
    } else if (expiresAt <= Date.parse(now)) {
      throw new ControlStackError("worker_lease_expired", "worker lease has expired");
    }
    if (input.outcome === "succeeded") {
      this.requireAdvisorBeforeSuccess(input.workItemId);
    }

    const resultId = createId("res");
    const updated = {
      ...transitionWorkItem(rowToWorkItem(row), resultStatus(input.outcome), now),
      result: compactResult(input, payloadHash, now, resultId)
    };
    try {
      this.db
        .prepare(
          "INSERT INTO execution_results " +
            "(result_id, work_item_id, lease_id, worker_id, idempotency_key, action_hash, outcome, " +
            "started_at, finished_at, exit_code, summary, stdout, stderr, structured_output_json, " +
            "artifacts_json, error, resource_usage_json, simulation_metadata_json, payload_hash, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          resultId,
          input.workItemId,
          input.leaseId,
          input.workerId,
          input.idempotencyKey,
          input.actionHash,
          input.outcome,
          input.startedAt,
          input.finishedAt,
          input.exitCode ?? null,
          input.summary,
          input.stdout ?? null,
          input.stderr ?? null,
          JSON.stringify(input.structuredOutput),
          JSON.stringify(input.artifacts),
          input.error ?? null,
          input.resourceUsage ? JSON.stringify(input.resourceUsage) : null,
          JSON.stringify(input.simulationMetadata),
          payloadHash,
          now
        );
    } catch (insertError) {
      const err = insertError as NodeJS.ErrnoException;
      const isConstraintConflict = err.code === "ERR_SQLITE_ERROR" && /UNIQUE constraint failed/.test(err.message);
      // Losing the write-lock race is not a semantic conflict: the same submission
      // may simply have been committed by a concurrent writer. Resolve it exactly
      // like a uniqueness violation so the observable outcome does not depend on
      // whether SQLite happened to report SQLITE_BUSY or a UNIQUE constraint. Without
      // this, the loser surfaced a raw database error while the winner returned the
      // idempotent replay, making the contract depend on timing.
      const isWriteContention = err.code === "ERR_SQLITE_ERROR" && /SQLITE_BUSY|database is locked/i.test(err.message);
      if (isConstraintConflict || isWriteContention) {
        const existing = this.db
          .prepare("SELECT * FROM execution_results WHERE idempotency_key = ?")
          .get(input.idempotencyKey) as unknown as ExecutionResultRow | undefined;
        if (existing && existing.payload_hash === payloadHash && existing.work_item_id === input.workItemId) {
          const replayed = this.getRequired(input.workItemId);
          return { value: replayed, events: [] };
        }
        if (isWriteContention) throw insertError;
        throw new ControlStackError("result_conflict", "result idempotency key conflicts with an accepted result");
      }
      throw insertError;
    }

    const updatedWorkItem = this.db
      .prepare(
        `UPDATE work_items
         SET status = ?, updated_at = ?, result_json = ?, lease_expires_at = NULL, lease_token_hash = NULL
         WHERE id = ? AND status = 'running' AND worker_id = ?`
      )
      .run(updated.status, updated.updatedAt, JSON.stringify(updated.result), input.workItemId, input.workerId);
    if (updatedWorkItem.changes !== 1) {
      throw new ControlStackError("work_item_conflict", "work item changed while accepting the result");
    }
    const closedLease = this.db
      .prepare(`UPDATE leases SET status = ?, closed_at = ? WHERE lease_id = ? AND status = 'active'`)
      .run(input.outcome === "lease_expired" ? "expired" : "consumed", now, input.leaseId);
    if (closedLease.changes !== 1) {
      throw new ControlStackError("worker_lease_conflict", "worker lease changed while accepting the result");
    }

    const resultEvent = this.appendAuditEvent(
      createEvent(
        "execution_result.accepted",
        {
          resultId,
          workItemId: input.workItemId,
          leaseId: input.leaseId,
          workerId: input.workerId,
          actionHash: input.actionHash,
          idempotencyKey: input.idempotencyKey,
          outcome: input.outcome,
          payloadHash,
          simulationMetadata: input.simulationMetadata
        },
        {
          "work_item.id": input.workItemId,
          "lease.id": input.leaseId,
          "worker.id": input.workerId,
          "action.hash": input.actionHash,
          "execution.outcome": input.outcome
        }
      )
    );
    const statusEvent = this.appendAuditEvent(
      workItemStatusEvent(
        updated,
        { result: updated.result, resultId, leaseId: input.leaseId },
        { "lease.id": input.leaseId, "action.hash": input.actionHash, ...resultEventAttributes(updated.result ?? {}) }
      )
    );
    return { value: updated, events: [resultEvent, statusEvent] };
  }

  private acceptAttemptResultInTransaction(
    input: PersistedResultInput & { attemptId: string },
    payloadHash: string,
    now: string
  ): { value: WorkItem; events: StoredAuditEvent[] } {
    if (!input.planHash || !input.inputHash || input.fencingEpoch === undefined) {
      throw new ControlStackError(
        "attempt_binding_required",
        "attempt results require planHash, inputHash, and fencingEpoch"
      );
    }
    if (input.idempotencyKey !== stableHash({ domain: "acs.attempt-result.v1", attemptId: input.attemptId })) {
      throw new ControlStackError(
        "attempt_idempotency_mismatch",
        "result idempotency must be derived from the persisted attempt"
      );
    }

    const existing = this.db
      .prepare(`SELECT * FROM attempt_results WHERE attempt_id = ?`)
      .get(input.attemptId) as unknown as AttemptResultRow | undefined;
    if (existing) {
      if (
        existing.work_item_id !== input.workItemId ||
        existing.worker_id !== input.workerId ||
        existing.idempotency_key !== input.idempotencyKey ||
        existing.payload_hash !== payloadHash
      ) {
        throw new ControlStackError("result_conflict", "attempt result conflicts with the immutable accepted result");
      }
      return { value: this.getRequired(input.workItemId), events: [] };
    }

    const attempt = this.db
      .prepare(`SELECT * FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`)
      .get(input.attemptId, input.workItemId) as unknown as ExecutionAttemptRow | undefined;
    const lease = this.db
      .prepare(`SELECT * FROM attempt_leases WHERE lease_id = ? AND attempt_id = ? AND work_item_id = ?`)
      .get(input.leaseId, input.attemptId, input.workItemId) as unknown as AttemptLeaseRow | undefined;
    const plan = this.getCurrentExecutionPlan(input.workItemId);
    const workItem = this.getRequired(input.workItemId);
    if (!attempt || !lease) {
      throw new ControlStackError("attempt_lease_missing", "a persisted attempt lease is required");
    }
    if (!plan || plan.planHash !== attempt.plan_hash || input.planHash !== attempt.plan_hash) {
      throw new ControlStackError("attempt_plan_mismatch", "result plan does not match the persisted current plan");
    }
    const actionHash = executionActionHash(workItem);
    const workspaceHash = stableHash({
      domain: "acs.attempt-workspace.v1",
      workItemId: workItem.id,
      cwd: workItem.target.cwd,
      repo: workItem.target.repo
    });
    const recomputedInputHash = executionAttemptInputHash({
      workItemId: workItem.id,
      planHash: plan.planHash,
      subjectInputHash: plan.subjectInputHash,
      actionHash,
      workspaceHash
    });
    if (
      input.actionHash !== actionHash ||
      input.inputHash !== attempt.input_hash ||
      recomputedInputHash !== attempt.input_hash ||
      lease.input_hash !== attempt.input_hash ||
      lease.plan_hash !== attempt.plan_hash
    ) {
      throw new ControlStackError("attempt_input_mismatch", "result inputs do not match the immutable attempt");
    }
    if (
      attempt.status !== "running" ||
      attempt.claimed_by_worker_id !== input.workerId ||
      attempt.current_fencing_epoch !== input.fencingEpoch ||
      lease.worker_id !== input.workerId ||
      lease.fencing_epoch !== input.fencingEpoch ||
      lease.status !== "active"
    ) {
      throw new ControlStackError("attempt_fence_mismatch", "result lease epoch is stale or mismatched");
    }
    if (Date.parse(lease.expires_at) <= Date.parse(now)) {
      throw new ControlStackError("worker_lease_expired", "worker lease has expired");
    }
    if (input.outcome === "blocked" || input.outcome === "lease_expired") {
      throw new ControlStackError("result_outcome_forbidden", "ACS-derived outcomes cannot be submitted by a worker");
    }

    // ADR 0015 fail-closed verification guard. When a verification requirement
    // is on record for this attempt (governed attempt), a terminal `succeeded`
    // is only accepted after ACS has recorded an `attempt_accepted` verification
    // decision. This strengthens result acceptance; it does not move authority
    // out of packages/work-items. Attempts with no requirement row (the default
    // dry-run path) are unaffected.
    const changeSetPermit = this.requireActiveChangeSetOperationPermit(workItem.id, input.workerId);
    if (input.outcome === "succeeded" && !changeSetPermit) {
      const gate = this.isVerificationSatisfiedForAttempt(input.attemptId);
      if (!gate.satisfied) {
        throw new ControlStackError(
          "verification_not_satisfied",
          `attempt ${input.attemptId} cannot be accepted as succeeded: ${gate.reason}`
        );
      }
    }
    if (input.outcome === "succeeded") {
      this.requireAdvisorBeforeSuccess(input.workItemId);
    }

    const resultId = createId("attempt_result");
    this.db
      .prepare(
        `INSERT INTO attempt_results
         (result_id, attempt_id, work_item_id, lease_id, worker_id, fencing_epoch, protocol_version,
          idempotency_key, plan_hash, input_hash, outcome, outcome_certainty, started_at, finished_at,
          exit_code, summary, stdout, stderr, structured_output_json, error, resource_usage_json,
          simulation_metadata_json, payload_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'observed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        resultId,
        input.attemptId,
        input.workItemId,
        input.leaseId,
        input.workerId,
        input.fencingEpoch,
        WORKER_PROTOCOL_VERSION,
        input.idempotencyKey,
        input.planHash,
        input.inputHash,
        input.outcome,
        input.startedAt,
        input.finishedAt,
        input.exitCode ?? null,
        input.summary,
        input.stdout ?? null,
        input.stderr ?? null,
        JSON.stringify(input.structuredOutput),
        input.error ?? null,
        input.resourceUsage ? JSON.stringify(input.resourceUsage) : null,
        JSON.stringify(input.simulationMetadata),
        payloadHash,
        now
      );

    const {
      attemptId: _attemptId,
      planHash: _planHash,
      inputHash: _inputHash,
      fencingEpoch: _fencingEpoch,
      ...legacyInput
    } = input;
    const accepted = this.acceptResultInTransaction(legacyInput, { now, allowAttemptProjection: true });
    const terminalStatus =
      input.outcome === "succeeded" ? "succeeded" : input.outcome === "cancelled" ? "cancelled" : "failed";
    const terminalAttempt = this.db
      .prepare(
        `UPDATE execution_attempts
         SET status = ?, terminal_at = ?, outcome_code = ?, updated_at = ?
         WHERE attempt_id = ? AND status = 'running' AND current_fencing_epoch = ? AND claimed_by_worker_id = ?`
      )
      .run(terminalStatus, now, input.outcome, now, input.attemptId, input.fencingEpoch, input.workerId);
    if (terminalAttempt.changes !== 1) {
      throw new ControlStackError("attempt_conflict", "attempt changed while accepting its result");
    }
    const closedAttemptLease = this.db
      .prepare(
        `UPDATE attempt_leases SET status = 'consumed', closed_at = ?
         WHERE lease_id = ? AND attempt_id = ? AND fencing_epoch = ? AND status = 'active'`
      )
      .run(now, input.leaseId, input.attemptId, input.fencingEpoch);
    if (closedAttemptLease.changes !== 1) {
      throw new ControlStackError("attempt_lease_conflict", "attempt lease changed while accepting its result");
    }
    const attemptEvent = this.appendAuditEvent(
      createEvent(
        "execution_attempt.result_accepted",
        {
          attemptId: input.attemptId,
          workItemId: input.workItemId,
          leaseId: input.leaseId,
          workerId: input.workerId,
          planHash: input.planHash,
          inputHash: input.inputHash,
          fencingEpoch: input.fencingEpoch,
          idempotencyKey: input.idempotencyKey,
          outcome: input.outcome,
          payloadHash
        },
        {
          "work_item.id": input.workItemId,
          "attempt.id": input.attemptId,
          "lease.id": input.leaseId,
          "worker.id": input.workerId,
          "plan.hash": input.planHash,
          "execution.outcome": input.outcome
        }
      )
    );
    return { value: accepted.value, events: [...accepted.events, attemptEvent] };
  }

  private derivedResultInput(
    lease: LeaseRow,
    outcome: "blocked" | "lease_expired",
    finishedAt: string,
    reason: string
  ): PersistedResultInput {
    return {
      workItemId: lease.work_item_id,
      leaseId: lease.lease_id,
      workerId: lease.worker_id,
      actionHash: lease.action_hash,
      idempotencyKey: stableHash({ domain: "acs.derived-result", leaseId: lease.lease_id, outcome }),
      outcome,
      startedAt: lease.issued_at,
      finishedAt,
      summary: reason,
      structuredOutput: {},
      artifacts: [],
      simulationMetadata: { executionMode: "dry_run", simulated: true, reason }
    };
  }

  private insertLease(input: {
    leaseId: string;
    workItemId: string;
    workerId: string;
    leaseToken: string;
    actionHash: string;
    issuedAt: string;
    expiresAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO leases
         (lease_id, work_item_id, worker_id, token_hash, action_hash, issued_at, expires_at, status, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL)`
      )
      .run(
        input.leaseId,
        input.workItemId,
        input.workerId,
        hashLeaseToken(input.workItemId, input.workerId, input.leaseToken),
        input.actionHash,
        input.issuedAt,
        input.expiresAt
      );
  }

  retryWorkItem(id: string, input: RetryWorkItemInput): WorkItem {
    const reason = input.reason.trim();
    if (!reason || reason.length > 2_000) {
      throw new ControlStackError("invalid_retry_request", "retry reason must be between 1 and 2,000 characters");
    }
    return this.createLinkedWorkItem(id, "retry", input.actor, { retryReason: reason });
  }

  cloneWorkItem(id: string, input: CloneWorkItemInput): WorkItem {
    return this.createLinkedWorkItem(id, "clone", input.actor, {
      title: input.title,
      intent: input.intent,
      target: input.target,
      requestedActions: input.requestedActions,
      risk: input.risk
    });
  }

  private createLinkedWorkItem(
    sourceId: string,
    lineageType: "retry" | "clone",
    actor: string,
    overrides: {
      retryReason?: string;
      title?: string;
      intent?: string;
      target?: Record<string, unknown>;
      requestedActions?: Array<{ kind: string; description: string; params?: Record<string, unknown> }>;
      risk?: WorkItemRisk;
    }
  ): WorkItem {
    return this.write(() => {
      const source = this.getRequired(sourceId);
      if (!isTerminalStatus(source.status)) {
        throw new ControlStackError(
          "lineage_source_not_terminal",
          "retry and clone require a terminal source work item"
        );
      }
      if (lineageType === "retry" && !overrides.retryReason) {
        throw new ControlStackError("invalid_retry_request", "retry reason is required");
      }
      if (lineageType === "retry" && this.retryFence === "enforce") {
        // Retry is the other replacement path: it creates a fresh work item from the source.
        const unproven = this.unprovenExecutionAttemptId(source.id);
        if (unproven) throw unprovenExecutionError(unproven);
        // One retry in flight per source. Writes are serialized, so the check and insert are atomic.
        const inFlight = this.db
          .prepare(
            `SELECT id FROM work_items
             WHERE source_work_item_id = ? AND lineage_type = 'retry'
               AND status NOT IN ('succeeded', 'failed', 'cancelled', 'rejected')
             LIMIT 1`
          )
          .get(source.id);
        if (inFlight) throw retryInFlightError(source.id);
      }
      const created = createWorkItem({
        title: overrides.title ?? source.title,
        requester: source.requester,
        ...(source.requesterSubject ? { requesterSubject: source.requesterSubject } : {}),
        status: "pending_policy",
        intent: overrides.intent ?? source.intent,
        target: overrides.target ?? source.target,
        requestedActions: overrides.requestedActions ?? source.requestedActions,
        risk: overrides.risk ?? source.risk
      });
      const retrySequence = (source.retrySequence ?? 0) + (lineageType === "retry" ? 1 : 0);
      const linked = workItemSchema.parse({
        ...created,
        sourceWorkItemId: source.id,
        lineageType,
        ...(overrides.retryReason ? { retryReason: overrides.retryReason } : {}),
        retrySequence,
        rootWorkItemId: source.rootWorkItemId ?? source.id
      });
      this.db
        .prepare(
          `INSERT INTO work_items
           (id, title, requester, requester_subject, status, intent, target_json, requested_actions_json, risk, result_json,
            worker_id, started_at, lease_expires_at, lease_token_hash, source_work_item_id, lineage_type, retry_reason,
            retry_sequence, root_work_item_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          linked.id,
          linked.title,
          linked.requester,
          linked.requesterSubject ?? null,
          linked.status,
          linked.intent,
          JSON.stringify(linked.target),
          JSON.stringify(linked.requestedActions),
          linked.risk,
          linked.sourceWorkItemId ?? source.id,
          linked.lineageType ?? lineageType,
          linked.retryReason ?? null,
          linked.retrySequence ?? 0,
          linked.rootWorkItemId ?? source.rootWorkItemId ?? source.id,
          linked.createdAt,
          linked.updatedAt
        );
      const eventName = lineageType === "retry" ? "work_item.retried" : "work_item.cloned";
      const event = this.appendAuditEvent(
        createEvent(
          eventName,
          {
            workItemId: linked.id,
            sourceWorkItemId: source.id,
            lineageType,
            retryReason: linked.retryReason,
            retrySequence: linked.retrySequence,
            rootWorkItemId: linked.rootWorkItemId,
            actor
          },
          {
            "work_item.id": linked.id,
            "work_item.source_id": source.id,
            "work_item.lineage_type": lineageType,
            "actor.id": actor
          }
        )
      );
      const createdEvent = this.appendAuditEvent(workItemCreatedEvent(linked));
      // A parent binding that fails its integrity check throws here: the retry/clone is refused rather than
      // silently producing a child without the advisor requirement.
      const parentBindings = readAdvisorBindingsForSubject(this.db, source.id).filter((binding) => !binding.disabledAt);
      const copyEvents: StoredAuditEvent[] = [];
      for (const parentBinding of parentBindings) {
        const copied = copyAdvisorBinding(this.db, {
          parentMissionId: parentBinding.missionId,
          parentSubjectId: source.id,
          childMissionId: parentBinding.missionId === source.id ? linked.id : parentBinding.missionId,
          childSubjectId: linked.id,
          now: linked.createdAt,
          actorId: actor,
          leaseProvenance: { kind: lineageType, sourceWorkItemId: source.id }
        });
        if (copied.status === "copied" && copied.binding) {
          copyEvents.push(
            this.appendAuditEvent(
              createEvent(
                "advisory.advisor_binding_copied",
                {
                  parentSubjectId: source.id,
                  childSubjectId: linked.id,
                  missionId: copied.binding.missionId,
                  bindingHash: copied.binding.bindingHash,
                  actorId: copied.actorId ?? actor,
                  leaseProvenance: copied.leaseProvenance ?? null
                },
                { "work_item.id": linked.id, "actor.id": actor }
              )
            )
          );
        }
        if (copied.status === "not_attached") {
          copyEvents.push(
            this.appendAuditEvent(
              createEvent(
                "advisory.advisor_not_attached",
                {
                  parentSubjectId: source.id,
                  childSubjectId: linked.id,
                  code: copied.code ?? "advisor_pairing_rejected",
                  actorId: copied.actorId ?? actor,
                  leaseProvenance: copied.leaseProvenance ?? null
                },
                { "work_item.id": linked.id, "actor.id": actor }
              )
            )
          );
        }
      }
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: linked.id,
        kind: "run.received",
        actorId: "acs",
        actorType: "system",
        payload: {
          status: linked.status,
          risk: linked.risk,
          lineage_type: lineageType,
          source_work_item_id: source.id
        }
      });
      return { value: linked, events: [createdEvent, event, ...copyEvents] };
    });
  }

  /**
   * Single choke point for the advisor completion gate. Every terminal-success path for a work item
   * (result submission, transition(..., "succeeded"), completeChangeSetMission) goes through here.
   */
  private requireAdvisorBeforeSuccess(workItemId: string): void {
    const code = advisorSubjectCompletionBlockReason(this.db, workItemId);
    if (code) {
      throw new ControlStackError(code, "before_completion advisor consultation is required");
    }
  }

  close(): void {
    this.db.close();
  }

  private getRequired(id: string): WorkItem {
    const workItem = this.get(id);
    if (!workItem) {
      throw new ControlStackError("work_item_not_found", `work item not found: ${id}`);
    }
    return workItem;
  }

  private getRowRequired(id: string): WorkItemRow {
    const row = this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(id) as unknown as WorkItemRow | undefined;
    if (!row) {
      throw new ControlStackError("work_item_not_found", `work item not found: ${id}`);
    }
    return row;
  }

  private getConnectorRequired(id: string): RegisteredConnector {
    const row = this.db.prepare(`SELECT * FROM connector_records WHERE id = ?`).get(id) as unknown as
      ConnectorRow | undefined;
    if (!row) {
      throw new ControlStackError("connector_not_found", `connector not found: ${id}`);
    }
    return rowToConnector(row);
  }

  private getActorRequired(id: string): RegistryActor {
    const row = this.db.prepare(`SELECT * FROM actors WHERE id = ?`).get(id) as unknown as ActorRow | undefined;
    if (!row) {
      throw new ControlStackError("actor_not_found", `actor not found: ${id}`);
    }
    return rowToActor(row);
  }

  private getRegistryAgentBaseRequired(id: string): RegistryAgent {
    const row = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as unknown as AgentRow | undefined;
    if (!row) {
      throw new ControlStackError("agent_not_found", `agent not found: ${id}`);
    }
    return rowToAgent(row);
  }

  private getRegistryAgentRequired(id: string): RegistryAgentDetail {
    return this.agentDetail(this.getRegistryAgentBaseRequired(id));
  }

  private agentDetail(agent: RegistryAgent): RegistryAgentDetail {
    const heartbeat = this.db
      .prepare(`SELECT * FROM heartbeats WHERE agent_id = ? ORDER BY observed_at DESC, id DESC LIMIT 1`)
      .get(agent.id) as unknown as HeartbeatRow | undefined;
    return {
      ...agent,
      capabilities: this.capabilitiesForAgent(agent.id),
      ...(heartbeat ? { latestHeartbeat: rowToHeartbeat(heartbeat) } : {})
    };
  }

  private capabilitiesForAgent(agentId: string): RegistryCapability[] {
    return (
      this.db
        .prepare(`SELECT * FROM capabilities WHERE agent_id = ? ORDER BY name ASC`)
        .all(agentId) as unknown as CapabilityRow[]
    ).map(rowToCapability);
  }

  /**
   * Latest heartbeat for every agent in one statement. The inner lookup is the
   * same per-agent read `agentDetail()` uses (`ORDER BY observed_at DESC, id
   * DESC LIMIT 1`, served by `idx_heartbeats_agent_observed`), so both paths
   * agree on which heartbeat is "latest" - and unlike a window function over
   * the whole append-only table it stays index-driven as history grows.
   */
  private latestHeartbeatsByAgent(): Map<string, RegistryHeartbeat> {
    const rows = this.db
      .prepare(
        `SELECT id, agent_id, status, current_task, last_error, observed_at, actor_id
         FROM heartbeats
         WHERE id IN (
           SELECT (
             SELECT heartbeat.id
             FROM heartbeats AS heartbeat
             WHERE heartbeat.agent_id = agent.id
             ORDER BY heartbeat.observed_at DESC, heartbeat.id DESC
             LIMIT 1
           )
           FROM agents AS agent
         )`
      )
      .all() as unknown as HeartbeatRow[];
    return new Map(rows.map((row) => [row.agent_id, rowToHeartbeat(row)]));
  }

  /**
   * Every capability grouped by agent, in the same `name ASC` order the
   * per-agent read returns, so a batched listing is indistinguishable from
   * the row-by-row one.
   */
  private capabilitiesByAgent(): Map<string, RegistryCapability[]> {
    const rows = this.db.prepare(`SELECT * FROM capabilities ORDER BY name ASC`).all() as unknown as CapabilityRow[];
    const byAgent = new Map<string, RegistryCapability[]>();
    for (const row of rows) {
      const existing = byAgent.get(row.agent_id);
      if (existing) existing.push(rowToCapability(row));
      else byAgent.set(row.agent_id, [rowToCapability(row)]);
    }
    return byAgent;
  }

  private getTunnelSessionRequired(input: TunnelSessionRef): RegisteredTunnelSession {
    const row = this.db
      .prepare(
        `SELECT * FROM tunnel_sessions
         WHERE connector_id = ? AND tunnel_id = ? AND session_id = ?`
      )
      .get(input.connectorId, input.tunnelId, input.sessionId) as unknown as TunnelSessionRow | undefined;
    if (!row) {
      throw new ControlStackError("tunnel_session_not_found", `tunnel session not found: ${input.sessionId}`);
    }
    return rowToTunnelSession(row);
  }

  private transitionWithEvent(
    id: string,
    status: WorkItemStatus,
    options: {
      actorId?: string;
      workerId?: string;
      leaseMs?: number;
      leaseToken?: string;
      eventBody?: Record<string, unknown>;
      eventAttributes?: Record<string, string>;
    } = {}
  ): WorkItem {
    return this.write(() => {
      const current = this.getRequired(id);
      const actorId = options.actorId === undefined ? undefined : requiredActorId(options.actorId);
      this.assertActorOwnsActiveLease(id, actorId);
      if (current.status === "running" && status === "blocked") {
        this.assertRunningTransitionLeaseProof(id, actorId, options.leaseToken);
      }
      if (status === "succeeded") {
        this.requireAdvisorBeforeSuccess(id);
      }
      const updated = transitionWorkItem(current, status);
      const result =
        status === "running"
          ? this.db
              .prepare(
                `UPDATE work_items
                 SET status = ?, updated_at = ?, worker_id = ?, started_at = ?, lease_expires_at = ?, lease_token_hash = ?
                 WHERE id = ? AND status = ?`
              )
              .run(
                updated.status,
                updated.updatedAt,
                options.workerId ?? "local-worker",
                updated.updatedAt,
                new Date(Date.parse(updated.updatedAt) + (options.leaseMs ?? this.leaseMs)).toISOString(),
                hashLeaseToken(id, options.workerId ?? "local-worker", options.leaseToken ?? ""),
                id,
                current.status
              )
          : this.db
              .prepare(
                `UPDATE work_items
                 SET status = ?, updated_at = ?,
                     lease_expires_at = CASE WHEN status = 'running' THEN NULL ELSE lease_expires_at END,
                     lease_token_hash = CASE WHEN status = 'running' THEN NULL ELSE lease_token_hash END
                 WHERE id = ? AND status = ?`
              )
              .run(updated.status, updated.updatedAt, id, current.status);
      if (result.changes !== 1) {
        throw new ControlStackError("work_item_conflict", `work item changed while transitioning: ${id}`);
      }
      if (current.status === "running" && status !== "running") {
        this.db
          .prepare(`UPDATE leases SET status = 'revoked', closed_at = ? WHERE work_item_id = ? AND status = 'active'`)
          .run(updated.updatedAt, id);
        if (status === "cancelled") {
          this.db
            .prepare(
              `UPDATE attempt_leases SET status = 'revoked', closed_at = ? WHERE work_item_id = ? AND status = 'active'`
            )
            .run(updated.updatedAt, id);
          this.db
            .prepare(
              `UPDATE execution_attempts SET status = 'cancelled', terminal_at = ?, outcome_code = 'cancelled', updated_at = ? WHERE work_item_id = ? AND status IN ('leased', 'running', 'cancellation_requested')`
            )
            .run(updated.updatedAt, updated.updatedAt, id);
        }
      }
      const event = this.appendAuditEvent(
        workItemStatusEvent(updated, options.eventBody, {
          ...options.eventAttributes,
          ...(actorId ? { "actor.id": actorId } : {})
        })
      );
      this.enqueueWorkItemTransitionTraceNonBlocking(current, updated, {
        actorId,
        eventBody: options.eventBody
      });
      return { value: updated, events: [event] };
    });
  }

  private assertExecutionAuditAuthority(input: {
    workItemId: string;
    attemptId: string;
    leaseId: string;
    workerId: string;
    fencingEpoch?: number;
  }): number {
    const attempt = this.db
      .prepare(
        `SELECT status, current_fencing_epoch, claimed_by_worker_id
         FROM execution_attempts WHERE attempt_id = ? AND work_item_id = ?`
      )
      .get(input.attemptId, input.workItemId) as
      { status: string; current_fencing_epoch: number; claimed_by_worker_id: string | null } | undefined;
    const lease = this.db
      .prepare(
        `SELECT status, expires_at, worker_id, fencing_epoch
         FROM attempt_leases WHERE lease_id = ? AND attempt_id = ? AND work_item_id = ?`
      )
      .get(input.leaseId, input.attemptId, input.workItemId) as
      { status: string; expires_at: string; worker_id: string; fencing_epoch: number } | undefined;
    if (
      !attempt ||
      !lease ||
      attempt.current_fencing_epoch !== lease.fencing_epoch ||
      attempt.claimed_by_worker_id !== input.workerId ||
      lease.worker_id !== input.workerId ||
      (input.fencingEpoch !== undefined && lease.fencing_epoch !== input.fencingEpoch)
    ) {
      throw new ControlStackError("execution_audit_fence_stale", "execution audit authority is stale or mismatched");
    }

    const liveAttempt = ["leased", "running", "cancellation_requested"].includes(attempt.status);
    const terminalAttempt = ["succeeded", "failed", "cancelled", "unknown", "quarantined"].includes(attempt.status);
    if (liveAttempt && lease.status === "active" && Date.parse(lease.expires_at) > Date.now()) {
      return lease.fencing_epoch;
    }
    if (terminalAttempt && lease.status === "consumed") return lease.fencing_epoch;
    throw new ControlStackError("execution_audit_fence_stale", "execution audit lease is not authoritative");
  }

  private assertActorOwnsActiveLease(workItemId: string, actorId: string | undefined): void {
    if (!actorId) return;
    const lease = this.db
      .prepare(`SELECT worker_id FROM leases WHERE work_item_id = ? AND status = 'active'`)
      .get(workItemId) as { worker_id: string } | undefined;
    if (lease && lease.worker_id !== actorId) {
      throw new ControlStackError("worker_lease_actor_mismatch", "actor does not own the active worker lease");
    }
  }

  private assertRunningTransitionLeaseProof(
    workItemId: string,
    actorId: string | undefined,
    leaseToken: string | undefined
  ): void {
    if (!actorId || !leaseToken) {
      throw new ControlStackError(
        "worker_lease_proof_required",
        "blocking a running work item requires the active worker identity and lease token"
      );
    }
    const row = this.getRowRequired(workItemId);
    const lease = this.db
      .prepare("SELECT worker_id, token_hash FROM leases WHERE work_item_id = ? AND status = 'active'")
      .get(workItemId) as { worker_id: string; token_hash: string } | undefined;
    if (!lease || !row.lease_token_hash) {
      throw new ControlStackError("worker_lease_missing", "active worker lease is required");
    }
    const expectedHash = hashLeaseToken(workItemId, actorId, leaseToken);
    if (lease.worker_id !== actorId || lease.token_hash !== expectedHash || row.lease_token_hash !== expectedHash) {
      throw new ControlStackError("worker_lease_token_mismatch", "worker lease token does not match the active lease");
    }
  }

  private appendAuditEvent(event: AuditEvent): StoredAuditEvent {
    // Producer metadata is attribution only. It cannot issue or broaden authority.
    // Reserved values are injected here so a caller cannot impersonate a process.
    event = {
      ...event,
      attributes: {
        ...event.attributes,
        "acs.process.id": auditProcessId,
        "acs.process.started_at": auditProcessStartedAt,
        "acs.instance": /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(this.traceInstance)
          ? this.traceInstance
          : "unknown",
        "acs.release_sha": /^(?:[a-f0-9]{40}|unreleased)$/u.test(this.releaseSha) ? this.releaseSha : "unknown"
      }
    };
    const previousHash = this.latestAuditHash();
    this.db
      .prepare(
        `INSERT INTO audit_events (id, name, time_unix_nano, attributes, body, previous_hash, event_hash)
         VALUES (?, ?, ?, ?, ?, ?, '')`
      )
      .run(
        event.id,
        event.name,
        event.timeUnixNano,
        JSON.stringify(event.attributes),
        JSON.stringify(event.body),
        previousHash
      );
    const inserted = this.findEventById(event.id);
    this.db
      .prepare(`UPDATE audit_events SET event_hash = ? WHERE sequence = ?`)
      .run(auditEventHash(inserted), inserted.sequence);
    return this.findEventById(event.id);
  }

  private findEventById(id: string): StoredAuditEvent {
    const row = this.db.prepare(`SELECT * FROM audit_events WHERE id = ?`).get(id) as unknown as EventRow | undefined;
    if (!row) {
      throw new ControlStackError("audit_event_not_found", `audit event not found: ${id}`);
    }
    return rowToEvent(row);
  }

  private readAllEvents(): StoredAuditEvent[] {
    return (this.db.prepare(`SELECT * FROM audit_events ORDER BY sequence ASC`).all() as unknown as EventRow[]).map(
      rowToEvent
    );
  }

  private readHealth(): HealthCheck {
    try {
      this.db.prepare(`SELECT 1 AS ok`).get();
      return okHealth();
    } catch {
      return failHealth("db_read_failed");
    }
  }

  private livenessHealth(): HealthCheck {
    try {
      const now = new Date();
      const activeSessions = this.db
        .prepare(`SELECT expires_at, issued_at, last_heartbeat_at FROM tunnel_sessions WHERE status = 'active'`)
        .all() as Array<{ expires_at: string; issued_at: string; last_heartbeat_at: string | null }>;
      if (
        activeSessions.some(
          (session) =>
            !Number.isFinite(Date.parse(session.expires_at)) ||
            Date.parse(session.expires_at) <= now.getTime() ||
            isHeartbeatExpired(session.last_heartbeat_at, session.issued_at, now, this.heartbeatTtlMs)
        )
      ) {
        return failHealth("stale_liveness");
      }
      const activeAgents = this.db
        .prepare(
          `SELECT last_heartbeat_at, updated_at FROM agents
           WHERE status IN ('AVAILABLE', 'BUSY', 'DEGRADED')`
        )
        .all() as Array<{ last_heartbeat_at: string | null; updated_at: string }>;
      return activeAgents.some((agent) =>
        isHeartbeatExpired(agent.last_heartbeat_at, agent.updated_at, now, this.heartbeatTtlMs)
      )
        ? failHealth("stale_liveness")
        : okHealth();
    } catch {
      return failHealth("liveness_probe_failed");
    }
  }

  private writeHealth(): HealthCheck {
    try {
      this.db.exec("PRAGMA busy_timeout = 50");
      this.db.exec("SAVEPOINT acs_health_write");
      try {
        this.db
          .prepare(
            `UPDATE schema_migrations
             SET applied_at = applied_at
             WHERE version = (SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1)`
          )
          .run();
        this.db.exec("ROLLBACK TO acs_health_write");
        this.db.exec("RELEASE acs_health_write");
        return okHealth();
      } catch (error) {
        try {
          this.db.exec("ROLLBACK TO acs_health_write");
          this.db.exec("RELEASE acs_health_write");
        } catch {
          // best effort; a failed write probe may already have ended the savepoint.
        }
        throw error;
      }
    } catch {
      return failHealth("db_write_failed");
    } finally {
      try {
        this.db.exec("PRAGMA busy_timeout = 5000");
      } catch {
        // health checks should report the probe failure, not cleanup details.
      }
    }
  }

  withTransaction<T>(operation: () => T): T {
    return this.write(() => ({ value: operation(), events: [] }));
  }

  private enqueueWorkItemLifecycleTraceNonBlocking(input: WorkItemLifecycleTraceInput): string | null {
    const configError = this.checkTraceConfig();
    if (configError) {
      this.reportTraceFailure(input, configError.code, configError.message);
      return null;
    }
    this.db.exec("SAVEPOINT acs_lifecycle_trace_enqueue");
    try {
      const traceId = enqueueWorkItemLifecycleTraceEvent(this.db, input);
      this.db.exec("RELEASE SAVEPOINT acs_lifecycle_trace_enqueue");
      return traceId;
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT acs_lifecycle_trace_enqueue");
      this.db.exec("RELEASE SAVEPOINT acs_lifecycle_trace_enqueue");
      this.reportTraceFailure(
        input,
        error instanceof ControlStackError ? error.code : "trace_enqueue_failed",
        error instanceof Error ? error.message : "lifecycle trace enqueue failed"
      );
      return null;
    }
  }

  private enqueueWorkItemTransitionTraceNonBlocking(
    current: WorkItem,
    updated: WorkItem,
    options: { actorId?: string; eventBody?: Record<string, unknown> }
  ): void {
    const explicitActor =
      typeof options.eventBody?.actor === "string" && options.eventBody.actor.length > 0
        ? options.eventBody.actor
        : undefined;
    const actorId = explicitActor ?? options.actorId ?? "acs";
    const actorType = explicitActor ? "human" : "system";
    const basePayload = { previous_status: current.status, status: updated.status };

    if (updated.status === "needs_approval") {
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: updated.id,
        kind: "approval.requested",
        actorId: "acs",
        actorType: "system",
        payload: basePayload
      });
      return;
    }
    if (updated.status === "rejected") {
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: updated.id,
        kind: "approval.decided",
        actorId,
        actorType,
        payload: { ...basePayload, decision: "rejected" }
      });
      return;
    }
    if (updated.status === "cancelled" || updated.status === "failed") {
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: updated.id,
        kind: "run.failed",
        actorId,
        actorType,
        payload: { ...basePayload, outcome: updated.status }
      });
      return;
    }
    if (updated.status === "succeeded") {
      this.enqueueWorkItemLifecycleTraceNonBlocking({
        instance: this.traceInstance,
        releaseSha: this.releaseSha,
        workItemId: updated.id,
        kind: "run.completed",
        actorId,
        actorType,
        payload: { ...basePayload, outcome: "succeeded" }
      });
    }
  }

  private enqueueResultTraceNonBlocking(input: ResultTraceInput): string | null {
    const kind = input.outcome === "succeeded" ? "run.completed" : "run.failed";
    const configError = this.checkTraceConfig();
    if (configError) {
      this.reportTraceFailure({ kind, workItemId: input.workItemId }, configError.code, configError.message);
      return null;
    }
    this.db.exec("SAVEPOINT acs_result_trace_enqueue");
    try {
      const traceId = enqueueResultTraceEvent(this.db, input);
      this.db.exec("RELEASE SAVEPOINT acs_result_trace_enqueue");
      return traceId;
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT acs_result_trace_enqueue");
      this.db.exec("RELEASE SAVEPOINT acs_result_trace_enqueue");
      this.reportTraceFailure(
        { kind, workItemId: input.workItemId },
        error instanceof ControlStackError ? error.code : "trace_enqueue_failed",
        error instanceof Error ? error.message : "result trace enqueue failed"
      );
      return null;
    }
  }

  /** Number of trace events that failed to enqueue in this process (non-blocking). */
  getTraceEnqueueFailureCount(): number {
    return this.traceEnqueueFailures;
  }

  /**
   * Enqueues an approval trace event inside the caller's approval transaction, isolated
   * by a savepoint. ADR 0021: trace is observational evidence and a failed trace must
   * not deny an approval, so any enqueue error (identity grammar, chain conflict,
   * schema/trigger failure) rolls back only the trace rows and is reported, never
   * thrown. The approval commits without a trace row; there is still never a trace row
   * without its approval.
   */
  private enqueueApprovalTraceNonBlocking(input: ApprovalTraceInput): void {
    // Lazy producer-identity check, before any trace SQL. A bad ACS_TRACE_INSTANCE /
    // ACS_RELEASE_SHA skips the trace and is counted and reported; it never throws here.
    const configError = this.checkTraceConfig();
    if (configError) {
      this.reportTraceFailure(input, configError.code, configError.message);
      return;
    }
    this.db.exec("SAVEPOINT acs_trace_enqueue");
    try {
      enqueueApprovalTraceEvent(this.db, input);
      if (input.kind === "acs.approval.granted") {
        enqueueWorkItemLifecycleTraceEvent(this.db, {
          instance: input.instance,
          releaseSha: input.releaseSha,
          workItemId: input.workItemId,
          component: "approvals",
          kind: "approval.decided",
          actorId: input.actorId,
          actorType: input.actorType,
          payload: {
            decision: "approved",
            status: input.status,
            action_hash: input.actionHash,
            request_hash: input.requestHash
          }
        });
      }
      this.db.exec("RELEASE SAVEPOINT acs_trace_enqueue");
      return;
    } catch (error) {
      // If the savepoint cannot be unwound the transaction state is unknown; these
      // throw and fail the write rather than commit a partially written trace.
      this.db.exec("ROLLBACK TO SAVEPOINT acs_trace_enqueue");
      this.db.exec("RELEASE SAVEPOINT acs_trace_enqueue");
      this.reportTraceFailure(
        input,
        error instanceof ControlStackError ? error.code : "trace_enqueue_failed",
        error instanceof Error ? error.message : "trace enqueue failed"
      );
    }
  }

  private checkTraceConfig(): ControlStackError | null {
    if (this.traceConfigError === undefined) {
      try {
        validateTraceProducerConfig({ instance: this.traceInstance, releaseSha: this.releaseSha });
        this.traceConfigError = null;
      } catch (error) {
        this.traceConfigError =
          error instanceof ControlStackError
            ? error
            : new ControlStackError("trace_config_invalid", "trace producer config is invalid");
      }
    }
    return this.traceConfigError;
  }

  private reportTraceFailure(
    input: { kind: CanonicalTraceEventKind; workItemId: string },
    code: string,
    message: string
  ): void {
    this.traceEnqueueFailures += 1;
    const failure: TraceEnqueueFailure = {
      kind: input.kind,
      workItemId: input.workItemId,
      code,
      message: message.slice(0, 200)
    };
    try {
      this.onTraceFailure(failure);
    } catch {
      // Reporting is best effort and must never affect the approval.
    }
  }

  /** Shadow audit verification counters for this process; `backend` is absent when no shadow is configured. */
  auditShadowStatus(): {
    backend: "rust" | undefined;
    compared: number;
    incremental: number;
    skipped: number;
    failed: number;
  } {
    return { backend: this.auditShadowVerifier ? "rust" : undefined, ...this.auditShadowCounters };
  }

  /**
   * Builds the shadow comparison for one inspection. The comparison is skipped, and counted, when this connection
   * holds an open transaction, or when the audit tail (row count and last event hash) no longer matches the
   * authoritative verdict after the shadow read: the two reads would not cover the same committed audit data.
   * PRAGMA data_version is not used here because a read-only connection opening the WAL database bumps it.
   */
  private auditShadowFor(): ControlPlaneInspectionOptions["auditShadow"] {
    const verifier = this.auditShadowVerifier;
    if (!verifier) return undefined;
    return (authoritative) => {
      if (this.transactionDepth > 0) {
        this.auditShadowCounters.skipped += 1;
        return { ok: true };
      }
      // After one full comparison, only the events appended since the last agreed anchor are read by the
      // shadow (the anchor is re-validated by the core; any problem falls back to a full read). The
      // authoritative TypeScript verification above still reads the whole chain every time.
      const anchor = this.auditShadowAnchor;
      this.auditShadowAnchor = undefined;
      let shadow: CoreVerification;
      try {
        shadow =
          anchor && verifier.verifyAuditChainFromDatabaseFileAfter
            ? verifier.verifyAuditChainFromDatabaseFileAfter(this.dbPath, anchor)
            : verifier.verifyAuditChainFromDatabaseFile(this.dbPath);
      } catch {
        this.auditShadowCounters.failed += 1;
        return { ok: false, code: "audit_chain_backend_unavailable" };
      }
      const tail = this.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM audit_events) AS count,
                  (SELECT event_hash FROM audit_events ORDER BY sequence DESC LIMIT 1) AS head,
                  (SELECT sequence FROM audit_events ORDER BY sequence DESC LIMIT 1) AS sequence`
        )
        .get() as { count: number; head: string | null; sequence: number | null };
      if (tail.count !== authoritative.eventCount || (tail.head ?? "") !== authoritative.headHash) {
        this.auditShadowCounters.skipped += 1;
        return { ok: true };
      }
      const result = compareAuditShadowVerdict(authoritative, shadow);
      if (result.ok) {
        this.auditShadowCounters.compared += 1;
        if (anchor) this.auditShadowCounters.incremental += 1;
        if (tail.sequence !== null && tail.head !== null) {
          this.auditShadowAnchor = { eventCount: tail.count, sequence: tail.sequence, headHash: tail.head };
        }
      } else {
        this.auditShadowCounters.failed += 1;
      }
      return result;
    };
  }

  private readAuditDataVersion(): number {
    const row = this.db.prepare("PRAGMA data_version").get() as { data_version?: unknown } | undefined;
    const version = row?.data_version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
      throw new ControlStackError("audit_chain_invalid", "audit integrity version cannot be established");
    }
    return version;
  }

  private assertAuditIntegrityFreshForWrite(): void {
    if (!this.auditChainValid) {
      throw new ControlStackError("audit_chain_invalid", "audit chain is invalid; writes are disabled");
    }
    try {
      const version = this.readAuditDataVersion();
      const now = Date.now();
      const verifiedAgeMs = now - this.auditChainVerifiedAtMs;
      // PRAGMA data_version changes when another SQLite connection commits. Recheck
      // the complete audit history when that happens, or at least once every 30s.
      // This method runs *inside* BEGIN IMMEDIATE, so another writer cannot
      // change the audit chain between verification and the protected write.
      if (version === this.auditChainVerifiedDataVersion && verifiedAgeMs >= 0 && verifiedAgeMs < 30_000) {
        return;
      }
      const verified = verifyAuditChain(this.readAllEvents());
      if (!verified.ok) {
        throw new ControlStackError("audit_chain_invalid", "audit history failed freshness verification");
      }
      this.auditChainVerifiedDataVersion = version;
      this.auditChainVerifiedAtMs = now;
      this.readinessDatabaseChecks.auditChain = okHealth();
    } catch {
      // A failed or unavailable verifier is an authorization failure, not a
      // soft readiness warning. Keep subsequent writes fenced until rechecked.
      this.auditChainValid = false;
      this.readinessDatabaseChecks.auditChain = failHealth("audit_chain_invalid");
      throw new ControlStackError("audit_chain_invalid", "audit integrity is stale or invalid; writes are disabled");
    }
  }

  private write<T>(operation: () => { value: T; events: StoredAuditEvent[] }): T {
    if (!this.auditChainValid) {
      throw new ControlStackError("audit_chain_invalid", "audit chain is invalid; writes are disabled");
    }
    if (this.transactionDepth > 0) {
      // Participate in the enclosing transaction; events are notified only if it commits.
      const nested = operation();
      this.pendingEvents.push(...nested.events);
      return nested.value;
    }

    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    let result: { value: T; events: StoredAuditEvent[] };
    try {
      // BEGIN IMMEDIATE fences concurrent writers across the freshness check
      // and the protected mutation. Any external update requires a full replay.
      this.assertAuditIntegrityFreshForWrite();
      result = operation();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // best effort; the transaction may already have been closed by SQLite.
      }
      this.pendingEvents = [];
      throw error;
    } finally {
      this.transactionDepth = 0;
    }

    const events = [...this.pendingEvents, ...result.events];
    this.pendingEvents = [];
    for (const event of events) {
      try {
        this.onEvent(event);
      } catch {
        // Post-commit notifications are best-effort; state and audit already committed.
      }
    }

    return result.value;
  }

  private latestAuditHash(): string {
    const row = this.db.prepare(`SELECT event_hash FROM audit_events ORDER BY sequence DESC LIMIT 1`).get() as
      { event_hash: string } | undefined;
    return row?.event_hash ?? "";
  }
}

function rowToWorkItem(row: WorkItemRow): WorkItem {
  return workItemSchema.parse({
    id: row.id,
    title: row.title,
    requester: row.requester,
    ...(row.requester_subject ? { requesterSubject: row.requester_subject } : {}),
    status: row.status,
    intent: row.intent,
    target: JSON.parse(row.target_json),
    requestedActions: JSON.parse(row.requested_actions_json),
    risk: row.risk,
    ...(row.result_json ? { result: JSON.parse(row.result_json) as Record<string, unknown> } : {}),
    ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> } : {}),
    ...(row.source_work_item_id ? { sourceWorkItemId: row.source_work_item_id } : {}),
    ...(row.lineage_type ? { lineageType: row.lineage_type } : {}),
    ...(row.retry_reason ? { retryReason: row.retry_reason } : {}),
    ...(row.retry_sequence ? { retrySequence: row.retry_sequence } : {}),
    ...(row.root_work_item_id ? { rootWorkItemId: row.root_work_item_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

function rowToEvent(row: EventRow): StoredAuditEvent {
  return {
    sequence: row.sequence,
    id: row.id,
    name: row.name,
    timeUnixNano: row.time_unix_nano,
    attributes: JSON.parse(row.attributes) as StoredAuditEvent["attributes"],
    body: JSON.parse(row.body) as StoredAuditEvent["body"],
    previousHash: row.previous_hash,
    eventHash: row.event_hash
  };
}

function rowToExecutionResult(row: ExecutionResultRow): StoredExecutionResult {
  return {
    resultId: row.result_id,
    workItemId: row.work_item_id,
    leaseId: row.lease_id,
    workerId: row.worker_id,
    idempotencyKey: row.idempotency_key,
    actionHash: row.action_hash,
    outcome: row.outcome,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...(row.exit_code === null ? {} : { exitCode: row.exit_code }),
    summary: row.summary,
    ...(row.stdout === null ? {} : { stdout: row.stdout }),
    ...(row.stderr === null ? {} : { stderr: row.stderr }),
    structuredOutput: JSON.parse(row.structured_output_json) as Record<string, unknown>,
    artifacts: JSON.parse(row.artifacts_json) as Array<Record<string, unknown>>,
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.resource_usage_json === null
      ? {}
      : { resourceUsage: JSON.parse(row.resource_usage_json) as Record<string, unknown> }),
    simulationMetadata: JSON.parse(row.simulation_metadata_json) as Record<string, unknown>,
    payloadHash: row.payload_hash,
    createdAt: row.created_at
  };
}

function rowToExecutionPlan(row: ExecutionPlanRow): ExecutionPlanRecord {
  const definition = JSON.parse(row.definition_json) as unknown;
  // Recompute rather than trust the stored hash: a row surviving restart or
  // persisted-state tampering could carry a definition that no longer matches
  // its recorded plan_hash, silently defeating the content-addressed binding
  // that approvals and admissions are keyed on. Fail closed on mismatch.
  const recomputedHash = executionPlanHash(definition);
  if (recomputedHash !== row.plan_hash) {
    throw new ControlStackError(
      "execution_plan_hash_mismatch",
      `stored execution plan ${row.plan_id} does not reproduce its recorded hash`
    );
  }
  return executionPlanRecordSchema.parse({
    planId: row.plan_id,
    workItemId: row.work_item_id,
    planNumber: row.plan_number,
    definition,
    planHash: recomputedHash,
    subjectInputHash: row.subject_input_hash,
    createdByActorId: row.created_by_actor_id,
    createdAt: row.created_at
  });
}

function rowToExecutionPlanAdmission(row: ExecutionPlanAdmissionRow): ExecutionPlanAdmission {
  return executionPlanAdmissionSchema.parse({
    admissionId: row.admission_id,
    workItemId: row.work_item_id,
    planId: row.plan_id,
    planHash: row.plan_hash,
    policyVersion: row.policy_version,
    policyDecisionHash: row.policy_decision_hash,
    requiresApproval: row.requires_approval === 1,
    admittedByActorId: row.admitted_by_actor_id,
    admittedAt: row.admitted_at
  });
}

function rowToExecutionPlanApproval(row: ExecutionPlanApprovalRow): ExecutionPlanApproval {
  return executionPlanApprovalSchema.parse({
    approvalId: row.approval_id,
    workItemId: row.work_item_id,
    planId: row.plan_id,
    planHash: row.plan_hash,
    actionHash: row.action_hash,
    requestHash: row.request_hash,
    approvedByActorId: row.approved_by_actor_id,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.consumed_at === null ? {} : { consumedAt: row.consumed_at }),
    ...(row.invalidated_at === null ? {} : { invalidatedAt: row.invalidated_at }),
    ...(row.invalidation_reason === null ? {} : { invalidationReason: row.invalidation_reason })
  });
}

function rowToActorRoutingDecision(row: RoutingDecisionRow): ActorRoutingDecision {
  return actorRoutingDecisionSchema.parse({
    decisionId: row.decision_id,
    workItemId: row.work_item_id,
    ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
    ...(row.selected_actor_id === null ? {} : { selectedActorId: row.selected_actor_id }),
    eligible: JSON.parse(row.eligible_json),
    excluded: JSON.parse(row.excluded_json),
    scores: JSON.parse(row.scores_json),
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at
  });
}

const ROUTING_ENRICHMENT_COLUMNS = [
  "executor_class",
  "strategy",
  "strategy_source",
  "model_class",
  "parallelism",
  "verification_required",
  "checkpoint_policy",
  "retry_policy",
  "reasons_json",
  "deterministic_evidence_json",
  "enrichment_version"
] as const satisfies ReadonlyArray<keyof AuthoritativeEvidenceRow>;

/** Columns every enriched write populates. The rest (model_class, checkpoint_policy, retry_policy) are optional. */
const REQUIRED_ROUTING_ENRICHMENT_COLUMNS = [
  "executor_class",
  "strategy",
  "strategy_source",
  "parallelism",
  "verification_required",
  "reasons_json",
  "deterministic_evidence_json",
  "enrichment_version"
] as const satisfies ReadonlyArray<keyof AuthoritativeEvidenceRow>;

/**
 * Only a row with every enrichment column NULL is a legacy (pre-056) row. A partially enriched row is corrupt
 * and fails closed rather than being silently resumed as an unenriched route.
 */
function routingEnrichmentState(row: AuthoritativeEvidenceRow): "legacy" | "enriched" {
  const present = ROUTING_ENRICHMENT_COLUMNS.filter((column) => row[column] !== null);
  if (present.length === 0) return "legacy";
  const missing = REQUIRED_ROUTING_ENRICHMENT_COLUMNS.filter((column) => row[column] === null);
  if (missing.length > 0) {
    throw new ControlStackError(
      "routing_evidence_enrichment_incomplete",
      `routing evidence ${row.decision_id} has partial enrichment; missing ${missing.join(", ")}`
    );
  }
  return "enriched";
}

function rowToAuthoritativeRoutingEvidence(row: AuthoritativeEvidenceRow): AuthoritativeRoutingEvidence {
  return authoritativeRoutingEvidenceSchema.parse({
    decisionId: row.decision_id,
    workItemId: row.work_item_id,
    ...(row.mission_id === null ? {} : { missionId: row.mission_id }),
    ...(row.operation_id === null ? {} : { operationId: row.operation_id }),
    ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
    ...(row.selected_actor_id === null ? {} : { selectedActorId: row.selected_actor_id }),
    decision: row.decision,
    source: row.source,
    reasonCode: row.reason_code,
    ...(row.fallback_reason === null ? {} : { fallbackReason: row.fallback_reason }),
    ...(row.confidence === null ? {} : { confidence: row.confidence }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.lane === null ? {} : { lane: row.lane }),
    routerVersion: row.router_version,
    promptVersion: row.prompt_version,
    eligible: JSON.parse(row.eligible_json) as string[],
    excluded: JSON.parse(row.excluded_json) as Record<string, string[]>,
    scores: JSON.parse(row.scores_json) as Record<string, number>,
    candidates: JSON.parse(row.candidate_json) as string[],
    constraints: JSON.parse(row.constraints_json) as Record<string, unknown>,
    normalizedDecision: JSON.parse(row.normalized_decision_json) as Record<string, unknown>,
    ...(routingEnrichmentState(row) === "legacy"
      ? {}
      : {
          enrichment: {
            executorClass: row.executor_class,
            strategy: row.strategy,
            strategySource: row.strategy_source,
            ...(row.model_class === null ? {} : { modelClass: row.model_class }),
            parallelism: row.parallelism,
            verificationRequired: row.verification_required === 1,
            ...(row.checkpoint_policy === null ? {} : { checkpointPolicy: row.checkpoint_policy }),
            ...(row.retry_policy === null ? {} : { retryPolicy: row.retry_policy }),
            reasons: JSON.parse(row.reasons_json!) as unknown[],
            deterministicEvidence: JSON.parse(row.deterministic_evidence_json!) as unknown[],
            version: row.enrichment_version
          }
        }),
    ...(row.supersedes_decision_id === null ? {} : { supersedesDecisionId: row.supersedes_decision_id }),
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at
  });
}

function rowToRouteShadowObservation(row: RouteShadowRow): RouteShadowObservation {
  return routeShadowObservationSchema.parse({
    observationId: row.observation_id,
    decisionId: row.decision_id,
    workItemId: row.work_item_id,
    ...(row.mission_id === null ? {} : { missionId: row.mission_id }),
    source: row.source,
    mode: row.mode,
    status: row.status,
    ...(row.recommended_executor_id === null ? {} : { recommendedExecutorId: row.recommended_executor_id }),
    ...(row.confidence === null ? {} : { confidence: row.confidence }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.failure_reason === null ? {} : { failureReason: row.failure_reason }),
    ...(row.authoritative_executor_id === null ? {} : { authoritativeExecutorId: row.authoritative_executor_id }),
    authoritativeSource: row.authoritative_source,
    ...(row.agrees === null ? {} : { agrees: row.agrees === 1 }),
    ...(row.latency_ms === null ? {} : { latencyMs: row.latency_ms }),
    ...(row.question_set_version === null ? {} : { questionSetVersion: row.question_set_version }),
    candidates: JSON.parse(row.candidate_json) as string[],
    ...(row.probabilities_json === null
      ? {}
      : { probabilities: JSON.parse(row.probabilities_json) as Record<string, number> }),
    createdAt: row.created_at
  });
}

function rowToRoutingExecutionOutcome(row: RoutingOutcomeRow): RoutingExecutionOutcome {
  return routingExecutionOutcomeSchema.parse({
    outcomeId: row.outcome_id,
    decisionId: row.decision_id,
    executorId: row.executor_id,
    ...(row.model === null ? {} : { model: row.model }),
    latencyMs: row.latency_ms,
    success: row.success === 1,
    timedOut: row.timed_out === 1,
    ...(row.verification_result === null ? {} : { verificationResult: row.verification_result }),
    ...(row.tests_result === null ? {} : { testsResult: row.tests_result }),
    retryCount: row.retry_count,
    ...(row.actual_strategy === null ? {} : { actualStrategy: row.actual_strategy }),
    ...(row.tool_calls === null ? {} : { toolCalls: row.tool_calls }),
    ...(row.model_tokens === null ? {} : { modelTokens: row.model_tokens }),
    ...(row.cost_micro_usd === null ? {} : { costMicroUsd: row.cost_micro_usd }),
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at
  });
}

function rowToActorReliability(row: ReliabilityRow): ActorReliability {
  return actorReliabilitySchema.parse({
    actorId: row.actor_id,
    successCount: row.success_count,
    failureCount: row.failure_count,
    updatedAt: row.updated_at
  });
}

function rowToExecutionAttempt(row: ExecutionAttemptRow): ExecutionAttempt {
  return executionAttemptSchema.parse({
    attemptId: row.attempt_id,
    workItemId: row.work_item_id,
    planId: row.plan_id,
    planHash: row.plan_hash,
    attemptNumber: row.attempt_number,
    protocolVersion: row.protocol_version,
    inputHash: row.input_hash,
    status: row.status,
    currentFencingEpoch: row.current_fencing_epoch,
    ...(row.claimed_by_worker_id === null ? {} : { claimedByWorkerId: row.claimed_by_worker_id }),
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

function rowToAttemptLease(row: AttemptLeaseRow): AttemptLease {
  return attemptLeaseSchema.parse({
    leaseId: row.lease_id,
    attemptId: row.attempt_id,
    workItemId: row.work_item_id,
    admissionId: row.admission_id,
    ...(row.approval_id === null ? {} : { approvalId: row.approval_id }),
    workerId: row.worker_id,
    tokenHash: row.token_hash,
    planHash: row.plan_hash,
    inputHash: row.input_hash,
    fencingEpoch: row.fencing_epoch,
    protocolVersion: row.protocol_version,
    policyVersion: row.policy_version,
    policyDecisionHash: row.policy_decision_hash,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    maxExpiresAt: row.max_expires_at,
    lastRenewedAt: row.last_renewed_at,
    status: row.status,
    ...(row.closed_at === null ? {} : { closedAt: row.closed_at })
  });
}

function mapAdmissionPermitRow(row: AdmissionPermitRow) {
  return {
    attemptId: row.attempt_id,
    workItemId: row.work_item_id,
    leaseId: row.lease_id,
    workerId: row.worker_id,
    fencingEpoch: row.fencing_epoch,
    actionHash: row.action_hash,
    planHash: row.plan_hash,
    inputHash: row.input_hash,
    lane: row.lane,
    executionClass: row.execution_class,
    createdAt: row.created_at
  };
}

function rowToWorkspaceAllocation(row: WorkspaceAllocationRow): WorkspaceAllocation {
  return workspaceAllocationSchema.parse({
    allocationId: row.allocation_id,
    workItemId: row.work_item_id,
    attemptId: row.attempt_id,
    leaseId: row.lease_id,
    workerId: row.worker_id,
    fencingEpoch: row.fencing_epoch,
    hostPath: row.host_path,
    branch: row.branch,
    baseRef: row.base_ref,
    status: row.status,
    createdAt: row.created_at,
    ...(row.torn_down_at === null ? {} : { tornDownAt: row.torn_down_at }),
    cleanupAttempts: row.cleanup_attempts,
    ...(row.cleanup_requested_at === null ? {} : { cleanupRequestedAt: row.cleanup_requested_at }),
    ...(row.cleanup_last_error === null ? {} : { cleanupLastError: row.cleanup_last_error })
  });
}

function rowToSchedulerFiring(row: SchedulerFiringRow): SchedulerFiring {
  return schedulerFiringSchema.parse({
    firingId: row.firing_id,
    scheduleId: row.schedule_id,
    scheduledFiringTime: row.scheduled_firing_time,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    ...(row.work_item_id === null ? {} : { workItemId: row.work_item_id }),
    claimedAt: row.claimed_at,
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at })
  });
}

function normalizeEventLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_EVENT_LIMIT;
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new ControlStackError("invalid_event_query", "limit must be a positive integer");
  }
  return Math.min(limit, MAX_EVENT_LIMIT);
}

function resultEventAttributes(result: Record<string, unknown>): Record<string, string> {
  const executionMode = result.executionMode ?? result.execution_mode;
  return typeof executionMode === "string" ? { "execution.mode": executionMode } : {};
}

function resultStatus(outcome: ResultOutcome): WorkItemStatus {
  switch (outcome) {
    case "succeeded":
      return "succeeded";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "blocked";
    case "failed":
    case "worker_infrastructure_failure":
    case "lease_expired":
      return "failed";
  }
}

const TERMINAL_WORK_ITEM_STATUSES: readonly WorkItemStatus[] = ["succeeded", "failed", "cancelled", "rejected"];

function isTerminalStatus(status: WorkItemStatus): boolean {
  return TERMINAL_WORK_ITEM_STATUSES.includes(status);
}

const REVIEWER_CREDENTIAL_ENGINE = /^acs-credential:([A-Za-z0-9][A-Za-z0-9._:@/-]{0,255})$/u;

/**
 * The credential id inside a server-written verifier engine id (`acs-credential:<credential id>`), or undefined when
 * the value is not in that exact format. Callers must still resolve the id to a configured credential.
 */
export function reviewerCredentialIdFromEngineId(value: string): string | undefined {
  return REVIEWER_CREDENTIAL_ENGINE.exec(value)?.[1];
}

function resolveReviewEngineId(value: string, exists: ((credentialId: string) => boolean) | undefined): string {
  const credentialId = reviewerCredentialIdFromEngineId(value);
  if (credentialId === undefined || !exists || !exists(credentialId))
    throw new ControlStackError("review_engine_unknown", "verifier engine does not resolve to a known credential");
  return value;
}

/**
 * Recompute a stored execution result's payload hash from its canonical fields, with the same function the
 * store used at ingest. A receipt binds this recomputed value, never the stored `payloadHash` column alone.
 */
export function storedExecutionResultPayloadHash(result: StoredExecutionResult): string {
  return resultPayloadHash({
    workItemId: result.workItemId,
    leaseId: result.leaseId,
    workerId: result.workerId,
    actionHash: result.actionHash,
    idempotencyKey: result.idempotencyKey,
    outcome: result.outcome,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    exitCode: result.exitCode ?? null,
    summary: result.summary,
    stdout: result.stdout,
    stderr: result.stderr,
    structuredOutput: result.structuredOutput,
    artifacts: result.artifacts,
    error: result.error,
    resourceUsage: result.resourceUsage,
    simulationMetadata: result.simulationMetadata
  } as PersistedResultInput);
}

function resultPayloadHash(input: PersistedResultInput): string {
  return stableHash({
    domain: "acs.execution-result",
    workItemId: input.workItemId,
    leaseId: input.leaseId,
    workerId: input.workerId,
    actionHash: input.actionHash,
    idempotencyKey: input.idempotencyKey,
    outcome: input.outcome,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    exitCode: input.exitCode ?? null,
    summary: input.summary,
    stdout: input.stdout ?? null,
    stderr: input.stderr ?? null,
    structuredOutput: input.structuredOutput,
    artifacts: input.artifacts,
    error: input.error ?? null,
    resourceUsage: input.resourceUsage ?? null,
    simulationMetadata: input.simulationMetadata
  });
}

function compactResult(
  input: PersistedResultInput,
  payloadHash: string,
  recordedAt: string,
  resultId: string
): Record<string, unknown> {
  return {
    resultId,
    leaseId: input.leaseId,
    workerId: input.workerId,
    actionHash: input.actionHash,
    idempotencyKey: input.idempotencyKey,
    outcome: input.outcome,
    summary: input.summary,
    executionMode: input.simulationMetadata.executionMode,
    payloadHash,
    recordedAt,
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.error === undefined ? {} : { error: input.error })
  };
}

function okHealth(): HealthCheck {
  return { ok: true };
}

function failHealth(code: string): HealthCheck {
  return { ok: false, code };
}

function rowToConnector(row: ConnectorRow): RegisteredConnector {
  return {
    id: row.id,
    displayName: row.display_name,
    publicKeyPem: row.public_key_pem,
    allowedScopes: JSON.parse(row.allowed_scopes_json) as string[],
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToActor(row: ActorRow): RegistryActor {
  return {
    id: row.id,
    actorType: row.actor_type,
    displayName: row.display_name,
    ...(row.external_ref ? { externalRef: row.external_ref } : {}),
    createdAt: row.created_at
  };
}

function rowToAgent(row: AgentRow): RegistryAgent {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    acpRole: row.acp_role,
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.endpoint ? { endpoint: row.endpoint } : {}),
    status: row.status,
    ...(row.last_heartbeat_at ? { lastHeartbeatAt: row.last_heartbeat_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByActorId: row.created_by_actor_id,
    updatedByActorId: row.updated_by_actor_id
  };
}

function rowToCapability(row: CapabilityRow): RegistryCapability {
  return {
    id: row.id,
    agentId: row.agent_id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    ...(row.input_schema ? { inputSchema: JSON.parse(row.input_schema) as Record<string, unknown> } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByActorId: row.created_by_actor_id,
    updatedByActorId: row.updated_by_actor_id
  };
}

function rowToHeartbeat(row: HeartbeatRow): RegistryHeartbeat {
  return {
    id: row.id,
    agentId: row.agent_id,
    status: row.status,
    ...(row.current_task ? { currentTask: row.current_task } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    observedAt: row.observed_at,
    actorId: row.actor_id
  };
}

function rowToTunnelSession(row: TunnelSessionRow): RegisteredTunnelSession {
  return {
    connectorId: row.connector_id,
    tunnelId: row.tunnel_id,
    sessionId: row.session_id,
    status: row.status,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    ...(row.last_heartbeat_at ? { lastHeartbeatAt: row.last_heartbeat_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToTunnelSessionAuthorization(row: TunnelSessionJoinRow): TunnelSessionAuthorizationRecord {
  return {
    ...rowToTunnelSession(row),
    publicKeyPem: row.public_key_pem,
    scopes: JSON.parse(row.allowed_scopes_json) as string[],
    connectorStatus: row.connector_status
  };
}

function createLeaseToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashLeaseToken(workItemId: string, workerId: string, leaseToken: string): string {
  return stableHash({ leaseToken, workItemId, workerId });
}

function isStoredLeaseHash(value: string | null): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function leaseExpiresAt(startedAt: string, leaseMs: number): string {
  return new Date(Date.parse(startedAt) + leaseMs).toISOString();
}

export function approvalRequestHash(workItemId: string, actionHash: string): string {
  return stableHash({ actionHash, workItemId });
}

function uniqueNonEmpty(values: string[], field: string): string[] {
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (!unique.length) {
    throw new ControlStackError("invalid_connector_registration", `${field} must not be empty`);
  }
  return unique;
}

function requiredString(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ControlStackError("invalid_agent_registration", `${field} must not be empty`);
  }
  return trimmed;
}

function requiredActorId(value: string | undefined): string {
  const actorId = value?.trim();
  if (!actorId) {
    throw new ControlStackError("actor_required", "actorId is required");
  }
  return actorId;
}

function optionalString(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function redactedOptionalString(value: string | null | undefined): string | null {
  const normalized = optionalString(value);
  if (normalized === null) return null;
  const redacted = redactValue(normalized);
  return typeof redacted === "string" ? redacted : "[redacted]";
}

const MAX_PERSISTED_COMMAND_OUTPUT_CHARS = 32_000;

/**
 * Validation command stdout/stderr may contain secrets the canonical
 * redaction heuristic doesn't recognize (an arbitrary internal credential
 * format, for instance) - so beyond redacting known patterns, this also
 * bounds what's kept, on the theory that unbounded raw process output is
 * itself an unsafe stream to persist durably regardless of content.
 */
function redactedBoundedOutput(value: string | null | undefined): string | null {
  const redacted = redactedOptionalString(value);
  if (redacted === null) return null;
  return redacted.length > MAX_PERSISTED_COMMAND_OUTPUT_CHARS
    ? `${redacted.slice(0, MAX_PERSISTED_COMMAND_OUTPUT_CHARS)}\n[truncated]`
    : redacted;
}

function normalizeInputSchema(value: Record<string, unknown> | undefined): string | null {
  if (value === undefined) return null;
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new ControlStackError("invalid_agent_registration", "inputSchema must be a JSON object");
  }
  const serialized = JSON.stringify(value);
  if (!serialized) {
    throw new ControlStackError("invalid_agent_registration", "inputSchema must be JSON serializable");
  }
  JSON.parse(serialized);
  return serialized;
}

function boundedObservationInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new TypeError("invalid observation bound");
  }
  return resolved;
}

function assertOneOf<T extends string>(value: string, allowed: readonly T[], field: string): asserts value is T {
  if (!allowed.includes(value as T)) {
    throw new ControlStackError("invalid_agent_registration", `${field} is not supported`);
  }
}

/**
 * The second, environment-level gate for every *ForTests escape hatch in
 * this file: a caller passing the opt-in boolean is not, by itself, proof
 * of a test context - an accidental or compromised internal production
 * caller could pass it too. This makes the legacy/direct-start bypass
 * paths categorically unreachable wherever NODE_ENV=production is set
 * (every real deployment), regardless of what flag value a caller passes,
 * mirroring the same idiom apps/worker's assertDryRunExecutionMode already
 * uses for the equivalent production/test boundary.
 */
function assertTestOnlyStoreApiAllowed(apiName: string, nodeEnv = process.env.NODE_ENV): void {
  if (nodeEnv === "production") {
    throw new ControlStackError("test_only_api_disabled_in_production", `${apiName} is disabled in production`);
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const sqliteError = error as NodeJS.ErrnoException & { errstr?: string };
  return (
    sqliteError.code === "ERR_SQLITE_ERROR" &&
    /SQLITE_BUSY|database is locked/i.test(`${sqliteError.message} ${sqliteError.errstr ?? ""}`)
  );
}

function requirePrivilegedTransition(options: PrivilegedTransitionOptions | undefined, transition: string): void {
  if (!options) {
    throw new ControlStackError(
      "policy_gate_required",
      `${transition} transition requires a policy or domain service path`
    );
  }
}

function assertFutureIso(value: string, now: string, field: string): void {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp <= Date.parse(now)) {
    throw new ControlStackError("invalid_tunnel_session", `${field} must be a future ISO timestamp`);
  }
}

function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyPem).digest("base64url");
}

function defaultTraceFailureReporter(failure: TraceEnqueueFailure): void {
  process.stderr.write(
    `${JSON.stringify({
      level: "warn",
      event: "trace_outbox_enqueue_failed",
      kind: failure.kind,
      work_item_id: failure.workItemId,
      code: failure.code
    })}\n`
  );
}

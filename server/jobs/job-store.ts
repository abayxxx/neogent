import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  type FileHandle,
  link,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  ACTION_EXECUTION_STATUSES,
  ACTION_TYPES,
  type ActionExecutionRecord,
  type AgentExecutionRecord,
  type ApprovalStatus,
  type AuditEventKind,
  issueClassificationSchema,
  JOB_OUTCOMES,
  JOB_STATES,
  jobStateTransitionSchema,
  type NormalizedJiraIssue,
  normalizedJiraIssueSchema,
  RUNNER_RESULT_STATUSES,
  validationCommandResultSchema,
  workspaceRecoveryInstructionsSchema,
} from "../../shared/contracts.ts";
import {
  type ApprovalBinding,
  ApprovalMismatchError,
  canonicalApprovalDigest,
  canonicalJson,
  validateApprovalBinding,
} from "./approval.ts";
import {
  boundedAuditDetails,
  capUtf8Output,
  redactNormalizedJiraIssue,
  redactValue,
} from "./redaction.ts";
import { transitionJobState } from "./state-machine.ts";

const STATE_VERSION = 1 as const;
const STATE_FILE = "jobs.v1.json";
const LOCK_FILE = "jobs.v1.lock";
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "consumed", "stale"]);
const storedJobSchema = z
  .object({
    id: z.string().min(1),
    requestId: z.string().min(1),
    issueKey: z.string().min(1),
    issue: normalizedJiraIssueSchema.optional(),
    state: z.enum(JOB_STATES),
    classification: issueClassificationSchema.optional(),
    execution: z
      .object({
        backend: z.enum(["codex-cli", "claude-code", "direct-api"]),
        status: z.enum(RUNNER_RESULT_STATUSES),
        worktreeHead: z.string().min(1).max(256).optional(),
        patchDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .optional(),
        patchPreview: z.string().max(DEFAULT_MAX_OUTPUT_BYTES).optional(),
        patchTruncated: z.boolean().optional(),
        summary: z.string().max(DEFAULT_MAX_OUTPUT_BYTES),
        validations: z.array(validationCommandResultSchema).max(16),
        recovery: workspaceRecoveryInstructionsSchema.optional(),
      })
      .strict()
      .optional(),
    outcome: z.enum(JOB_OUTCOMES).optional(),
    completedActions: z.array(z.enum(ACTION_TYPES)).default([]),
    transitions: z.array(jobStateTransitionSchema),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
const storedApprovalSchema = z
  .object({
    id: z.string().min(1),
    jobId: z.string().min(1),
    requestId: z.string().min(1),
    action: z.enum(ACTION_TYPES),
    target: z.string().min(1),
    payloadDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    payload: z.json().optional(),
    worktreeHead: z.string().min(1),
    status: approvalStatusSchema,
    requestedAt: z.string().datetime({ offset: true }),
    decidedAt: z.string().datetime({ offset: true }).optional(),
    consumedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
const storedActionSchema = z
  .object({
    jobId: z.string().min(1),
    action: z.enum(ACTION_TYPES),
    idempotencyKey: z.string().min(1).max(512),
    payloadDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    status: z.enum(ACTION_EXECUTION_STATUSES),
    startedAt: z.string().datetime({ offset: true }),
    finishedAt: z.string().datetime({ offset: true }).optional(),
    detail: z.string().max(DEFAULT_MAX_OUTPUT_BYTES).optional(),
  })
  .strict();
const auditKindSchema = z.enum([
  "job_state_changed",
  "classification_recorded",
  "approval_requested",
  "approval_decided",
  "action_started",
  "action_completed",
  "action_failed",
  "action_uncertain",
  "runner_result_recorded",
  "job_cancelled",
]);
const auditValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const storedAuditSchema = z
  .object({
    id: z.string().min(1),
    jobId: z.string().min(1).optional(),
    kind: auditKindSchema,
    occurredAt: z.string().datetime({ offset: true }),
    summary: z.string().min(1),
    details: z.record(z.string(), auditValueSchema),
    previousHash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();
const snapshotSchema = z
  .object({
    version: z.literal(STATE_VERSION),
    revision: z.number().int().nonnegative(),
    jobs: z.record(z.string(), storedJobSchema),
    approvals: z.record(z.string(), storedApprovalSchema),
    actions: z.record(z.string(), storedActionSchema).default({}),
    audit: z.array(storedAuditSchema),
  })
  .strict();

export type StoredJob = z.infer<typeof storedJobSchema>;
export type StoredApproval = z.infer<typeof storedApprovalSchema>;
export type StoredAction = z.infer<typeof storedActionSchema>;
export type StoredAuditEvent = z.infer<typeof storedAuditSchema>;
export type JobStoreSnapshot = z.infer<typeof snapshotSchema>;

declare const durableApprovalConsumptionBrand: unique symbol;
export interface DurableApprovalConsumption {
  readonly [durableApprovalConsumptionBrand]: "neogent.durable-approval-consumption.v1";
}

export interface ApprovalConsumptionResult extends JobStoreSnapshot {
  readonly authorizationReceipt: DurableApprovalConsumption;
}

interface DurableConsumptionRecord {
  readonly approvalId: string;
  readonly digest: string;
}

const durableConsumptionReceipts = new WeakMap<object, DurableConsumptionRecord>();

/** Consume an in-memory receipt that can only be minted after the durable state commit. */
export function consumeDurableApprovalReceipt(receipt: unknown, binding: ApprovalBinding): string {
  if (receipt === null || typeof receipt !== "object") throw new ApprovalReplayError();
  const record = durableConsumptionReceipts.get(receipt);
  if (record === undefined || record.digest !== canonicalApprovalDigest(binding)) {
    throw new ApprovalMismatchError();
  }
  durableConsumptionReceipts.delete(receipt);
  return record.approvalId;
}

export interface JobStoreOptions {
  readonly stateDir?: string;
  readonly maxOutputBytes?: number;
  readonly faultInjector?: (stage: "beforeRename" | "afterRename") => void | Promise<void>;
}

export class JobStoreLockedError extends Error {
  constructor(readonly lockPath: string) {
    super("The job store already has an active writer.");
    this.name = "JobStoreLockedError";
  }
}

export class RevisionConflictError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`Job store revision conflict: expected ${expected}, found ${actual}.`);
    this.name = "RevisionConflictError";
  }
}

export class StateCorruptionError extends Error {
  readonly publicMessage: string;

  constructor(readonly statePath: string) {
    super(
      `Job state is corrupt at ${statePath}. Original bytes were preserved; restore a backup or move the file for manual recovery.`,
    );
    this.name = "StateCorruptionError";
    this.publicMessage = "Job state is corrupt. Original bytes were preserved for manual recovery.";
  }
}

export class ApprovalReplayError extends Error {
  constructor() {
    super("Approval has already been consumed and cannot be replayed.");
    this.name = "ApprovalReplayError";
  }
}

export class JobStoreDurabilityError extends Error {
  constructor() {
    super(
      "The state file was replaced, but its directory sync failed; reopen before writing again.",
    );
    this.name = "JobStoreDurabilityError";
  }
}

export class JobNotFoundError extends Error {
  constructor(readonly jobId: string) {
    super(`Job not found: ${jobId}.`);
    this.name = "JobNotFoundError";
  }
}

export interface CreateJobInput {
  readonly id: string;
  readonly requestId: string;
  readonly issueKey: string;
  readonly issue?: NormalizedJiraIssue;
  readonly occurredAt?: string;
}

export interface RequestApprovalInput {
  readonly id: string;
  readonly binding: ApprovalBinding;
}

export interface AppendAuditInput {
  readonly id: string;
  readonly jobId?: string;
  readonly kind: AuditEventKind;
  readonly occurredAt: string;
  readonly summary: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface BeginActionInput {
  readonly jobId: string;
  readonly action: ActionExecutionRecord["action"];
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
}

function emptySnapshot(): JobStoreSnapshot {
  return { version: STATE_VERSION, revision: 0, jobs: {}, approvals: {}, actions: {}, audit: [] };
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function auditHash(event: Omit<StoredAuditEvent, "hash">): string {
  return `sha256:${createHash("sha256").update(canonicalJson(event)).digest("hex")}`;
}

function verifyAuditChain(audit: readonly StoredAuditEvent[]): boolean {
  let previousHash: string | null = null;
  for (const event of audit) {
    if (event.previousHash !== previousHash) return false;
    const { hash, ...withoutHash } = event;
    if (hash !== auditHash(withoutHash)) return false;
    previousHash = hash;
  }
  return true;
}

function appendHashedAudit(
  snapshot: JobStoreSnapshot,
  input: AppendAuditInput,
  maxOutputBytes: number,
): JobStoreSnapshot {
  const summary =
    capUtf8Output(String(redactValue(input.summary)), maxOutputBytes).text || "[empty]";
  const previousHash = snapshot.audit.at(-1)?.hash ?? null;
  const withoutHash: Omit<StoredAuditEvent, "hash"> = {
    id: input.id,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    kind: input.kind,
    occurredAt: input.occurredAt,
    summary,
    details: boundedAuditDetails(input.details, maxOutputBytes),
    previousHash,
  };
  return {
    ...snapshot,
    audit: [...snapshot.audit, { ...withoutHash, hash: auditHash(withoutHash) }],
  };
}

async function fsyncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAtomic(
  statePath: string,
  snapshot: JobStoreSnapshot,
  faultInjector?: JobStoreOptions["faultInjector"],
): Promise<void> {
  const directory = path.dirname(statePath);
  const temporaryPath = path.join(
    directory,
    `.${path.basename(statePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(
    temporaryPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  let renamed = false;
  try {
    await faultInjector?.("beforeRename");
    await rename(temporaryPath, statePath);
    renamed = true;
    await faultInjector?.("afterRename");
    await fsyncDirectory(directory);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    if (renamed) throw new JobStoreDurabilityError();
    throw error;
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrorCode(error, "ESRCH");
  }
}

async function acquireLock(lockPath: string): Promise<FileHandle> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const candidatePath = `${lockPath}.${process.pid}.${randomUUID()}.candidate`;
    const handle = await open(
      candidatePath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
      0o600,
    );
    try {
      await handle.writeFile(`${process.pid}\n`, "utf8");
      await handle.sync();
      await link(candidatePath, lockPath);
      await unlink(candidatePath);
      return handle;
    } catch (error) {
      await handle.close();
      await unlink(candidatePath).catch(() => undefined);
      if (!isErrorCode(error, "EEXIST")) throw error;
      const ownerText = await readFile(lockPath, "utf8").catch(() => "");
      const ownerPid = Number.parseInt(ownerText.trim(), 10);
      if (attempt === 0 && !processIsAlive(ownerPid)) {
        const staleClaimPath = `${lockPath}.stale.${ownerPid}`;
        try {
          await link(lockPath, staleClaimPath);
        } catch (claimError) {
          if (isErrorCode(claimError, "ENOENT")) continue;
          throw new JobStoreLockedError(lockPath);
        }
        await unlink(lockPath);
        await unlink(staleClaimPath).catch(() => undefined);
        continue;
      }
      throw new JobStoreLockedError(lockPath);
    }
  }
  throw new JobStoreLockedError(lockPath);
}

async function loadSnapshot(statePath: string): Promise<JobStoreSnapshot | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(statePath);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const decoded: unknown = JSON.parse(bytes.toString("utf8"));
    const parsed = snapshotSchema.parse(decoded);
    if (!verifyAuditChain(parsed.audit)) throw new Error("Invalid audit chain.");
    return parsed;
  } catch {
    throw new StateCorruptionError(statePath);
  }
}

export class JobStore {
  readonly #statePath: string;
  readonly #lockPath: string;
  readonly #lockHandle: FileHandle;
  readonly #maxOutputBytes: number;
  readonly #faultInjector?: JobStoreOptions["faultInjector"];
  #current: JobStoreSnapshot;
  #queue: Promise<void> = Promise.resolve();
  #closed = false;
  #poisoned = false;

  private constructor(
    options: JobStoreOptions,
    statePath: string,
    lockPath: string,
    lockHandle: FileHandle,
    snapshot: JobStoreSnapshot,
  ) {
    this.#statePath = statePath;
    this.#lockPath = lockPath;
    this.#lockHandle = lockHandle;
    this.#maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#faultInjector = options.faultInjector;
    this.#current = snapshot;
  }

  static async open(options: JobStoreOptions): Promise<JobStore> {
    const stateDir = options.stateDir ?? path.join(process.cwd(), ".neogent");
    if (!path.isAbsolute(stateDir)) throw new TypeError("stateDir must be absolute.");
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new RangeError("maxOutputBytes must be a positive safe integer.");
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700);
    const statePath = path.join(stateDir, STATE_FILE);
    const lockPath = path.join(stateDir, LOCK_FILE);
    const lockHandle = await acquireLock(lockPath);
    try {
      const existing = await loadSnapshot(statePath);
      const snapshot = existing ?? emptySnapshot();
      if (existing === undefined) await writeAtomic(statePath, snapshot);
      else await chmod(statePath, 0o600);
      return new JobStore(options, statePath, lockPath, lockHandle, snapshot);
    } catch (error) {
      await lockHandle.close();
      await unlink(lockPath).catch(() => undefined);
      throw error;
    }
  }

  snapshot(): JobStoreSnapshot {
    return structuredClone(this.#current);
  }

  async createJob(input: CreateJobInput, expectedRevision: number): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      if (snapshot.jobs[input.id] !== undefined)
        throw new Error(`Job already exists: ${input.id}.`);
      const occurredAt = input.occurredAt ?? new Date().toISOString();
      const sanitizedIssue = input.issue ? redactNormalizedJiraIssue(input.issue) : undefined;
      const job: StoredJob = {
        id: input.id,
        requestId: input.requestId,
        issueKey: input.issueKey,
        ...(sanitizedIssue
          ? {
              issue: {
                ...sanitizedIssue,
                components: [...sanitizedIssue.components],
                labels: [...sanitizedIssue.labels],
              },
            }
          : {}),
        state: "queued",
        completedActions: [],
        transitions: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      };
      return appendHashedAudit(
        { ...snapshot, jobs: { ...snapshot.jobs, [job.id]: job } },
        {
          id: randomUUID(),
          jobId: job.id,
          kind: "job_state_changed",
          occurredAt,
          summary: "Job queued",
          details: { to: "queued" },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async transitionJob(
    jobId: string,
    to: StoredJob["state"],
    expectedRevision: number,
    occurredAt: string,
    reason?: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      const job = snapshot.jobs[jobId];
      if (job === undefined) throw new JobNotFoundError(jobId);
      if (to === "executing_action") {
        throw new ApprovalMismatchError("Executing an action requires consuming its approval.");
      }
      const safeReason =
        reason === undefined
          ? undefined
          : capUtf8Output(String(redactValue(reason)), this.#maxOutputBytes).text;
      const changed = transitionJobState(job, to, occurredAt, safeReason);
      const invalidatesApproval = job.state === "awaiting_approval";
      const approvals = invalidatesApproval
        ? Object.fromEntries(
            Object.entries(snapshot.approvals).map(([id, approval]) => [
              id,
              approval.jobId === jobId && ["pending", "approved"].includes(approval.status)
                ? {
                    ...approval,
                    status: "stale" as const,
                    ...(approval.decidedAt === undefined ? { decidedAt: occurredAt } : {}),
                  }
                : approval,
            ]),
          )
        : snapshot.approvals;
      return appendHashedAudit(
        { ...snapshot, jobs: { ...snapshot.jobs, [jobId]: changed }, approvals },
        {
          id: randomUUID(),
          jobId,
          kind: to === "cancelled" ? "job_cancelled" : "job_state_changed",
          occurredAt,
          summary: `Job moved to ${to}`,
          details: {
            from: job.state,
            to,
            ...(safeReason === undefined ? {} : { reason: safeReason }),
          },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async recordClassification(
    jobId: string,
    classification: Parameters<typeof issueClassificationSchema.parse>[0],
    expectedRevision: number,
    occurredAt: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      const job = snapshot.jobs[jobId];
      if (job === undefined) throw new JobNotFoundError(jobId);
      if (job.state !== "classifying") throw new Error("Job is not being classified.");
      const parsed = issueClassificationSchema.parse(classification);
      const safeClassification = {
        ...parsed,
        reason: capUtf8Output(String(redactValue(parsed.reason)), this.#maxOutputBytes).text,
      };
      const classified =
        safeClassification.kind === "unsupported"
          ? {
              ...transitionJobState(job, "completed", occurredAt, safeClassification.reason),
              classification: safeClassification,
              outcome: "unsupported" as const,
            }
          : { ...job, classification: safeClassification, updatedAt: occurredAt };
      return appendHashedAudit(
        { ...snapshot, jobs: { ...snapshot.jobs, [jobId]: classified } },
        {
          id: randomUUID(),
          jobId,
          kind: "classification_recorded",
          occurredAt,
          summary: "Issue classification recorded",
          details: { kind: safeClassification.kind, confidence: safeClassification.confidence },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async recordExecutionResult(
    jobId: string,
    execution: AgentExecutionRecord,
    expectedRevision: number,
    occurredAt: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      const job = snapshot.jobs[jobId];
      if (job === undefined) throw new JobNotFoundError(jobId);
      if (job.state !== "running") throw new Error("Job is not running.");
      const safeExecution = {
        ...execution,
        summary: capUtf8Output(String(redactValue(execution.summary)), this.#maxOutputBytes).text,
        ...(execution.patchPreview === undefined
          ? {}
          : {
              patchPreview: capUtf8Output(
                String(redactValue(execution.patchPreview, "externalContent")),
                this.#maxOutputBytes,
              ).text,
            }),
        validations: execution.validations.map((validation) => ({
          ...validation,
          output: capUtf8Output(String(redactValue(validation.output)), this.#maxOutputBytes).text,
        })),
      };
      const executionSchema = storedJobSchema.shape.execution.unwrap();
      const parsed = executionSchema.parse(safeExecution);
      let changed: StoredJob = { ...job, execution: parsed, updatedAt: occurredAt };
      if (parsed.status === "no_changes") {
        changed = {
          ...transitionJobState(changed, "completed", occurredAt),
          outcome: "no_changes",
        };
      } else if (parsed.status === "changes_ready") {
        changed = { ...changed, outcome: "changes_ready" };
      } else if (parsed.status === "validation_failed") {
        changed = {
          ...transitionJobState(changed, "validation_failed", occurredAt),
          outcome: "validation_failed",
        };
      } else {
        const terminal = parsed.status === "cancelled" ? "cancelled" : "failed";
        changed = transitionJobState(changed, terminal, occurredAt);
      }
      return appendHashedAudit(
        { ...snapshot, jobs: { ...snapshot.jobs, [jobId]: changed } },
        {
          id: randomUUID(),
          jobId,
          kind: "runner_result_recorded",
          occurredAt,
          summary: "Coding runner result recorded",
          details: { backend: parsed.backend, status: parsed.status },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async beginAction(
    input: BeginActionInput,
    expectedRevision: number,
    occurredAt: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      if (snapshot.jobs[input.jobId] === undefined) throw new JobNotFoundError(input.jobId);
      if (snapshot.actions[input.idempotencyKey] !== undefined) {
        throw new ApprovalReplayError();
      }
      const action = storedActionSchema.parse({
        ...input,
        status: "executing",
        startedAt: occurredAt,
      });
      return appendHashedAudit(
        { ...snapshot, actions: { ...snapshot.actions, [input.idempotencyKey]: action } },
        {
          id: randomUUID(),
          jobId: input.jobId,
          kind: "action_started",
          occurredAt,
          summary: "Protected action dispatch recorded",
          details: { action: input.action, idempotencyKey: input.idempotencyKey },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async markActionUncertain(
    idempotencyKey: string,
    expectedRevision: number,
    occurredAt: string,
    detail: string,
  ): Promise<JobStoreSnapshot> {
    return this.#finishAction(idempotencyKey, "uncertain", expectedRevision, occurredAt, detail);
  }

  async completeAction(
    idempotencyKey: string,
    expectedRevision: number,
    occurredAt: string,
    detail?: string,
  ): Promise<JobStoreSnapshot> {
    return this.#finishAction(idempotencyKey, "completed", expectedRevision, occurredAt, detail);
  }

  async failAction(
    idempotencyKey: string,
    expectedRevision: number,
    occurredAt: string,
    detail: string,
  ): Promise<JobStoreSnapshot> {
    return this.#finishAction(idempotencyKey, "failed", expectedRevision, occurredAt, detail);
  }

  async requestApproval(
    input: RequestApprovalInput,
    expectedRevision: number,
    occurredAt: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      if (snapshot.approvals[input.id] !== undefined)
        throw new Error(`Approval already exists: ${input.id}.`);
      const job = snapshot.jobs[input.binding.jobId];
      if (job === undefined) throw new JobNotFoundError(input.binding.jobId);
      if (job.state !== "awaiting_approval") {
        throw new ApprovalMismatchError("Job is not awaiting an approval.");
      }
      if (job.requestId !== input.binding.requestId) throw new ApprovalMismatchError();
      if (redactValue(input.binding.target) !== input.binding.target) {
        throw new ApprovalMismatchError("Approval target contains credential-shaped data.");
      }
      const redactedPayload = redactValue(input.binding.payload);
      if (
        canonicalJson(redactedPayload as Parameters<typeof canonicalJson>[0]).includes("[REDACTED]")
      ) {
        throw new ApprovalMismatchError("Approval payload contains credential-shaped data.");
      }
      const existingForAction = Object.values(snapshot.approvals).some(
        (approval) =>
          approval.jobId === job.id &&
          approval.action === input.binding.action &&
          !["rejected", "stale"].includes(approval.status),
      );
      if (existingForAction) throw new ApprovalReplayError();
      const approval: StoredApproval = {
        id: input.id,
        jobId: input.binding.jobId,
        requestId: input.binding.requestId,
        action: input.binding.action,
        target: input.binding.target,
        payloadDigest: canonicalApprovalDigest(input.binding),
        payload: JSON.parse(canonicalJson(input.binding.payload)),
        worktreeHead: input.binding.worktreeHead,
        status: "pending",
        requestedAt: occurredAt,
      };
      return appendHashedAudit(
        { ...snapshot, approvals: { ...snapshot.approvals, [approval.id]: approval } },
        {
          id: randomUUID(),
          jobId: approval.jobId,
          kind: "approval_requested",
          occurredAt,
          summary: "Action approval requested",
          details: { action: approval.action, target: approval.target },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async decideApproval(
    approvalId: string,
    approved: boolean,
    expectedRevision: number,
    occurredAt: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      const approval = snapshot.approvals[approvalId];
      if (approval === undefined) throw new Error(`Approval not found: ${approvalId}.`);
      if (approval.status !== "pending") throw new ApprovalReplayError();
      const job = snapshot.jobs[approval.jobId];
      if (job?.state !== "awaiting_approval" || job.requestId !== approval.requestId) {
        throw new ApprovalMismatchError();
      }
      const status: ApprovalStatus = approved ? "approved" : "rejected";
      const changed: StoredApproval = { ...approval, status, decidedAt: occurredAt };
      return appendHashedAudit(
        { ...snapshot, approvals: { ...snapshot.approvals, [approvalId]: changed } },
        {
          id: randomUUID(),
          jobId: approval.jobId,
          kind: "approval_decided",
          occurredAt,
          summary: `Action approval ${status}`,
          details: { action: approval.action, status },
        },
        this.#maxOutputBytes,
      );
    });
  }

  async consumeApproval(
    approvalId: string,
    binding: ApprovalBinding,
    expectedRevision: number,
    occurredAt: string,
  ): Promise<ApprovalConsumptionResult> {
    const persisted = await this.#mutate(expectedRevision, (snapshot) => {
      const approval = snapshot.approvals[approvalId];
      if (approval === undefined) throw new Error(`Approval not found: ${approvalId}.`);
      if (approval.status === "consumed") throw new ApprovalReplayError();
      const job = snapshot.jobs[approval.jobId];
      if (job?.state !== "awaiting_approval" || job.requestId !== approval.requestId) {
        throw new ApprovalMismatchError();
      }
      validateApprovalBinding(approval, binding);
      const executingJob = transitionJobState(job, "executing_action", occurredAt);
      const changed: StoredApproval = { ...approval, status: "consumed", consumedAt: occurredAt };
      return appendHashedAudit(
        {
          ...snapshot,
          jobs: { ...snapshot.jobs, [job.id]: executingJob },
          approvals: { ...snapshot.approvals, [approvalId]: changed },
        },
        {
          id: randomUUID(),
          jobId: approval.jobId,
          kind: "action_started",
          occurredAt,
          summary: "Approved action consumed",
          details: {
            action: approval.action,
            target: approval.target,
            from: job.state,
            to: executingJob.state,
          },
        },
        this.#maxOutputBytes,
      );
    });
    const receipt = Object.freeze({}) as DurableApprovalConsumption;
    const consumedApproval = persisted.approvals[approvalId];
    if (consumedApproval?.status !== "consumed") {
      throw new JobStoreDurabilityError();
    }
    durableConsumptionReceipts.set(receipt, {
      approvalId,
      digest: consumedApproval.payloadDigest,
    });
    return { ...persisted, authorizationReceipt: receipt };
  }

  async appendAudit(input: AppendAuditInput, expectedRevision: number): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) =>
      appendHashedAudit(snapshot, input, this.#maxOutputBytes),
    );
  }

  /**
   * Fail closed after a process restart. Waiting approvals are recoverable and
   * remain untouched; work that was only in memory is never replayed blindly.
   */
  async reconcileInterruptedWork(occurredAt = new Date().toISOString()): Promise<JobStoreSnapshot> {
    let snapshot = this.snapshot();
    for (const action of Object.values(snapshot.actions)) {
      if (action.status !== "executing") continue;
      snapshot = await this.markActionUncertain(
        action.idempotencyKey,
        snapshot.revision,
        occurredAt,
        "Execution was interrupted; reconcile the external target before retrying.",
      );
    }
    for (const job of Object.values(snapshot.jobs)) {
      if (
        ![
          "queued",
          "classifying",
          "ready",
          "running",
          "validation_failed",
          "executing_action",
        ].includes(job.state)
      ) {
        continue;
      }
      snapshot = await this.transitionJob(
        job.id,
        "failed",
        snapshot.revision,
        occurredAt,
        job.state === "executing_action"
          ? "An action was interrupted and requires reconciliation before retrying."
          : "The local process restarted before this job completed; start a new request to retry.",
      );
    }
    return snapshot;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue;
    await this.#lockHandle.close();
    await unlink(this.#lockPath).catch(() => undefined);
  }

  #finishAction(
    idempotencyKey: string,
    status: "completed" | "failed" | "uncertain",
    expectedRevision: number,
    occurredAt: string,
    detail?: string,
  ): Promise<JobStoreSnapshot> {
    return this.#mutate(expectedRevision, (snapshot) => {
      const action = snapshot.actions[idempotencyKey];
      if (action === undefined) throw new Error(`Action not found: ${idempotencyKey}.`);
      if (action.status !== "executing") throw new ApprovalReplayError();
      const safeDetail =
        detail === undefined
          ? undefined
          : capUtf8Output(String(redactValue(detail)), this.#maxOutputBytes).text;
      const changed: StoredAction = {
        ...action,
        status,
        finishedAt: occurredAt,
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      };
      const job = snapshot.jobs[action.jobId];
      if (job === undefined) throw new JobNotFoundError(action.jobId);
      const completedActions =
        status === "completed" && !job.completedActions.includes(action.action)
          ? [...job.completedActions, action.action]
          : job.completedActions;
      const changedJob = {
        ...job,
        completedActions,
        ...(status === "completed" && completedActions.length === ACTION_TYPES.length
          ? { outcome: "actions_completed" as const }
          : {}),
        updatedAt: occurredAt,
      };
      const kind =
        status === "completed"
          ? "action_completed"
          : status === "uncertain"
            ? "action_uncertain"
            : "action_failed";
      return appendHashedAudit(
        {
          ...snapshot,
          jobs: { ...snapshot.jobs, [job.id]: changedJob },
          actions: { ...snapshot.actions, [idempotencyKey]: changed },
        },
        {
          id: randomUUID(),
          jobId: job.id,
          kind,
          occurredAt,
          summary: `Protected action marked ${status}`,
          details: { action: action.action, idempotencyKey, status },
        },
        this.#maxOutputBytes,
      );
    });
  }

  #mutate(
    expectedRevision: number,
    change: (snapshot: JobStoreSnapshot) => JobStoreSnapshot,
  ): Promise<JobStoreSnapshot> {
    if (this.#closed) return Promise.reject(new Error("Job store is closed."));
    if (this.#poisoned) return Promise.reject(new JobStoreDurabilityError());
    const operation = this.#queue.then(async () => {
      if (this.#poisoned) throw new JobStoreDurabilityError();
      if (this.#current.revision !== expectedRevision) {
        throw new RevisionConflictError(expectedRevision, this.#current.revision);
      }
      const candidate = change(this.#current);
      const next = { ...candidate, revision: candidate.revision + 1 };
      const validated = snapshotSchema.parse(next);
      try {
        await writeAtomic(this.#statePath, validated, this.#faultInjector);
        this.#current = validated;
      } catch (error) {
        if (error instanceof JobStoreDurabilityError) {
          this.#current = validated;
          this.#poisoned = true;
        }
        throw error;
      }
      return this.snapshot();
    });
    this.#queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}

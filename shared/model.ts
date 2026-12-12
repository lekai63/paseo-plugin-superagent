import { z } from "zod";
import { ChatTabsSchema } from "./chat-tabs";

export const TICKET_LABEL = "superagent.ticket";
export const OTHER_CHOICE_VALUE = "other";
export const ROUTER_ACTION_LIMIT = 5;
export const MAX_SPECULATIVE_TICKETS = 2;

export const TRIGGER_KINDS = ["manual", "agent", "report", "engine", "feishu", "qq", "dingtalk", "wecom", "weixin"] as const;
export const TriggerKindSchema = z.enum(TRIGGER_KINDS);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

export const TriggerOriginSchema = z.object({
  channel: z.enum(["feishu", "qq", "dingtalk", "wecom", "weixin"]),
  chatId: z.string().min(1), accountId: z.string().optional(),
  messageId: z.string().nullish(), replyRef: z.string().nullish(),
  senderId: z.string().min(1), senderName: z.string().nullish(),
});
export type TriggerOrigin = z.infer<typeof TriggerOriginSchema>;

export const ImCardSubmissionSchema = z.object({
  deliveryId: z.string().min(1), behavior: z.enum(["allow", "deny", "answer"]),
  text: z.string().max(16000).optional(), fields: z.record(z.string(), z.string().max(16000)).optional(),
  selections: z.record(z.string(), z.array(z.string())).optional(),
}).strict();
export type ImCardSubmission = z.infer<typeof ImCardSubmissionSchema>;

const WorkerRequestRefSchema = z.object({ ticketId: z.string(), agentId: z.string(), requestId: z.string() });
export const TRIGGER_STATUSES = ["pending", "filtered", "evaluated", "delivered", "failed"] as const;
export type TriggerStatus = (typeof TRIGGER_STATUSES)[number];

export const TriggerSchema = z.object({
  id: z.string().min(1), kind: TriggerKindSchema, sender: z.string().min(1), threadKey: z.string().min(1),
  text: z.string(), context: z.boolean().default(false), replyToAgentId: z.string().nullish(),
  origin: TriggerOriginSchema.nullish(), receivedAt: z.string(), status: z.enum(TRIGGER_STATUSES),
  note: z.string().nullish(), threadId: z.string().nullish(), workerRequest: WorkerRequestRefSchema.nullish(),
  imCardSubmission: ImCardSubmissionSchema.optional(),
  resendOf: z.string().min(1).optional(),
  quote: z.object({ triggerId: z.string().nullish(), sender: z.string().nullish(), text: z.string().nullish(), messageId: z.string().nullish() }).nullish(),
});
export type Trigger = z.infer<typeof TriggerSchema>;

export const THREAD_STATES = ["active", "closed"] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export const ThreadResultSchema = z.object({ id: z.string(), kind: z.enum(["router_reply", "worker_report"]), text: z.string(), ticketIds: z.array(z.string()), createdAt: z.string() });
export type ThreadResult = z.infer<typeof ThreadResultSchema>;

const RouterMemorySchema = z.array(z.object({ text: z.string().trim().min(1).max(400), triggerId: z.string().min(1).max(80) })).max(12);
const InferenceTraceSchema = z.object({
  model: z.string(), durationMs: z.number().int().nonnegative(), requests: z.number().int().nonnegative(), recallCalls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().optional(), cachedInputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(),
});
export type InferenceTrace = z.infer<typeof InferenceTraceSchema>;

export const ThreadSchema = z.object({
  id: z.string().min(1), key: z.string().min(1), title: z.string().min(1), state: z.enum(THREAD_STATES),
  summary: z.string().nullish(), latestResult: ThreadResultSchema.nullish(), lastActivityAt: z.string().optional(),
  evalRetry: z.object({ errors: z.number().int().nonnegative().default(0), unparsed: z.number().int().nonnegative().default(0), nextAt: z.string().nullable().default(null) }).optional(),
  routerMemory: RouterMemorySchema.optional(), imDay: z.string().optional(), imConversationKey: z.string().optional(),
  createdAt: z.string(), updatedAt: z.string(),
});
export type Thread = z.infer<typeof ThreadSchema>;

export const TICKET_STATUSES = ["pending", "launching", "running", "waiting", "completed", "failed", "canceled"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const SUBSCRIBED_STATUSES: readonly TicketStatus[] = ["running", "waiting"];
export const TERMINAL_TICKET_STATUSES: readonly TicketStatus[] = ["completed", "failed", "canceled"];

export const WorkerRequestSchema = z.object({ id: z.string().min(1), name: z.string(), kind: z.string() }).passthrough();
export type WorkerRequest = z.infer<typeof WorkerRequestSchema>;

export const WorkerResponseSchema = z.discriminatedUnion("behavior", [
  z.object({ behavior: z.literal("allow"), selectedActionId: z.string().optional(), updatedInput: z.record(z.string(), z.unknown()).optional() }).strict(),
  z.object({ behavior: z.literal("deny"), selectedActionId: z.string().optional(), message: z.string().optional(), interrupt: z.boolean().optional() }).strict(),
]);
export type WorkerResponse = z.infer<typeof WorkerResponseSchema>;

export function canRespondToWorkerPermission(request: WorkerRequest, behavior: "allow" | "deny"): boolean {
  if (request.kind === "question") return false;
  const options = (request.metadata as { options?: unknown } | undefined)?.options;
  if (!Array.isArray(options)) return true;
  const kinds = options.flatMap((o) => typeof o?.optionId === "string" && typeof o.kind === "string" ? [o.kind] : []);
  if (!kinds.some((k) => ["allow_once", "allow_always", "reject_once", "reject_always"].includes(k))) return true;
  if (behavior === "allow") return kinds.filter((k) => k === "allow_once").length === 1;
  const rejects = kinds.filter((k) => k === "reject_once").length;
  return rejects === 1 || (rejects === 0 && !kinds.includes("reject_always"));
}

export const TicketAttemptSchema = z.object({
  attempt: z.number().int().positive(), workerAgentId: z.string().nullable(), workspaceId: z.string().nullable(), ownsWorkspace: z.boolean().nullable(),
  branchName: z.string().nullable(), status: z.enum(TICKET_STATUSES), startedAt: z.string().nullable(), finishedAt: z.string(),
  lastError: z.string().nullable(), report: z.string().nullable(), provider: z.string().nullable(),
});
export type TicketAttempt = z.infer<typeof TicketAttemptSchema>;

export const TicketSchema = z.object({
  id: z.string().min(1), threadId: z.string().min(1), title: z.string().min(1), mandate: z.string(),
  status: z.enum(TICKET_STATUSES), workerAgentId: z.string().nullish(),
  pendingRequests: z.array(WorkerRequestSchema).default([]), requestWaitSince: z.string().nullish(), requestWaitNotifiedAt: z.string().nullish(),
  retireRequested: z.boolean().optional(), workspaceId: z.string().nullish(), ownsWorkspace: z.boolean().nullish(),
  branchName: z.string().nullish(), profile: z.string().nullish(), provider: z.string().nullish(), startedAt: z.string().nullish(),
  attempts: z.number().int().nonnegative().default(0), subscribed: z.boolean().default(true), follows: z.array(z.string()).default([]),
  speculative: z.boolean().default(false), report: z.string().nullish(), lastError: z.string().nullish(),
  attemptHistory: z.array(TicketAttemptSchema).optional().default([]),
  createdAt: z.string(), updatedAt: z.string(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const DECISION_OUTCOMES = [
  "dispatch", "steer", "respond", "cancel", "retry", "reply", "ignore", "stop", "subscribe", "watchdog", "unparsed", "error",
] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const DecisionSchema = z.object({
  id: z.string().min(1), threadId: z.string().min(1), triggerIds: z.array(z.string()), outcome: z.enum(DECISION_OUTCOMES),
  reply: z.string().nullish(), rationale: z.string().nullish(), ticketId: z.string().nullish(),
  workerApprovalNotice: z.literal(true).optional(), raw: z.string().nullish(), inference: InferenceTraceSchema.optional(), createdAt: z.string(),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const RouterActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("respond"), ticketId: z.string().min(1), requestId: z.string().min(1), response: WorkerResponseSchema }),
  z.object({ action: z.literal("dispatch"), title: z.string().min(1).max(120), mandate: z.string().min(1), unsubscribe: z.boolean().optional(), profile: z.string().max(60).nullish(), speculative: z.boolean().optional() }),
  z.object({ action: z.literal("steer"), ticketId: z.string().min(1), text: z.string().min(1), mode: z.enum(["steer", "interrupt"]).optional() }),
  z.object({ action: z.literal("cancel"), ticketId: z.string().min(1), rationale: z.string().max(500).optional() }),
  z.object({ action: z.literal("retry"), ticketId: z.string().min(1) }),
  z.object({ action: z.literal("subscribe"), ticketId: z.string().min(1) }),
  z.object({ action: z.literal("reply"), reply: z.string().min(1) }),
  z.object({ action: z.literal("ignore"), rationale: z.string().max(500).optional() }),
  z.object({ action: z.literal("stop"), rationale: z.string().max(500).optional() }),
]);
export type RouterAction = z.infer<typeof RouterActionSchema>;

export const RouterVerdictSchema = z.object({ actions: z.array(RouterActionSchema).min(1).max(ROUTER_ACTION_LIMIT), memory: RouterMemorySchema.optional() });
export type RouterVerdict = z.infer<typeof RouterVerdictSchema>;

const PLACEHOLDER_ELLIPSIS = /^[\s.。…·]*$/;
const PLACEHOLDER_TICKET_ID = /^(?:tkt_)?[\s.。…·]*$/;

export function verdictPlaceholderIssue(verdict: RouterVerdict): string | null {
  for (const a of verdict.actions) {
    const field =
      a.action === "dispatch" && (PLACEHOLDER_ELLIPSIS.test(a.title) || PLACEHOLDER_ELLIPSIS.test(a.mandate)) ? "dispatch title/mandate"
      : a.action === "steer" && (PLACEHOLDER_TICKET_ID.test(a.ticketId) || PLACEHOLDER_ELLIPSIS.test(a.text)) ? "steer ticketId/text"
      : a.action === "respond" && (PLACEHOLDER_TICKET_ID.test(a.ticketId) || PLACEHOLDER_ELLIPSIS.test(a.requestId)) ? "respond ticketId/requestId"
      : (a.action === "cancel" || a.action === "retry" || a.action === "subscribe") && PLACEHOLDER_TICKET_ID.test(a.ticketId) ? `${a.action} ticketId`
      : a.action === "reply" && PLACEHOLDER_ELLIPSIS.test(a.reply) ? "reply text" : null;
    if (field) return `router echoed the JSON example ("..." placeholder in ${field})`;
  }
  return null;
}

export const dispatchMandateIssue = (mandate: string): string | null =>
  PLACEHOLDER_ELLIPSIS.test(mandate) ? 'dispatch mandate is only "..." — the router echoed the JSON example instead of a real instruction' : null;

export const PendingActionSchema = z.object({
  id: z.string().min(1), threadId: z.string().min(1), decisionId: z.string().min(1),
  kind: z.enum(["steer", "respond", "cancel", "retry", "stop"]), ticketId: z.string().nullish(),
  workerAgentId: z.string().nullish(), requestId: z.string().nullish(), response: WorkerResponseSchema.nullish(),
  text: z.string().nullish(), mode: z.enum(["steer", "interrupt"]).nullish(), attempts: z.number().int().nonnegative().default(0), createdAt: z.string(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

export const ImDeliverySchema = z.object({
  id: z.string(), threadId: z.string(), origin: TriggerOriginSchema, workerRequest: WorkerRequestRefSchema.optional(),
  parts: z.array(z.string()).min(1), nextPart: z.number().int().nonnegative(), status: z.enum(["pending", "failed", "sent"]),
  sentMessageIds: z.array(z.string()).default([]), createdAt: z.string(), updatedAt: z.string(),
});
export type ImDelivery = z.infer<typeof ImDeliverySchema>;

const WatchdogStateSchema = z.object({
  provider: z.string().nullish(), lastRunAt: z.string().nullish(), lastSummary: z.string().nullish(), lastError: z.string().nullish(),
  lastActions: z.number().int().nonnegative().default(0), inference: InferenceTraceSchema.optional(),
  seen: z.record(z.string(), z.object({ seq: z.number(), at: z.string() })).default({}),
});
export type WatchdogState = z.infer<typeof WatchdogStateSchema>;

export const SuperagentStateSchema = z.object({
  version: z.literal(1),
  kv: z.object({
    workerProvider: z.string().nullish(), sharedWorkspaces: z.record(z.string(), z.string()).nullish(),
    chatTabs: ChatTabsSchema.nullish(), watchdog: WatchdogStateSchema.nullish(), language: z.enum(["en", "zh-CN"]).nullish(),
  }),
  threads: z.array(ThreadSchema), triggers: z.array(TriggerSchema), tickets: z.array(TicketSchema),
  decisions: z.array(DecisionSchema), pendingActions: z.array(PendingActionSchema).default([]), imDeliveries: z.array(ImDeliverySchema).default([]),
  imReceipts: z.array(z.object({ key: z.string(), threadId: z.string(), triggerId: z.string() })).default([]),
});
export type SuperagentState = z.infer<typeof SuperagentStateSchema>;

export const emptyState = (): SuperagentState => ({ version: 1, kv: { workerProvider: null }, threads: [], triggers: [], tickets: [], decisions: [], pendingActions: [], imDeliveries: [], imReceipts: [] });

export const SuperagentSnapshotSchema = z.object({
  revision: z.string().nullish(), configured: z.boolean(), inferenceConfigured: z.boolean().default(false),
  workingDir: z.string(), workingDirIssue: z.string().nullish(), routerProvider: z.string().nullish(), workerProvider: z.string().nullish(),
  workerProfiles: z.array(z.object({ name: z.string(), provider: z.string(), description: z.string(), modeId: z.string().default(""), thinkingOptionId: z.string().default(""), workingDir: z.string().default("") })),
  threads: z.array(ThreadSchema.extend({ pendingTriggers: z.number().int(), ticketCounts: z.record(z.string(), z.number().int()), lastDecision: z.object({ outcome: z.enum(DECISION_OUTCOMES), createdAt: z.string() }).nullish() })),
  tickets: z.array(TicketSchema), triggers: z.array(TriggerSchema), decisions: z.array(DecisionSchema),
  imDeliveries: z.array(z.object({ id: z.string(), threadId: z.string(), title: z.string(), channel: TriggerOriginSchema.shape.channel, totalParts: z.number().int(), nextPart: z.number().int(), status: ImDeliverySchema.shape.status, updatedAt: z.string(), preview: z.string().default("") })).default([]),
  engine: z.object({
    running: z.boolean(), primed: z.boolean(), lastWatchdogAt: z.string().nullish(), lastWatchdogNote: z.string().nullish(),
    evalInFlight: z.boolean(), currentEvalThreadId: z.string().nullish(),
    patrol: z.object({ enabled: z.boolean(), lastRunAt: z.string().nullish(), lastSummary: z.string().nullish(), lastError: z.string().nullish(), inference: InferenceTraceSchema.optional(), running: z.boolean() }).nullish(),
  }),
  chatTabs: ChatTabsSchema.nullish(),
});
export type SuperagentSnapshot = z.infer<typeof SuperagentSnapshotSchema>;

export const newId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
export const slugify = (input: string, max = 32): string => input.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "task";
export const beijingDate = (now: Date): string => new Date((Number.isFinite(now.getTime()) ? now.getTime() : Date.now()) + 8 * 3600_000).toISOString().slice(0, 10);
export const truncate = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

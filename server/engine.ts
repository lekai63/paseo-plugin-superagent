import type { PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { dailyImThreadKey, imConversationKey, imDay } from "../shared/im-threads";
import { runInference, type InferenceConfig, type Recall } from "./inference";
import { Deadline, DeadlineError, bounded } from "./deadline";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginNotifications, PluginSettings, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { superagentRespondToPermissionRpc } from "../shared/rpc";
import type { SuperagentStore } from "./store";
import { followsOf, subscribesTo } from "../shared/execution";
import { isPiProviderSelection } from "../shared/pi-modes";
import { defaultChatTabs, pruneChatTabs, type ChatTabs } from "../shared/chat-tabs";
import { canResendTrigger } from "../shared/chat";
import { buildWorkerQuestionAnswers, parseWorkerQuestions, type WorkerQuestionAnswer } from "../shared/worker-questions";
import { imQuestionNotice, parseImAnswerCommand, parseImQuestionAnswers, type ImRequestCard } from "./im-requests";
import {
  canRespondToWorkerPermission, dispatchMandateIssue, newId, truncate,
  MAX_SPECULATIVE_TICKETS, SUBSCRIBED_STATUSES, TERMINAL_TICKET_STATUSES,
  type Decision, type ImCardSubmission, type ImDelivery, type PendingAction, type RouterAction, type SuperagentSnapshot,
  type SuperagentState, type Thread, type Ticket, type Trigger, type TriggerOrigin, type WatchdogState,
  type WorkerRequest, type WorkerResponse, WorkerRequestSchema,
} from "../shared/model";
import { orchestrationPermission } from "./agent-mcp";
import { approvalCode, describeRequest, needsHumanApproval, parseApprovalCommand, routerMayRespond, type ApprovalCommand } from "./approvals";
import { DEFAULT_WORKER_PROFILE, DEFAULT_WORKSPACE_TITLE, SETTINGS_DEFAULTS, superagentSettings, type SuperagentSettingsValues } from "../shared/settings";
import { composeEvalPrompt, composeRouterInstructions, composeVerdictRepairPrompt, newDecision, parseVerdict, type RouterInstructionOptions, type RouterWorkerEnvironment } from "./router";
import { harvestReport, launchWorker, retireWorker } from "./workers";
import type { ToolOutcome } from "./mcp-server";
import { matchWorkerProfile, resolveProviderSelection, validateProviderMode, validateProviderThinkingOption, type ProviderSnapshotEntryLike } from "./providers";
import { readPiPermissionModes } from "./pi-modes";
import { ensureSharedWorkspace, workspaceTitles } from "./workspace";
import { t } from "./i18n";
import { findInstructionFiles, inspectWorkingDir, nodeWorkingDirProbe, type WorkingDirProbe } from "./workdir";
import { deliveryPreview, splitImReply } from "./im-replies";
import { conversationFollows, conversationView, matchesConversation, ticketInConversation, type ConversationRecords } from "./conversation";
import { composePatrolPrompt, composeWatchdogInstructions, parseWatchdogVerdict, WATCHDOG_RUN_TIMEOUT_MS, type WatchdogAction } from "./watchdog";
import { collectPatrolDigest } from "./patrol";
import { listThreads, readRecord, searchRecords } from "./recall";

const WATCHDOG_INTERVAL_MS = 15_000, LAUNCH_STUCK_MS = 5 * 60_000, ROUTER_PREPARE_TIMEOUT_MS = 60_000;
const MAX_ACTION_ATTEMPTS = 3, MAX_ABANDONED_ACTIONS = 3, MAX_EVAL_ERRORS = 20, MAX_FILTERED_TRIGGERS = 30;
const CHATTER_CONTEXT = 5, STATE_EVENT_COALESCE_MS = 150, APPROVAL_LIST_LIMIT = 5;
const QUEUED_BEFORE_START = "queued before the engine started";
const PREFERRED_PROVIDERS = ["claude", "codex", "opencode"];
const HUMAN_KINDS: readonly Trigger["kind"][] = ["manual", "feishu", "qq", "dingtalk", "wecom", "weixin"];
type RecallScope = { threadId: string } | "watchdog";

const humanApprovalCommand = (tr: Pick<Trigger, "kind" | "context" | "text">): ApprovalCommand | null =>
  HUMAN_KINDS.includes(tr.kind) && !tr.context ? parseApprovalCommand(tr.text) : null;
const imRequestCommand = (tr: Pick<Trigger, "origin" | "context" | "text" | "imCardSubmission">) =>
  !tr.origin || tr.context ? null : tr.imCardSubmission ?? parseImAnswerCommand(tr.text);

function makeTrigger(fields: Pick<Trigger, "kind" | "sender" | "threadKey" | "text" | "threadId"> & Partial<Trigger>): Trigger {
  return { id: newId("trg"), context: false, replyToAgentId: null, origin: null, receivedAt: new Date().toISOString(), status: "pending", note: null, quote: null, ...fields };
}

function latestOrigin(state: SuperagentState, threadId: string, opts: { onlyProcessed?: boolean; excludeWorkerRequest?: boolean } = {}): Trigger | undefined {
  return state.triggers.filter((tr) => tr.threadId === threadId
    && (opts.onlyProcessed ? ["evaluated", "delivered"].includes(tr.status) : tr.status !== "filtered")
    && (!opts.excludeWorkerRequest || !tr.workerRequest)
    && (tr.origin || tr.replyToAgentId)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
}

function clearWorkerRequests(state: SuperagentState, ticket: Ticket): void {
  ticket.pendingRequests = [];
  for (const tr of state.triggers) {
    if (tr.workerRequest?.ticketId === ticket.id && tr.status === "pending") { tr.status = "filtered"; tr.note = "Worker request no longer pending"; }
  }
}

function planPendingAction(threadId: string, decisionId: string, action: RouterAction, workerAgentId?: string | null): PendingAction | null {
  if (!["respond", "steer", "cancel", "retry", "stop"].includes(action.action)) return null;
  return {
    id: newId("act"), threadId, decisionId, kind: action.action as PendingAction["kind"],
    ticketId: "ticketId" in action ? action.ticketId : null,
    workerAgentId: action.action === "respond" ? workerAgentId ?? null : null,
    requestId: action.action === "respond" ? action.requestId : null,
    response: action.action === "respond" ? action.response : null,
    text: action.action === "steer" ? action.text : null,
    mode: action.action === "steer" ? action.mode ?? null : null,
    attempts: 0, createdAt: new Date().toISOString(),
  };
}

export interface DispatchInput {
  title?: string; task: string; threadId?: string; sender?: string; context?: boolean;
  replyToAgentId?: string; kind?: "manual" | "agent"; origin?: TriggerOrigin;
  threadKey?: string; replyTo?: string[]; imCardSubmission?: ImCardSubmission;
}

function imReceiptKey(input: DispatchInput): string | null {
  const origin = input.origin;
  if (!origin?.messageId?.trim()) return null;
  const parts: unknown[] = [origin.channel, origin.accountId ?? "", origin.chatId, origin.messageId];
  const card = input.imCardSubmission;
  if (card) parts.push("card", origin.senderId, [card.deliveryId, card.behavior, card.text ?? null,
    card.fields ? Object.entries(card.fields).sort(([a], [b]) => a < b ? -1 : 1) : null,
    card.selections ? Object.entries(card.selections).sort(([a], [b]) => a < b ? -1 : 1) : null]);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export interface ReplySink {
  send(origin: TriggerOrigin, text: string): Promise<string | null | void>;
  sendRequestCard?(origin: TriggerOrigin, card: ImRequestCard): Promise<string | null | undefined>;
}

export class SuperagentEngine {
  private paseo: PaseoApi | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private primed = false; private evalInFlight = false; private watchdogInFlight = false; private patrolInFlight = false;
  private currentEvalThread: string | null = null;
  private evalRuns = new Map<string, Deadline>();
  private retiringTickets = new Set<string>(); private sendingWorkers = new Set<string>();
  private evalQueued = new Set<string>(); private sendingDeliveries = new Set<string>(); private providerNotes = new Set<string>();
  private batchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private watchedTickets = new Map<string, symbol>();
  private permissionChains = new Map<string, Promise<boolean>>();
  private permissionConfirmations = new Map<string, (r: WorkerResponse) => void>();
  private evalFailures = new Map<string, number>(); private evalErrors = new Map<string, number>(); private actionFailures = new Map<string, number>();
  private actionChain: Promise<void> = Promise.resolve(); private deliveryChain: Promise<void> = Promise.resolve();
  private intakeChain: Promise<unknown> = Promise.resolve();
  workingDirProbe: WorkingDirProbe = nodeWorkingDirProbe;
  private workingDirIssue: string | null = null; private workingDirCheck: { key: string; at: number } | null = null;
  private sharedWorkspaceCache = new Map<string, PaseoWorkspaceHandle>();
  private workspaceChain: Promise<unknown> = Promise.resolve();
  private lastWatchdogAt: string | null = null; private lastWatchdogNote: string | null = null;
  private patrolRun: Deadline | null = null;
  now = (): Date => new Date();
  private replySink: ReplySink | null = null; private notifications: PluginNotifications | null = null;
  private settingsValues: SuperagentSettingsValues = SETTINGS_DEFAULTS; private settingsReady: Promise<void>;
  private readonly bootId = newId("rev"); private revisionSeq = 0;
  private stateListeners = new Set<(revision: string) => void>(); private stateEventTimer: ReturnType<typeof setTimeout> | null = null;
  onFirstPrime: (() => void) | null = null;

  setReplySink(sink: ReplySink | null): void { this.replySink = sink; }
  setNotifications(n: PluginNotifications | null): void { this.notifications = n; }
  get isPrimed(): boolean { return this.primed; }
  get revision(): string { return `${this.bootId}.${this.revisionSeq}`; }

  constructor(
    private readonly store: SuperagentStore,
    settings: PluginSettings<typeof superagentSettings.schema>,
    private readonly inferenceRequest: typeof fetch = fetch,
  ) {
    store.onChange(() => this.markChanged());
    const apply = (s: { status: string; values?: SuperagentSettingsValues }) => {
      if (s.status !== "ready" || !s.values) return;
      this.settingsValues = s.values;
      this.markChanged();
      void this.refreshWorkingDirIssue();
    };
    settings.subscribe(apply);
    this.settingsReady = settings.read().then(apply).catch((e) => console.error("[superagent] initial settings read failed", e));
  }

  private pushNotification(title: string, body: string, key: string, threadId: string): void {
    void this.notifications?.send({ title: truncate(title, 160), body: truncate(body, 500), key: key.slice(0, 128), open: { type: "screen", screenId: "main", params: { threadId } } })
      .catch((e) => console.error("[superagent] notification failed", e));
  }

  async onWorkerTurnAfter(agentId: string, outcome: PluginTurnOutcome): Promise<void> {
    await this.store.ready;
    const k = this.store.get().tickets.find((x) => x.workerAgentId === agentId && ["running", "launching"].includes(x.status));
    if (!k || await this.syncWorkerPermissions(agentId)) return;
    await this.settleTicketRun(k.id, outcome.kind === "completed" ? null : outcome.kind === "failed" ? outcome.error.message || "turn failed" : outcome.reason || "turn canceled", agentId);
  }

  onStateChange(listener: (revision: string) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private markChanged(): void {
    this.revisionSeq++;
    if (this.stateEventTimer || !this.stateListeners.size) return;
    this.stateEventTimer = setTimeout(() => {
      this.stateEventTimer = null;
      const rev = this.revision;
      for (const fn of this.stateListeners) try { fn(rev); } catch (e) { console.error("[superagent] state listener failed", e); }
    }, STATE_EVENT_COALESCE_MS);
  }

  async refreshWorkingDirIssue(): Promise<string | null> {
    const key = this.workingDirKey();
    const issue = await inspectWorkingDir(this.settingsValues.workingDir, this.settingsValues.workerIsolation, this.workingDirProbe)
      .catch((e) => { console.error("[superagent] working directory check failed", e); return null; });
    if (key === this.workingDirKey()) {
      const changed = this.workingDirIssue !== issue;
      this.workingDirIssue = issue;
      this.workingDirCheck = { key, at: Date.now() };
      if (changed) this.markChanged();
    }
    return issue;
  }

  prime(paseo: PaseoApi): void {
    this.paseo = paseo;
    if (this.primed) return;
    this.primed = true;
    this.markChanged();
    console.log("[superagent] engine primed, starting watchdog");
    void this.recover();
    this.watchdogTimer = setInterval(() => void this.watchdogTick().catch((e) => console.error("[superagent] watchdog tick failed", e)), WATCHDOG_INTERVAL_MS);
    try { this.onFirstPrime?.(); } catch (e) { console.error("[superagent] onFirstPrime callback failed", e); }
  }

  async stop(): Promise<void> {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.stateEventTimer) clearTimeout(this.stateEventTimer);
    this.watchdogTimer = this.stateEventTimer = null;
    this.stateListeners.clear();
    for (const timer of this.batchTimers.values()) clearTimeout(timer);
    this.batchTimers.clear();
    this.watchedTickets.clear();
    for (const run of this.evalRuns.values()) run.cancel();
    this.patrolRun?.cancel();
    this.primed = false;
    await this.deliveryChain;
    await this.store.flush();
  }

  private patchDelivery(id: string, fn: (d: ImDelivery) => void) {
    return this.store.update((next) => { const d = next.imDeliveries.find((x) => x.id === id); if (d) fn(d); });
  }
  private patchTicket(id: string, fn: (k: Ticket, state: SuperagentState) => void) {
    return this.store.update((next) => { const k = next.tickets.find((x) => x.id === id); if (k) fn(k, next); });
  }

  // ---------------------------------------------------------------- intake

  async dispatch(input: DispatchInput): Promise<{ threadId: string; triggerId: string; directDelivered: boolean; note: string | null }> {
    const outcome = await this.serializeIntake(input, () => this.dispatchIncoming(input));
    if (!outcome) throw new Error("empty task");
    return outcome;
  }

  async resendTrigger(threadId: string, triggerId: string): Promise<Awaited<ReturnType<SuperagentEngine["dispatch"]>>> {
    await this.store.ready;
    const trigger = this.store.get().triggers.find((tr) => tr.id === triggerId && tr.threadId === threadId);
    if (!trigger || !canResendTrigger(trigger)) throw new Error("Only manual user triggers without context or permission commands can resend");
    const outcome = await this.intake({ threadId, task: trigger.text }, { status: "pending" }, null, trigger);
    if (!outcome) throw new Error("empty task");
    return outcome;
  }

  private serializeIntake<T>(input: DispatchInput, receive: () => Promise<T>): Promise<T> {
    if (!input.origin) return receive();
    const next = this.intakeChain.then(receive);
    this.intakeChain = next.catch(() => {});
    return next;
  }

  private async dispatchIncoming(input: DispatchInput, filteredReason?: string) {
    await this.store.ready;
    const receiptKey = imReceiptKey(input);
    const receipt = receiptKey ? this.store.get().imReceipts.find((r) => r.key === receiptKey) : undefined;
    if (receipt) return { threadId: receipt.threadId, triggerId: receipt.triggerId, directDelivered: false, note: "duplicate" };
    if (filteredReason !== undefined) return this.intake(input, { status: "filtered", note: truncate(filteredReason, 200) }, receiptKey);
    if (input.origin && !input.context && !input.imCardSubmission && input.replyTo?.length
      && !parseApprovalCommand(input.task) && !parseImAnswerCommand(input.task)) {
      const state = this.store.get(), chat = imConversationKey(input.origin);
      const quoted = input.replyTo.map((id) => state.imDeliveries.find((d) => d.workerRequest && imConversationKey(d.origin) === chat && d.sentMessageIds?.includes(id) && this.imDeliveryInConversation(state, d))).find(Boolean);
      if (quoted?.workerRequest && this.pendingImRequest(quoted.workerRequest)?.request.kind === "question") {
        input = { ...input, imCardSubmission: { deliveryId: quoted.id, behavior: "answer", text: input.task.trim().slice(0, this.settingsValues.triggerMaxChars) } };
      }
    }
    const kind = input.origin ? input.origin.channel : input.kind === "agent" ? "agent" : "manual";
    const trimmed = input.task.trim();
    const command = this.paseo ? humanApprovalCommand({ kind, context: input.context ?? false, text: trimmed }) : null;
    const imCommand = this.paseo && imRequestCommand({ origin: input.origin, context: input.context ?? false, text: trimmed.slice(0, this.settingsValues.triggerMaxChars), imCardSubmission: input.imCardSubmission });
    const outcome = await this.intake(input, command || imCommand ? { status: "delivered", note: "worker request response" } : { status: "pending" }, receiptKey);
    if (!outcome) throw new Error("empty task");
    if (command || imCommand) {
      const tr = this.store.get().triggers.find((x) => x.id === outcome.triggerId);
      if (tr) return { ...outcome, note: imCommand ? await this.executeImRequest(tr, imCommand) : await this.executeApprovalCommand(tr, command!) };
    }
    return outcome;
  }

  async dispatchFiltered(input: DispatchInput, reason: string): Promise<void> {
    await this.serializeIntake(input, () => this.dispatchIncoming(input, reason));
  }

  private async intake(input: DispatchInput, admission: { status: "pending" | "filtered" | "delivered"; note?: string }, receiptKey: string | null, resend?: Trigger) {
    await this.store.ready;
    const text = resend ? resend.text : input.task.trim().slice(0, this.settingsValues.triggerMaxChars);
    if (!text) { if (admission.status === "pending") throw new Error("empty task"); return null; }
    const state = this.store.get(), received = this.now(), now = received.toISOString();
    const day = input.origin ? imDay(received) : undefined;
    const conv = input.origin ? imConversationKey(input.origin) : undefined;
    const key = conv && day ? dailyImThreadKey(conv, day) : input.threadKey;
    const linked = input.origin && input.replyTo?.length ? this.resolveQuoted(state, input.origin, input.replyTo) : null;
    let thread: Thread | undefined;
    if (input.origin) {
      const quoted = linked?.threadId ? state.threads.find((th) => th.id === linked.threadId) : undefined;
      const spec = input.threadId ? state.threads.find((th) => th.id === input.threadId) : undefined;
      thread = quoted && quoted.imDay === day && matchesConversation(quoted, input.origin) ? quoted
        : spec && spec.imDay === day && spec.imConversationKey === conv ? spec
          : state.threads.find((th) => th.key === key && th.imConversationKey === conv);
    } else if (input.threadId) {
      thread = state.threads.find((th) => th.id === input.threadId);
      if (!thread) throw new Error(`thread ${input.threadId} not found`);
    } else if (key) thread = state.threads.find((th) => th.key === key);

    if (!thread) {
      thread = { id: newId("thr"), key: key ?? `manual:${newId("k")}`, ...(day ? { imDay: day, imConversationKey: conv } : {}),
        title: (input.title?.trim() || text.split("\n")[0] || "task").slice(0, 120), state: "active", summary: null, createdAt: now, updatedAt: now };
    }
    const kind = input.origin ? input.origin.channel : input.kind === "agent" ? "agent" : "manual";
    const sender = input.sender?.trim() || "user";
    const queuedBeforeStart = !this.paseo;
    const trigger = makeTrigger({
      kind, sender, threadKey: thread.key, text, context: input.context ?? false, replyToAgentId: input.replyToAgentId ?? null,
      origin: input.origin ?? null, receivedAt: now, threadId: thread.id, quote: linked?.quote ?? null,
      imCardSubmission: admission.status !== "filtered" && input.origin && !input.context ? input.imCardSubmission : undefined,
      status: admission.status,
      ...(resend ? { resendOf: resend.id } : {}),
      note: admission.status === "pending" ? (queuedBeforeStart ? QUEUED_BEFORE_START : null) : (admission.note ?? null),
    });

    const direct = input.context || admission.status === "filtered" ? [] : this.subscribedTickets(state, thread.id).filter((k) => k.workerAgentId);
    const update = input.origin ? this.store.durableUpdate.bind(this.store) : this.store.update.bind(this.store);
    await update((next) => {
      if (!next.threads.some((th) => th.id === thread!.id)) next.threads.push(thread!);
      if (admission.status === "filtered") {
        const filtered = next.triggers.filter((tr) => tr.threadId === thread!.id && tr.status === "filtered").sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        if (filtered.length >= MAX_FILTERED_TRIGGERS) {
          const drop = new Set(filtered.slice(0, filtered.length - MAX_FILTERED_TRIGGERS + 1).map((tr) => tr.id));
          next.triggers = next.triggers.filter((tr) => !drop.has(tr.id));
        }
      }
      const target = next.threads.find((th) => th.id === thread!.id)!;
      if (admission.status !== "filtered") {
        if (target.state === "closed" && admission.status === "pending") target.state = "active";
        target.updatedAt = now; target.lastActivityAt = now;
      }
      next.triggers.push(trigger);
      if (receiptKey) next.imReceipts.push({ key: receiptKey, threadId: thread!.id, triggerId: trigger.id });
    });
    if (admission.status === "filtered") return null;
    if (admission.status === "delivered") return { threadId: thread.id, triggerId: trigger.id, directDelivered: false, note: admission.note ?? null };
    if (queuedBeforeStart) return { threadId: thread.id, triggerId: trigger.id, directDelivered: false, note: "queued until the orchestrator engine starts" };
    if (direct.length && await this.deliverDirect(trigger, direct)) return { threadId: thread.id, triggerId: trigger.id, directDelivered: true, note: null };
    this.scheduleEval(thread.id);
    return { threadId: thread.id, triggerId: trigger.id, directDelivered: false, note: null };
  }

  private async enqueueReport(threadId: string, ticket: Ticket, report: string): Promise<void> {
    const now = new Date().toISOString(), state = this.store.get(), thread = state.threads.find((th) => th.id === threadId);
    if (!thread || !ticketInConversation(state, ticket, threadId)) return;
    const src = latestOrigin(state, threadId, { onlyProcessed: true });
    const trigger = makeTrigger({
      kind: "report", sender: `worker:${ticket.id}`, threadKey: thread.key, threadId, receivedAt: now,
      text: `Worker report for "${ticket.title}":\n${truncate(report, 2000)}${report.length > 2000 ? `\n[report truncated — full report: superagent_read ${ticket.id}]` : ""}`,
      replyToAgentId: src?.replyToAgentId ?? null, origin: src?.origin ?? null,
    });
    await this.store.update((next) => {
      const target = next.threads.find((th) => th.id === threadId);
      if (target) { target.latestResult = { id: trigger.id, kind: "worker_report", text: report, ticketIds: [ticket.id], createdAt: now }; target.updatedAt = target.lastActivityAt = now; }
      next.triggers.push(trigger);
    });
    this.scheduleEval(threadId);
  }

  private subscribedTickets(state: SuperagentState, threadId: string): Ticket[] {
    return state.tickets.filter((k) => subscribesTo(k, threadId) && SUBSCRIBED_STATUSES.includes(k.status) && ticketInConversation(state, k, threadId));
  }

  private activeThreadTickets(state: SuperagentState, threadId: string): Ticket[] {
    return state.tickets.filter((k) => !TERMINAL_TICKET_STATUSES.includes(k.status)
      && (k.threadId === threadId || followsOf(k).includes(threadId)) && ticketInConversation(state, k, threadId));
  }

  private threadHasWorkerRequests(threadId: string): boolean {
    return this.activeThreadTickets(this.store.get(), threadId).some((k) => Boolean(k.pendingRequests?.length));
  }

  private async refreshThreadRequests(threadId: string): Promise<void> {
    for (const k of this.activeThreadTickets(this.store.get(), threadId)) if (k.workerAgentId) await this.syncWorkerPermissions(k.workerAgentId);
  }

  async syncWorkerPermissions(agentId: string): Promise<boolean> {
    const pending = (this.permissionChains.get(agentId) ?? Promise.resolve(false)).catch(() => false).then(() => this.readWorkerPermissions(agentId));
    this.permissionChains.set(agentId, pending);
    try { return await pending; } finally { if (this.permissionChains.get(agentId) === pending) this.permissionChains.delete(agentId); }
  }

  private async readWorkerPermissions(agentId: string): Promise<boolean> {
    await this.store.ready;
    const ticket = this.store.get().tickets.find((k) => k.workerAgentId === agentId);
    if (!ticket || TERMINAL_TICKET_STATUSES.includes(ticket.status)) return false;
    const snap = await bounded(() => this.requirePaseo().agents.ref(agentId).refresh(), "Worker permissions refresh");
    if (!snap) return Boolean(ticket.pendingRequests?.length);
    const requests = (snap.agent.archivedAt ? [] : snap.agent.pendingPermissions ?? [])
      .filter((r) => !orchestrationPermission("worker", r)).map((r) => WorkerRequestSchema.parse(r));
    if (JSON.stringify(ticket.pendingRequests ?? []) === JSON.stringify(requests)) return requests.length > 0;
    const now = new Date().toISOString(), notifyThreads = new Set<string>(), requestDeliveries: string[] = [];
    const approvalNotices: { threadId: string; workerRequest: NonNullable<Trigger["workerRequest"]>; text: string }[] = [];
    await this.store.update((next) => {
      const target = next.tickets.find((k) => k.id === ticket.id);
      if (!target || target.workerAgentId !== agentId || TERMINAL_TICKET_STATUSES.includes(target.status)) return;
      const prev = target.pendingRequests ?? [], added = requests.filter((r) => !prev.some((o) => o.id === r.id));
      target.pendingRequests = requests;
      if (added.length) { target.requestWaitSince = now; target.requestWaitNotifiedAt = null; }
      else if (!requests.length) { target.requestWaitSince = target.requestWaitNotifiedAt = null; }
      if (prev.length && !requests.length) target.startedAt = target.updatedAt = now;
      if (requests.length && target.status === "waiting") target.status = "running";
      for (const tr of next.triggers) {
        if (tr.workerRequest?.agentId === agentId && tr.status === "pending" && !requests.some((r) => r.id === tr.workerRequest?.requestId)) {
          tr.status = "filtered"; tr.note = "Worker request already resolved";
        }
      }
      for (const req of added) {
        const approval = needsHumanApproval(req);
        for (const threadId of approval ? [target.threadId] : this.reportThreads(target)) {
          const thread = next.threads.find((th) => th.id === threadId && th.state === "active");
          if (!thread) continue;
          const workerRequest = { ticketId: target.id, agentId, requestId: req.id };
          const origin = latestOrigin(next, threadId, { excludeWorkerRequest: true });
          const form = !approval && origin?.origin ? parseWorkerQuestions(req.input) : null;
          if (origin?.origin && (approval || form)) {
            const text = form ? imQuestionNotice(target.title, approvalCode(target.id, req.id), form.questions) : this.approvalNotice(target, req);
            const notice = newDecision(threadId, [], "reply", { reply: text, ticketId: target.id, workerApprovalNotice: true, rationale: "engine: Worker request sent to IM" });
            const delivery = this.prepareImDelivery(notice, origin.origin, text, workerRequest);
            next.decisions.push(notice); next.imDeliveries.push(delivery); requestDeliveries.push(delivery.id);
            continue;
          }
          if (approval) { approvalNotices.push({ threadId, workerRequest, text: this.approvalNotice(target, req) }); continue; }
          next.triggers.push(makeTrigger({
            kind: "engine", sender: `worker:${target.id}`, threadId, threadKey: thread.key, workerRequest, receivedAt: now,
            origin: origin?.origin ?? null, replyToAgentId: origin?.replyToAgentId ?? null,
            text: `Worker "${target.title}" needs a ${req.kind} response. ticketId=${target.id} requestId=${req.id}\nAnswer this question with respond when established context covers it; otherwise use reply to ask the human.\n${truncate(JSON.stringify(req), 6000)}\nFull current requests: superagent_read ${target.id}`,
          }));
          notifyThreads.add(threadId);
        }
      }
    });
    for (const id of requestDeliveries) void this.sendImDelivery(id);
    for (const threadId of notifyThreads) this.scheduleEval(threadId, 0);
    for (const n of approvalNotices) {
      this.pushNotification(ticket.title, n.text, `perm:${n.workerRequest.ticketId}:${n.workerRequest.requestId}`, n.threadId);
      await this.notifyThread(n.threadId, n.text, { outcome: "reply", ticketId: n.workerRequest.ticketId, workerApprovalNotice: true, workerRequest: n.workerRequest, rationale: "engine: Worker permission request awaits the human's /approve or /deny" });
    }
    return Boolean(this.store.get().tickets.find((k) => k.id === ticket.id)?.pendingRequests?.length);
  }

  private approvalNotice = (ticket: Ticket, req: WorkerRequest) =>
    t("server.engine.approvalNeeded", { title: ticket.title, request: describeRequest(req), code: approvalCode(ticket.id, req.id) });

  private approvalCandidates(origin: TriggerOrigin | null | undefined) {
    const out = new Map<string, { ticket: Ticket; request: WorkerRequest; code: string }>();
    const add = (ticket: Ticket, request: WorkerRequest) => {
      if (needsHumanApproval(request)) out.set(JSON.stringify([ticket.id, request.id]), { ticket, request, code: approvalCode(ticket.id, request.id) });
    };
    if (origin) { for (const { ticket, request } of this.deliveredImRequests(origin)) add(ticket, request); }
    else for (const k of this.store.get().tickets) if (k.workerAgentId && !TERMINAL_TICKET_STATUSES.includes(k.status)) for (const r of k.pendingRequests ?? []) add(k, r);
    return [...out.values()];
  }

  private pendingApprovalSummary(cands: { ticket: Ticket; request: WorkerRequest; code: string }[]): string {
    if (!cands.length) return t("server.engine.approvalNonePending");
    const list = cands.slice(0, APPROVAL_LIST_LIMIT).map(({ ticket, request, code }) => `${code} (${truncate(ticket.title, 40)}: ${request.kind} · ${truncate(request.name, 60)})`);
    if (cands.length > APPROVAL_LIST_LIMIT) list.push("…");
    return t("server.engine.approvalPending", { list: list.join("; ") });
  }

  private pendingImRequest(ref: NonNullable<ImDelivery["workerRequest"]>) {
    const ticket = this.store.get().tickets.find((k) => k.id === ref.ticketId && k.workerAgentId === ref.agentId);
    if (!ticket || TERMINAL_TICKET_STATUSES.includes(ticket.status)) return null;
    const request = ticket.pendingRequests?.find((r) => r.id === ref.requestId);
    return request ? { ticket, request } : null;
  }

  private *deliveredImRequests(origin: TriggerOrigin) {
    const conv = imConversationKey(origin), state = this.store.get();
    for (const d of state.imDeliveries) {
      const ref = d.workerRequest;
      if (d.status !== "sent" || !ref || imConversationKey(d.origin) !== conv || !this.imDeliveryInConversation(state, d)) continue;
      const cur = this.pendingImRequest(ref);
      if (cur && (needsHumanApproval(cur.request) ? cur.ticket.threadId === d.threadId : this.reportThreads(cur.ticket).includes(d.threadId))) yield { ...cur, delivery: d, ref };
    }
  }

  private async executeImRequest(trigger: Trigger, command: NonNullable<ReturnType<typeof imRequestCommand>>): Promise<string> {
    const origin = trigger.origin!, card = "deliveryId" in command ? command : null, code = "code" in command ? command.code : null;
    const cands = new Map<string, { ticket: Ticket; request: WorkerRequest; threadId: string }>();
    for (const { ticket, request, delivery, ref } of this.deliveredImRequests(origin)) {
      if ((card ? delivery.id === card.deliveryId : Boolean(code) && approvalCode(ref.ticketId, ref.requestId) === code) && (card || request.kind === "question")) {
        cands.set(JSON.stringify(ref), { ticket, request, threadId: delivery.threadId });
      }
    }
    const cand = cands.size === 1 ? cands.values().next().value : undefined;
    let note = cands.size > 1 ? "ambiguous IM request" : "IM request is no longer pending";
    let text = code === "" ? t("server.engine.imAnswerUsage") : cands.size > 1 ? t("server.engine.approvalAmbiguous", { code: code ?? "" }) : t("server.engine.approvalGone");
    if (cand) {
      const { ticket, request } = cand, behavior = card?.behavior ?? "answer";
      const form = behavior === "answer" && request.kind === "question" ? parseWorkerQuestions(request.input) : null;
      const answers = form && parseImQuestionAnswers(form.questions, card ?? { text: command.text });
      const decision = behavior === "answer" ? (answers ? { behavior, answers } : null) : behavior === "allow" ? { behavior } : { behavior, message: "Denied by the human" };
      const res = decision ? await this.respondAsHuman(ticket, request, decision, cand.threadId) : { error: t("server.engine.imAnswerInvalid") };
      if (res === "done") {
        text = t(behavior === "answer" ? "server.engine.questionAnswered" : behavior === "allow" ? "server.engine.approvalAllowed" : "server.engine.approvalDenied", { title: ticket.title, name: request.name });
        note = `human ${behavior} for IM request ${request.id} of ${ticket.id}`;
      } else if (res !== "gone") { text = res.error; note = "IM response was rejected"; }
    }
    await this.store.update((next) => { const cur = next.triggers.find((x) => x.id === trigger.id); if (cur) { cur.note = note; delete cur.imCardSubmission; } });
    await this.notifyThread(trigger.threadId!, text, { outcome: "reply", origin, ticketId: cand?.ticket.id, triggerIds: [trigger.id], rationale: note });
    return note;
  }

  private async executeApprovalCommand(trigger: Trigger, cmd: ApprovalCommand): Promise<string> {
    const cands = this.approvalCandidates(trigger.origin), matches = cmd.code ? cands.filter((c) => c.code === cmd.code) : [];
    let text: string, note: string, ticketId: string | null = null;
    if (!cmd.code) { text = t("server.engine.approvalUsage", { pending: this.pendingApprovalSummary(cands) }); note = "approval command without a valid code"; }
    else if (!matches.length) { text = t("server.engine.approvalNotFound", { code: cmd.code, pending: this.pendingApprovalSummary(cands) }); note = `no pending request with code ${cmd.code}`; }
    else if (matches.length > 1) { text = t("server.engine.approvalAmbiguous", { code: cmd.code }); note = `code ${cmd.code} is ambiguous`; }
    else {
      const { ticket, request } = matches[0];
      ticketId = ticket.id;
      const res = await this.respondAsHuman(ticket, request, cmd.behavior === "allow" ? { behavior: "allow" } : { behavior: "deny", message: cmd.message ?? "Denied by the human" });
      if (res === "done") {
        text = t(cmd.behavior === "allow" ? "server.engine.approvalAllowed" : "server.engine.approvalDenied", { title: ticket.title, name: request.name });
        note = `${cmd.behavior === "allow" ? "approved" : "denied"} request ${request.id} of ${ticket.id} (code ${cmd.code})`;
      } else if (res === "gone") { text = t("server.engine.approvalGone"); note = `request ${request.id} of ${ticket.id} was no longer pending`; }
      else { text = t("server.engine.approvalFailed", { error: truncate(res.error, 200) }); note = `response to request ${request.id} of ${ticket.id} failed: ${truncate(res.error, 120)}`; }
    }
    await this.store.update((next) => { const target = next.triggers.find((x) => x.id === trigger.id); if (target) target.note = note; });
    await this.notifyThread(trigger.threadId!, text, { outcome: "reply", ticketId, triggerIds: [trigger.id], rationale: `engine: human /${cmd.behavior === "allow" ? "approve" : "deny"} from ${trigger.sender}: ${note}` });
    return note;
  }

  async respondToWorkerPermission(input: RpcInput<typeof superagentRespondToPermissionRpc>): Promise<void> {
    await this.store.ready;
    const { threadId, ticketId, agentId, requestId, behavior } = input;
    const ticket = this.store.get().tickets.find((k) => k.id === ticketId && k.workerAgentId === agentId);
    const request = ticket?.pendingRequests?.find((r) => r.id === requestId);
    if (!ticket || !request || !this.reportThreads(ticket).includes(threadId)) throw new Error(t("server.engine.approvalGone"));
    const decision = input.behavior === "answer" ? { behavior: input.behavior, answers: input.answers }
      : input.behavior === "allow" ? { behavior: input.behavior } : { behavior: input.behavior, message: "Denied by the human" };
    const res = await this.respondAsHuman(ticket, request, decision, threadId);
    if (res !== "done") throw new Error(res === "gone" ? t("server.engine.approvalGone") : res.error);
    await this.notifyThread(threadId, t(behavior === "answer" ? "server.engine.questionAnswered" : behavior === "allow" ? "server.engine.approvalAllowed" : "server.engine.approvalDenied", { title: ticket.title, name: request.name }),
      { outcome: "reply", ticketId, rationale: `engine: human ${behavior} for request ${requestId} of ${ticketId} from the request card` });
  }

  private async respondAsHuman(
    ticket: Ticket, request: WorkerRequest, decision: WorkerResponse | { behavior: "answer"; answers: WorkerQuestionAnswer[] }, threadId?: string,
  ): Promise<"done" | "gone" | { error: string }> {
    const agentId = ticket.workerAgentId;
    if (!agentId) return "gone";
    await this.syncWorkerPermissions(agentId);
    const cur = this.store.get().tickets.find((k) => k.id === ticket.id), pending = cur?.pendingRequests?.find((r) => r.id === request.id);
    if (!cur || cur.workerAgentId !== agentId || TERMINAL_TICKET_STATUSES.includes(cur.status) || !pending || (threadId && !this.reportThreads(cur).includes(threadId))) return "gone";
    let response: WorkerResponse;
    if (decision.behavior === "answer") {
      const form = pending.kind === "question" ? parseWorkerQuestions(pending.input) : null;
      const answers = form && buildWorkerQuestionAnswers(form.questions, decision.answers);
      if (!form || !answers) return { error: t("server.engine.questionInvalid") };
      response = { behavior: "allow", updatedInput: { ...form.input, answers } };
    } else {
      if (!canRespondToWorkerPermission(pending, decision.behavior)) return { error: t("server.engine.approvalOpenWorker") };
      response = decision;
    }
    const key = JSON.stringify([agentId, request.id]);
    if (this.permissionConfirmations.has(key)) return { error: t("server.engine.approvalInFlight") };
    const confirmation = new Promise<WorkerResponse>((resolve) => this.permissionConfirmations.set(key, resolve));
    try {
      const res = await bounded(async () => { await this.requirePaseo().agents.ref(agentId).respondToPermission({ requestId: request.id, response }); return confirmation; }, "Worker permission response", 15_000);
      if (res.behavior !== response.behavior) return "gone";
      if (decision.behavior === "answer" && response.behavior === "allow" && (res.behavior !== "allow" || !isDeepStrictEqual(res.updatedInput?.answers, response.updatedInput?.answers))) return "gone";
      return "done";
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      try { await this.workerPermissionResolved(agentId); } catch (e) { console.error("[superagent] failed to reconcile Worker permissions after a human response", e); }
      finally { this.permissionConfirmations.delete(key); }
    }
  }

  async workerPermissionResolved(agentId: string, result?: { requestId: string; resolution: WorkerResponse }): Promise<void> {
    if (result) this.permissionConfirmations.get(JSON.stringify([agentId, result.requestId]))?.(result.resolution);
    if (await this.syncWorkerPermissions(agentId)) return;
    const k = this.store.get().tickets.find((x) => x.workerAgentId === agentId);
    if (k?.status === "running") this.watchTicket(k.id);
  }

  private chatterFor(state: ConversationRecords, threadId: string, batch: Trigger[]): Trigger[] {
    const imBatch = batch.filter((tr) => tr.origin);
    if (!imBatch.length) return [];
    const batchIds = new Set(batch.map((tr) => tr.id)), lastAt = imBatch.map((tr) => tr.receivedAt).sort().at(-1)!, firstAt = batch.map((tr) => tr.receivedAt).sort()[0];
    const seenAt = state.triggers.filter((tr) => tr.threadId === threadId && !batchIds.has(tr.id) && ["evaluated", "delivered"].includes(tr.status) && tr.receivedAt < firstAt).map((tr) => tr.receivedAt).sort().at(-1) ?? "";
    return state.triggers.filter((tr) => tr.threadId === threadId && tr.status === "filtered" && tr.receivedAt > seenAt && tr.receivedAt <= lastAt).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).slice(-CHATTER_CONTEXT);
  }

  private resolveQuoted(state: SuperagentState, origin: TriggerOrigin, ids: string[]): { threadId: string | null; quote: NonNullable<Trigger["quote"]> } {
    const same = (o: TriggerOrigin | null | undefined, tid: string | null | undefined) => o && imConversationKey(o) === imConversationKey(origin) && matchesConversation(state.threads.find((th) => th.id === tid), origin);
    let threadId: string | null = null;
    let quote: NonNullable<Trigger["quote"]> = { messageId: ids[0], triggerId: null, sender: null, text: null };
    ids.forEach((id, i) => {
      const tr = state.triggers.find((x) => x.kind === origin.channel && same(x.origin, x.threadId) && x.origin?.messageId === id);
      const del = tr ? undefined : state.imDeliveries.find((d) => same(d.origin, d.threadId) && this.imDeliveryInConversation(state, d) && (d.sentMessageIds ?? []).includes(id));
      threadId ??= tr?.threadId ?? del?.threadId ?? null;
      if (i !== 0) return;
      if (tr) quote = { messageId: id, triggerId: tr.id, sender: tr.sender, text: truncate(tr.text, 400) };
      else if (del) quote = { messageId: id, triggerId: null, sender: "router", text: truncate(del.parts.join("\n"), 400) };
    });
    return { threadId, quote };
  }

  private async deliverDirect(trigger: Trigger, tickets: Ticket[]): Promise<boolean> {
    const thread = this.store.get().threads.find((th) => th.id === trigger.threadId);
    if (!thread || (trigger.origin && !matchesConversation(thread, trigger.origin))) return false;
    await this.refreshThreadRequests(thread.id);
    if (this.threadHasWorkerRequests(thread.id)) return false;
    const prefix = trigger.context ? "[context] " : "";
    const quoted = trigger.quote?.text ? `> quoting ${trigger.quote.sender ?? "an earlier message"}: ${truncate(trigger.quote.text.replace(/\s+/g, " "), 300)}\n` : "";
    const delivered: string[] = [], failures: string[] = [];
    for (const k of tickets) {
      if (!ticketInConversation(this.store.get(), k, thread.id)) continue;
      const origin = k.threadId !== thread.id ? `[thread ${thread.id} "${truncate(thread.title, 60)}"] ` : "";
      const out = await this.sendToWorker(k.id, `${origin}${prefix}${quoted}${trigger.text}`, "steer");
      if (out.ok) delivered.push(k.id); else failures.push(`${k.id}: ${truncate(out.error, 120)}`);
    }
    await this.store.update((next) => {
      const target = next.triggers.find((x) => x.id === trigger.id);
      if (!target) return;
      target.status = delivered.length ? "delivered" : "pending";
      target.note = delivered.length ? `direct → workers of ${delivered.join(", ")}` : `direct delivery failed: ${failures.join("; ") || "no subscriber has a live session"}`;
    });
    return delivered.length > 0;
  }

  private async sendToWorker(ticketId: string, text: string, mode: "steer" | "interrupt", check: () => void = () => {}): Promise<{ ok: true } | { ok: false; error: string }> {
    const paseo = this.requirePaseo(), ticket = this.store.get().tickets.find((k) => k.id === ticketId);
    if (!ticket?.workerAgentId) return { ok: false, error: `ticket ${ticketId} has no worker to receive messages` };
    if (await this.syncWorkerPermissions(ticket.workerAgentId)) return { ok: false, error: `ticket ${ticketId} is awaiting input; use respond with its requestId, not steer` };
    check();
    if (this.retiringTickets.has(ticketId) || ticket.retireRequested || !["running", "waiting"].includes(ticket.status)) return { ok: false, error: `ticket ${ticketId} is no longer available` };
    this.sendingWorkers.add(ticketId);
    try { await bounded(() => paseo.agents.ref(ticket.workerAgentId!).send(text, { activeTurnBehavior: mode }), "Worker message"); }
    catch (error) { this.sendingWorkers.delete(ticketId); return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    try {
      await this.patchTicket(ticketId, (k) => { check(); if (k.status === "waiting") { k.status = "running"; k.startedAt = k.updatedAt = new Date().toISOString(); k.lastError = null; } });
    } finally { this.sendingWorkers.delete(ticketId); }
    if (this.store.get().tickets.find((k) => k.id === ticketId)?.status === "running") this.watchTicket(ticketId);
    return { ok: true };
  }

  private async applySteer(ticketId: string, text: string, mode: "steer" | "interrupt", check: () => void = () => {}) {
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k) return { ok: false as const, error: `ticket ${ticketId} not found` };
    if (!k.workerAgentId || !["running", "waiting"].includes(k.status)) return { ok: false as const, error: `ticket ${ticketId} cannot receive messages while ${k.status}` };
    return this.sendToWorker(ticketId, text, mode, check);
  }

  // ------------------------------------------------------------ eval loop

  private scheduleEval(threadId: string, delayMs?: number): void {
    if (delayMs !== undefined) { const ex = this.batchTimers.get(threadId); if (ex) clearTimeout(ex); this.armEval(threadId, delayMs); }
    else if (!this.batchTimers.has(threadId)) this.armEval(threadId, this.settingsValues.evalBatchMs);
  }

  private armEval(threadId: string, delay: number): void {
    this.batchTimers.set(threadId, setTimeout(() => { this.batchTimers.delete(threadId); this.evalQueued.add(threadId); void this.drainEvalQueue(); }, delay));
  }

  private async drainEvalQueue(): Promise<void> {
    if (this.evalInFlight || !this.paseo) return;
    const next = [...this.evalQueued][0];
    if (!next) return;
    const retry = this.store.get().threads.find((th) => th.id === next)?.evalRetry;
    if ((retry?.errors ?? 0) >= MAX_EVAL_ERRORS || (retry?.unparsed ?? 0) >= 3) { this.evalQueued.delete(next); if (this.evalQueued.size) void this.drainEvalQueue(); return; }
    if (retry?.nextAt && Date.parse(retry.nextAt) > Date.now()) { this.evalQueued.delete(next); this.scheduleEval(next, Date.parse(retry.nextAt) - Date.now()); if (this.evalQueued.size) void this.drainEvalQueue(); return; }
    this.evalInFlight = true; this.currentEvalThread = next; this.evalQueued.delete(next); this.markChanged();
    try { await this.runEval(next); } catch (error) {
      if (!this.primed) return;
      console.error("[superagent] eval failed", error);
      const errors = (this.evalErrors.get(next) ?? retry?.errors ?? 0) + 1;
      this.evalErrors.set(next, errors);
      await this.store.update((state) => {
        const th = state.threads.find((x) => x.id === next);
        if (!th) return;
        th.evalRetry = { errors, unparsed: th.evalRetry?.unparsed ?? 0, nextAt: new Date(Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(errors - 1, 5))).toISOString() };
        for (const tr of state.triggers) if (tr.threadId === next && tr.status === "pending") tr.note = errors >= MAX_EVAL_ERRORS ? "Router evaluation paused after repeated failures; use re-evaluate to retry" : "Router evaluation failed; retry scheduled";
        state.decisions.push(newDecision(next, [], "error", { rationale: truncate(error instanceof Error ? error.message : String(error), 400) }));
      });
      if (errors === MAX_EVAL_ERRORS) await this.notifyThread(next, t("server.engine.evalFailed"));
    } finally {
      this.evalInFlight = false; this.currentEvalThread = null; this.markChanged();
      if (this.evalQueued.size) void this.drainEvalQueue();
    }
  }

  private async runEval(threadId: string): Promise<void> {
    if (this.evalRuns.has(threadId)) throw new Error("Router evaluation already in progress");
    const started = Date.now(), prepare = new Deadline(ROUTER_PREPARE_TIMEOUT_MS, "Router preparation");
    let run = prepare;
    this.evalRuns.set(threadId, prepare);
    try {
      await prepare.wait(() => this.settingsReady);
      this.evalRuns.set(threadId, (run = new Deadline(Math.max(1, this.settingsValues.routerEvalTimeoutMin * 60_000 - (Date.now() - started)), `Router evaluation ${threadId}`)));
      await run.wait(() => this.evaluateThread(threadId, run, prepare));
    } finally { run.cancel(); prepare.cancel(); if (this.evalRuns.get(threadId) === run) this.evalRuns.delete(threadId); }
  }

  private async evaluateThread(threadId: string, run: Deadline, prepare: Deadline): Promise<void> {
    const prep = async <T>(fn: () => Promise<T>): Promise<T> => { run.check(); const r = await prepare.wait(fn); run.check(); return r; };
    await prep(() => this.store.ready);
    await prep(() => this.refreshThreadRequests(threadId));
    let state = this.store.get();
    const thread = state.threads.find((th) => th.id === threadId);
    if (!thread || thread.state === "closed") return;
    const scoped = conversationView(state, threadId), batch = scoped.triggers.filter((tr) => tr.threadId === threadId && tr.status === "pending");
    if (!batch.length) return;
    const s = this.settingsValues;
    const worker: RouterWorkerEnvironment = {
      workingDir: s.workingDir, isolation: s.workerIsolation,
      issue: s.workingDir ? await prep(() => this.refreshWorkingDirIssue()) : "Worker working directory is not configured",
      instructionFiles: s.workingDir ? await prep(() => this.instructionFilesFor(s.workingDir)) : [],
      defaultWorker: { provider: s.workerProvider.trim() || state.kv.workerProvider || null, description: s.workerDescription },
      profiles: s.workerProfiles,
    };
    const channels = [...new Set(batch.filter((tr) => tr.origin).map((tr) => tr.origin!.channel))];
    const ruleOptions: RouterInstructionOptions = { speculative: s.speculativeEnabled, ...(channels.length === 1 ? { channel: channels[0] } : {}) };
    const parsed = await runInference({
      config: this.inferenceConfig("router"), instructions: composeRouterInstructions(worker, s.routerInstructions, ruleOptions), threadId,
      context: composeEvalPrompt({
        thread: scoped.threads.find((th) => th.id === threadId)!, batch, state: scoped, worker, includeInstructions: false, includeHistory: true,
        contextTriggers: scoped.triggers.filter((tr) => tr.threadId === threadId && tr.status === "delivered").sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).slice(-8),
        chatter: this.chatterFor(scoped, threadId, batch), options: ruleOptions,
      }),
      recall: this.inferenceRecall({ threadId }), parse: parseVerdict, repair: (err) => composeVerdictRepairPrompt(threadId, err), deadline: run,
    }, this.inferenceRequest);
    run.check();
    const triggerIds = batch.map((tr) => tr.id);
    const stillPending = (cur: SuperagentState) => cur.threads.some((th) => th.id === threadId && th.state === "active") && triggerIds.every((id) => cur.triggers.some((tr) => tr.id === id && tr.status === "pending"));
    state = this.store.get();
    if (!stillPending(state)) return;

    const recordUnparsed = async (reason: string) => {
      run.check();
      const failures = (this.evalFailures.get(threadId) ?? thread.evalRetry?.unparsed ?? 0) + 1;
      this.evalFailures.set(threadId, failures);
      await this.store.update((next) => {
        run.check();
        const th = next.threads.find((x) => x.id === threadId);
        if (th) th.evalRetry = { errors: th.evalRetry?.errors ?? 0, unparsed: failures, nextAt: null };
        next.decisions.push(newDecision(threadId, triggerIds, "unparsed", { rationale: reason, raw: truncate(parsed.text, 1200), inference: parsed.trace }));
      });
      run.check();
      if (failures === 3) await this.notifyThread(threadId, t("server.engine.verdictFailed"));
    };
    if ("error" in parsed) return recordUnparsed(parsed.error);
    const mandateIssue = parsed.verdict.actions.filter((a): a is Extract<RouterAction, { action: "dispatch" }> => a.action === "dispatch").map((a) => dispatchMandateIssue(a.mandate)).find(Boolean);
    if (mandateIssue) return recordUnparsed(mandateIssue);
    const evalWorkers = new Map(scoped.tickets.map((k) => [k.id, k.workerAgentId]));
    for (const a of parsed.verdict.actions) {
      if (a.action !== "respond") continue;
      const target = state.tickets.find((k) => k.id === a.ticketId);
      if (target && ticketInConversation(state, target, threadId) && ((evalWorkers.get(a.ticketId) && evalWorkers.get(a.ticketId) !== target.workerAgentId) || !target.pendingRequests?.some((r) => r.id === a.requestId))) {
        return recordUnparsed(`respond must name a current pending request: ticketId=${a.ticketId} requestId=${a.requestId}`);
      }
    }
    this.evalFailures.delete(threadId); this.evalErrors.delete(threadId);

    const actions = parsed.verdict.actions, decisions: Decision[] = [], createdTickets: Ticket[] = [], actionRecords: (PendingAction | null)[] = [], replies: string[] = [], subscribeTickets: string[] = [];
    let liveSpec = state.tickets.filter((k) => k.speculative && !TERMINAL_TICKET_STATUSES.includes(k.status)).length, summary: string | null = null;
    for (const a of actions) {
      const dec = newDecision(threadId, triggerIds, a.action);
      if ("ticketId" in a && !state.tickets.some((k) => k.id === a.ticketId && ticketInConversation(state, k, threadId))) {
        dec.outcome = "ignore"; dec.rationale = "Ticket unavailable in this conversation"; decisions.push(dec); actionRecords.push(null); continue;
      }
      if (a.action === "dispatch") {
        if (a.speculative && !this.settingsValues.speculativeEnabled) {
          dec.outcome = "ignore"; dec.rationale = "speculative execution is disabled";
          decisions.push(dec); actionRecords.push(null); continue;
        }
        const spec = Boolean(a.speculative);
        if (spec && liveSpec >= MAX_SPECULATIVE_TICKETS) {
          dec.outcome = "ignore"; dec.rationale = `speculative dispatch "${truncate(a.title, 80)}" dropped: ${liveSpec} speculative tickets already running (limit ${MAX_SPECULATIVE_TICKETS})`;
          decisions.push(dec); actionRecords.push(null); continue;
        }
        if (spec) liveSpec++;
        const choice = matchWorkerProfile(a.profile, s.workerProfiles, DEFAULT_WORKER_PROFILE);
        const ticket: Ticket = {
          id: newId("tkt"), threadId, title: a.title, mandate: a.mandate, status: "pending", workerAgentId: null, pendingRequests: [],
          workspaceId: null, ownsWorkspace: null, branchName: null, profile: choice.profile, provider: null, startedAt: null, attempts: 0, attemptHistory: [],
          subscribed: spec ? false : !a.unsubscribe, follows: [], speculative: spec, report: null, lastError: null, createdAt: dec.createdAt, updatedAt: dec.createdAt,
        };
        dec.ticketId = ticket.id;
        dec.rationale = [choice.note, spec ? "speculative background attempt" : null].filter(Boolean).join("; ") || null;
        createdTickets.push(ticket);
        if (!summary && !spec) summary = a.title;
      } else if (a.action === "reply") { dec.reply = a.reply; replies.push(a.reply); summary ??= a.reply; }
      else if (a.action === "steer") dec.rationale = truncate(a.text, 300);
      else if (a.action === "respond") {
        const owner = state.tickets.find((k) => k.id === a.ticketId), req = owner?.pendingRequests?.find((r) => r.id === a.requestId);
        if (owner && req && !routerMayRespond(req, a.response)) {
          const notice = this.approvalNotice(owner, req);
          dec.outcome = "reply"; dec.reply = notice; dec.ticketId = owner.id;
          dec.rationale = `blocked Router approval of ${req.kind} request ${req.id}: only the human can approve it`;
          replies.push(notice); decisions.push(dec); actionRecords.push(null); continue;
        }
        dec.rationale = `request ${a.requestId}: ${truncate(JSON.stringify(a.response), 1000)}`;
      } else if (a.action === "subscribe") {
        const target = state.tickets.find((k) => k.id === a.ticketId);
        if (!target || TERMINAL_TICKET_STATUSES.includes(target.status)) dec.rationale = `ticket ${a.ticketId} ${target ? `is ${target.status}` : "not found"}; nothing subscribed`;
        else { subscribeTickets.push(target.id); dec.rationale = target.threadId === threadId ? "re-subscribed to its own thread" : `now also follows this thread (home thread ${target.threadId})`; }
      } else if ("rationale" in a) dec.rationale = a.rationale ?? null;
      if ("ticketId" in a && a.ticketId) dec.ticketId = a.ticketId;
      decisions.push(dec);
      actionRecords.push(planPendingAction(threadId, dec.id, a, "ticketId" in a ? state.tickets.find((k) => k.id === a.ticketId)?.workerAgentId : null));
      if (a.action === "stop") break;
    }
    const decidedAt = decisions[0]?.createdAt ?? new Date().toISOString();
    const replyDec = decisions.filter((d) => d.outcome === "reply").at(-1), fullReply = replies.join("\n\n");
    const origin = batch.find((tr) => tr.origin)?.origin;
    const delivery = fullReply && origin && replyDec ? this.prepareImDelivery(replyDec, origin, fullReply) : null;
    decisions[0].raw = truncate(parsed.text, 1200); decisions[0].inference = parsed.trace;
    const memSources = new Set([...batch.filter((tr) => !tr.context).map((tr) => tr.id), ...(thread.routerMemory ?? []).map((m) => m.triggerId)]);
    const memory = parsed.verdict.memory?.every((m) => memSources.has(m.triggerId)) ? parsed.verdict.memory : undefined;
    let committed = false;
    await this.store.update((next) => {
      run.check();
      if (!stillPending(next)) return;
      committed = true;
      if (delivery) next.imDeliveries.push(delivery);
      next.decisions.push(...decisions); next.tickets.push(...createdTickets);
      for (const id of subscribeTickets) {
        const k = next.tickets.find((x) => x.id === id);
        if (!k || !ticketInConversation(next, k, threadId)) continue;
        if (k.threadId === threadId) k.subscribed = true; else k.follows = [...new Set([...followsOf(k), threadId])];
        if (k.status === "completed" && k.workerAgentId) k.status = "waiting";
        k.updatedAt = decidedAt;
      }
      next.pendingActions.push(...actionRecords.filter((r): r is PendingAction => r !== null));
      for (const tr of next.triggers) if (triggerIds.includes(tr.id)) tr.status = "evaluated";
      const th = next.threads.find((x) => x.id === threadId);
      if (th) {
        th.evalRetry = { errors: 0, unparsed: 0, nextAt: null }; th.updatedAt = decidedAt;
        if (memory !== undefined) th.routerMemory = memory;
        if (summary) th.summary = truncate(summary, 200);
        if (replyDec && replies.length) th.latestResult = { id: replyDec.id, kind: "router_reply", text: fullReply, ticketIds: [...new Set(batch.filter((tr) => tr.kind === "report" && tr.sender.startsWith("worker:")).map((tr) => tr.sender.slice(7)))], createdAt: decidedAt };
      }
    });
    run.check();
    if (!committed) return;
    const launchQueue = [...createdTickets];
    for (let i = 0; i < actionRecords.length; i++) {
      run.check();
      const a = actions[i], rec = actionRecords[i];
      if (a.action === "stop") { if (rec) await this.runPendingAction(rec.id); break; }
      if (decisions[i]?.outcome === "dispatch") { const k = launchQueue.shift(); if (k) void this.startTicket(k.id).catch((e) => console.error("[superagent] ticket launch failed", e)); }
      else if (rec) await this.runPendingAction(rec.id);
    }
    run.check();
    if (delivery) await this.sendImDelivery(delivery.id);
    else if (fullReply && !origin) {
      const target = batch.find((tr) => tr.replyToAgentId)?.replyToAgentId;
      if (target) await bounded(() => this.requirePaseo().agents.ref(target).send(truncate(fullReply, 2000), { activeTurnBehavior: "steer" }), "Router reply relay").catch((e) => console.error("[superagent] reply relay to agent failed", e));
    }
  }

  private sendImDelivery(id: string): Promise<void> {
    if (this.sendingDeliveries.has(id)) return this.deliveryChain;
    this.sendingDeliveries.add(id);
    const send = this.deliveryChain.then(async () => {
      let d = this.store.get().imDeliveries.find((x) => x.id === id);
      if (!d || d.status !== "pending") return;
      if (!this.imDeliveryInConversation(this.store.get(), d)) { await this.patchDelivery(id, (x) => { if (x.status === "pending") x.status = "failed"; }); return; }
      await this.store.update(() => {});
      if (d.workerRequest && d.nextPart === 0) {
        const cur = this.pendingImRequest(d.workerRequest);
        if (!cur) { await this.patchDelivery(id, (x) => { x.status = "sent"; x.nextPart = x.parts.length; }); return; }
        if (this.replySink?.sendRequestCard) {
          const { origin } = d, card: ImRequestCard = {
            deliveryId: id, title: cur.ticket.title, text: d.parts.join("\n"),
            questions: cur.request.kind === "question" ? parseWorkerQuestions(cur.request.input)?.questions : undefined,
            allow: canRespondToWorkerPermission(cur.request, "allow"), deny: canRespondToWorkerPermission(cur.request, "deny"),
          };
          const msgId = await bounded(() => this.replySink!.sendRequestCard!(origin, card), "IM request card").catch(() => undefined);
          if (msgId !== undefined) {
            await this.patchDelivery(id, (x) => { x.nextPart = x.parts.length; x.status = "sent"; x.updatedAt = this.now().toISOString(); if (msgId) x.sentMessageIds = [...(x.sentMessageIds ?? []), msgId]; });
            return;
          }
        }
      }
      while (d && d.nextPart < d.parts.length) {
        const { origin, parts, nextPart } = d;
        let sentId: string | null;
        try {
          if (!this.replySink) throw new Error("IM reply channel is not available");
          sentId = (await bounded(() => this.replySink!.send(origin, parts[nextPart]), "IM reply")) || null;
        } catch {
          await this.patchDelivery(id, (x) => { x.status = "failed"; x.updatedAt = new Date().toISOString(); });
          console.error(`[superagent] IM delivery ${id} failed at part ${nextPart + 1}/${parts.length}`);
          return;
        }
        await this.patchDelivery(id, (x) => { x.nextPart++; x.updatedAt = new Date().toISOString(); if (sentId) x.sentMessageIds = [...(x.sentMessageIds ?? []), sentId]; if (x.nextPart === x.parts.length) x.status = "sent"; });
        d = this.store.get().imDeliveries.find((x) => x.id === id);
      }
    });
    return (this.deliveryChain = send.catch((e) => console.error("[superagent] IM outbox processing failed", e)).finally(() => this.sendingDeliveries.delete(id)));
  }

  async retryImDelivery(id: string): Promise<void> {
    await this.store.ready;
    const state = this.store.get(), d = state.imDeliveries.find((x) => x.id === id);
    if (!d) throw new Error("IM delivery not found");
    if (d.status !== "failed") throw new Error(t("server.engine.resendNotFailed"));
    if (!this.imDeliveryInConversation(state, d)) throw new Error(t("server.engine.resendOutsideConversation"));
    await this.patchDelivery(id, (x) => { x.status = "pending"; });
    await this.sendImDelivery(id);
    const status = this.store.get().imDeliveries.find((x) => x.id === id)?.status;
    if (status === "failed") throw new Error(t("server.engine.resendFailed"));
    if (status !== "sent") throw new Error(t("server.engine.resendIncomplete"));
  }

  private imDeliveryInConversation(state: SuperagentState, d: ImDelivery): boolean {
    if (!matchesConversation(state.threads.find((th) => th.id === d.threadId), d.origin)) return false;
    return !d.workerRequest || state.tickets.some((k) => k.id === d.workerRequest!.ticketId && ticketInConversation(state, k, d.threadId));
  }

  // -------------------------------------------------------- pending actions

  private runPendingAction(recordId: string): Promise<void> {
    return (this.actionChain = this.actionChain.then(() => this.executePendingAction(recordId).catch((e) => console.error("[superagent] pending action execution failed", e))));
  }

  private async executePendingAction(recordId: string): Promise<void> {
    await this.store.ready;
    const state = this.store.get(), rec = state.pendingActions.find((a) => a.id === recordId);
    if (!rec || state.pendingActions.find((a) => a.threadId === rec.threadId)?.id !== recordId) return;
    if (rec.ticketId && !state.tickets.some((k) => k.id === rec.ticketId && ticketInConversation(state, k, rec.threadId))) {
      await this.store.update((next) => { next.pendingActions = next.pendingActions.filter((a) => a.id !== recordId); const d = next.decisions.find((x) => x.id === rec.decisionId); if (d) d.rationale = "Action unavailable in this conversation"; });
      return;
    }
    if (rec.attempts >= MAX_ACTION_ATTEMPTS) return this.abandonPendingAction(rec, `${rec.kind} exceeded ${MAX_ACTION_ATTEMPTS} attempts`);
    const attempt = rec.attempts + 1;
    await this.store.update((next) => { const target = next.pendingActions.find((a) => a.id === recordId); if (target && target.attempts === attempt - 1) target.attempts = attempt; });
    const deadline = new Deadline(30_000, "Router action");
    let out: { ok: true } | { ok: false; error: string };
    try { out = await deadline.wait(() => this.performPendingAction(rec, () => deadline.check())); }
    catch (error) {
      if (!(error instanceof DeadlineError)) throw error;
      await this.store.update((next) => {
        next.pendingActions = next.pendingActions.filter((a) => a.id !== recordId);
        const d = next.decisions.find((x) => x.id === rec.decisionId);
        if (d) d.rationale = `${d.rationale ?? ""}\nAction timed out; delivery uncertain; automatic replay paused`.trim();
      });
      await this.notifyThread(rec.threadId, t("server.engine.actionTimedOut", { kind: rec.kind }));
      return;
    } finally { deadline.cancel(); }
    if (out.ok) { await this.store.update((next) => { next.pendingActions = next.pendingActions.filter((a) => a.id !== recordId); }); this.actionFailures.delete(rec.threadId); return; }
    console.error(`[superagent] ${rec.kind} action failed (attempt ${attempt}/${MAX_ACTION_ATTEMPTS}) on thread ${rec.threadId}: ${out.error}`);
    const cur = this.store.get().pendingActions.find((a) => a.id === recordId);
    if (cur && cur.attempts >= MAX_ACTION_ATTEMPTS) await this.abandonPendingAction(cur, out.error);
  }

  private async abandonPendingAction(rec: PendingAction, error: string): Promise<void> {
    const note = `${rec.kind} action failed: ${truncate(error, 200)}`;
    await this.store.update((next) => {
      next.pendingActions = next.pendingActions.filter((a) => a.id !== rec.id);
      const d = next.decisions.find((x) => x.id === rec.decisionId);
      if (d) for (const tr of next.triggers) if (d.triggerIds.includes(tr.id)) tr.note = note;
    });
    const failures = (this.actionFailures.get(rec.threadId) ?? 0) + 1;
    this.actionFailures.set(rec.threadId, failures);
    if (failures >= MAX_ABANDONED_ACTIONS) return console.error(`[superagent] thread ${rec.threadId} abandoned ${failures} actions in a row; holding off further re-enqueueing`);
    const thread = this.store.get().threads.find((th) => th.id === rec.threadId);
    if (!thread) return;
    const src = latestOrigin(this.store.get(), rec.threadId);
    const detail = rec.kind === "steer" && rec.text ? `Undelivered instruction for ${rec.ticketId}: "${truncate(rec.text, 400)}"` : `Intent: ${rec.kind}${rec.ticketId ? ` ${rec.ticketId}` : ""} (see the matching router decision).`;
    await this.store.update((next) => next.triggers.push(makeTrigger({
      kind: "engine", sender: "engine", threadKey: thread.key, threadId: rec.threadId,
      text: `[engine] Router ${rec.kind} action failed after ${rec.attempts} attempts: ${truncate(error, 300)}.\n${detail}`,
      replyToAgentId: src?.replyToAgentId ?? null, origin: src?.origin ?? null,
    })));
    this.scheduleEval(rec.threadId, 0);
  }

  private async performPendingAction(rec: PendingAction, check: () => void = () => {}): Promise<{ ok: true } | { ok: false; error: string }> {
    const paseo = this.requirePaseo();
    if (rec.kind === "respond") {
      const k = this.store.get().tickets.find((x) => x.id === rec.ticketId);
      if (!k || TERMINAL_TICKET_STATUSES.includes(k.status)) return { ok: true };
      if (!rec.workerAgentId || k.workerAgentId !== rec.workerAgentId) return { ok: false, error: "Worker changed since the response was planned; refusing to answer another session" };
      if (!rec.requestId || !rec.response) return { ok: false, error: "Missing requestId/response" };
      await this.syncWorkerPermissions(rec.workerAgentId);
      check();
      const req = this.store.get().tickets.find((x) => x.id === k.id)?.pendingRequests?.find((r) => r.id === rec.requestId);
      if (!req) { await this.workerPermissionResolved(rec.workerAgentId); return { ok: true }; }
      if (!routerMayRespond(req, rec.response)) {
        console.warn(`[superagent] dropped a Router approval of ${req.kind} request ${req.id}; it needs the human's confirmation`);
        await this.notifyThread(rec.threadId, this.approvalNotice(k, req), { outcome: "reply", ticketId: k.id, workerApprovalNotice: true, rationale: `blocked Router approval of ${req.kind} request ${req.id}: only the human can approve it` });
        return { ok: true };
      }
      if (rec.response.selectedActionId) {
        const acts = req.actions as { id: string; behavior: string }[] | undefined;
        if (!Array.isArray(acts) || !acts.some((a) => a.id === rec.response?.selectedActionId && a.behavior === rec.response?.behavior)) return { ok: false, error: "selectedActionId must match a request action and its allow/deny behavior" };
      }
      if (req.kind === "question" && rec.response.behavior === "allow") {
        const answers = rec.response.updatedInput?.answers;
        const okVal = (v: unknown) => typeof v === "string" ? Boolean(v.trim()) : Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim());
        if (!answers || typeof answers !== "object" || Array.isArray(answers) || !Object.keys(answers).length || !Object.values(answers).every(okVal)) return { ok: false, error: "Question responses require nonempty updatedInput.answers keyed by question header" };
        const qs = (req.input as { questions?: { header?: string; question?: string }[] } | undefined)?.questions;
        if (Array.isArray(qs) && qs.some((q) => { const key = q.header || q.question; return key && !okVal((answers as Record<string, unknown>)[key]); })) return { ok: false, error: "Answer every question using its header (question text when no header)" };
      }
      try { await paseo.agents.ref(rec.workerAgentId).respondToPermission({ requestId: rec.requestId, response: rec.response }); await this.workerPermissionResolved(rec.workerAgentId); return { ok: true }; }
      catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    if (rec.kind === "steer") return this.applySteer(rec.ticketId ?? "", rec.text ?? "", rec.mode ?? "steer", check);
    if (rec.kind === "cancel") { const k = this.store.get().tickets.find((x) => x.id === rec.ticketId); if (k) await this.cancelTicket(k.id); return { ok: true }; }
    if (rec.kind === "retry") { const k = this.store.get().tickets.find((x) => x.id === rec.ticketId); if (k && TERMINAL_TICKET_STATUSES.includes(k.status)) await this.retryTicket(k.id, check); return { ok: true }; }
    const state = this.store.get();
    if (!state.threads.find((th) => th.id === rec.threadId)) return { ok: true };
    const retiring = state.tickets.filter((k) => k.threadId === rec.threadId && k.workerAgentId);
    await this.markThreadClosed(rec.threadId);
    for (const k of retiring) await retireWorker(paseo, k, true);
    return { ok: true };
  }

  // -------------------------------------------------------------- workers

  private async startTicket(ticketId: string): Promise<void> {
    await this.store.ready;
    const paseo = this.requirePaseo(), state = this.store.get(), ticket = state.tickets.find((k) => k.id === ticketId);
    if (!ticket || ticket.status !== "pending") return;
    let workerProvider: string, profile: string | null, modeId: string, thinkingOptionId: string;
    try {
      ({ provider: workerProvider, profile, modeId, thinkingOptionId } = await this.resolveTicketWorker(ticket, state));
      if (!workerProvider) throw new Error("no available provider for workers");
    } catch (error) {
      const msg = truncate(error instanceof Error ? error.message : String(error), 500);
      await this.patchTicket(ticketId, (k) => { if (k.status === "pending" && k.lastError !== msg) { k.lastError = msg; k.updatedAt = new Date().toISOString(); } });
      throw error;
    }
    if (!profile && state.kv.workerProvider !== workerProvider) await this.store.update((next) => { next.kv.workerProvider = workerProvider; });
    const now = new Date().toISOString();
    let attempt = 0;
    await this.patchTicket(ticketId, (k, next) => {
      if (k.status !== "pending" || next.threads.find((th) => th.id === k.threadId)?.state !== "active") return;
      Object.assign(k, { status: "launching", attempts: (attempt = k.attempts + 1), startedAt: now, lastError: null, profile, provider: workerProvider, updatedAt: now });
    });
    if (!attempt) return;
    const cur = this.store.get().tickets.find((k) => k.id === ticketId);
    if (!cur || cur.status !== "launching" || cur.attempts !== attempt || cur.startedAt !== now) return;
    try {
      const { dir: workingDir, custom } = this.ticketWorkingDir(cur.profile);
      const issue = await this.inspectDir(workingDir);
      if (issue) throw new Error(issue);
      const launch = await launchWorker(paseo, workerProvider, cur, {
        modeId, thinkingOptionId, workingDir, isolation: this.settingsValues.workerIsolation,
        instructionFiles: await this.instructionFilesFor(workingDir), background: this.settingsValues.workerBackground,
        attempt: (cur.attemptHistory ?? []).length + 1,
        sharedWorkspace: this.settingsValues.workerIsolation === "shared" ? await this.sharedWorkspaceFor(workingDir, custom && cur.profile ? cur.profile : workspaceTitles(DEFAULT_WORKSPACE_TITLE)) : null,
      });
      let accepted = false;
      await this.patchTicket(ticketId, (k, next) => {
        if (k.status !== "launching" || k.attempts !== attempt || k.startedAt !== now || next.threads.find((th) => th.id === k.threadId)?.state !== "active") return;
        Object.assign(k, { workerAgentId: launch.agentId, workspaceId: launch.workspaceId, ownsWorkspace: launch.ownsWorkspace, branchName: launch.branchName, status: "running", updatedAt: new Date().toISOString() });
        clearWorkerRequests(next, k);
        accepted = true;
      });
      if (accepted) this.watchTicket(ticketId);
      else await retireWorker(paseo, { ...cur, workerAgentId: launch.agentId, workspaceId: launch.workspaceId, ownsWorkspace: launch.ownsWorkspace }, true);
    } catch (error) { await this.settleLaunchFailure(ticketId, error instanceof Error ? error.message : String(error), { attempt, startedAt: now }); }
  }

  private async settleLaunchFailure(ticketId: string, message: string, launch?: { attempt: number; startedAt: string }): Promise<void> {
    let settled = false;
    await this.patchTicket(ticketId, (k) => {
      if (k.status !== "launching" || (launch && (k.attempts !== launch.attempt || k.startedAt !== launch.startedAt))) return;
      settled = true; k.lastError = truncate(message, 500); k.updatedAt = new Date().toISOString();
      k.status = k.attempts > this.settingsValues.maxTicketAttempts ? "failed" : "pending";
    });
    if (!settled) return;
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (k?.status === "pending") await this.startTicket(ticketId).catch((e) => console.error("[superagent] ticket retry launch failed", e));
    else if (k?.status === "failed") await this.enqueueReport(k.threadId, k, `Launch failed: ${truncate(message, 500)}`);
  }

  private watchTicket(ticketId: string): void {
    if (this.watchedTickets.has(ticketId)) return;
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k?.workerAgentId) return;
    const token = Symbol(ticketId), agentId = k.workerAgentId, attempt = k.attempts;
    this.watchedTickets.set(ticketId, token);
    void this.requirePaseo().agents.ref(agentId).waitForFinish(this.settingsValues.workerTimeoutMin * 60_000).then(async (res) => {
      if (this.watchedTickets.get(ticketId) !== token) return;
      this.watchedTickets.delete(ticketId);
      const cur = this.store.get().tickets.find((x) => x.id === ticketId);
      if (!this.primed || cur?.workerAgentId !== agentId || cur.attempts !== attempt || await this.syncWorkerPermissions(agentId)) return;
      if (res.status === "idle") await this.settleTicketRun(ticketId, null, agentId);
      else if (res.status === "error") await this.settleTicketRun(ticketId, res.error ?? "turn failed", agentId);
      else if (res.status === "permission") this.watchTicket(ticketId);
    }).catch((e) => { console.error("[superagent] worker watch failed", e); if (this.watchedTickets.get(ticketId) === token) this.watchedTickets.delete(ticketId); });
  }

  private async settleTicketRun(ticketId: string, failure: string | null, expectedAgentId?: string): Promise<void> {
    const paseo = this.requirePaseo(), k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k || (expectedAgentId && k.workerAgentId !== expectedAgentId) || !["running", "launching"].includes(k.status)) return;
    const { attempts: attempt, startedAt, workerAgentId } = k, done = failure === null;
    if (workerAgentId && await this.syncWorkerPermissions(workerAgentId)) return;
    this.watchedTickets.delete(ticketId);
    const report = workerAgentId ? await harvestReport(paseo, workerAgentId) : null, now = new Date().toISOString();
    let settled = false;
    await this.patchTicket(ticketId, (target, next) => {
      if (!["running", "launching"].includes(target.status) || target.attempts !== attempt || target.startedAt !== startedAt || target.workerAgentId !== workerAgentId) return;
      settled = true; target.updatedAt = now;
      if (done) { target.status = !target.speculative && (target.subscribed || conversationFollows(next, target).length > 0) ? "waiting" : "completed"; target.report = report; }
      else {
        target.lastError = truncate(failure, 500);
        if (target.attempts <= this.settingsValues.maxTicketAttempts && workerAgentId) { target.status = "running"; target.startedAt = now; target.attempts++; }
        else target.status = "failed";
      }
    });
    if (!settled) return;
    const target = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!target) return;
    if (target.status === "running" && target.workerAgentId) {
      await paseo.agents.ref(target.workerAgentId).send(`Your previous run failed (${truncate(failure ?? "", 200)}). Continue the task from where it stopped.`).catch((e) => console.error("[superagent] worker continue prompt failed", e));
      this.watchTicket(ticketId);
    } else if (["waiting", "completed", "failed"].includes(target.status)) {
      const text = done ? report ?? "(no report text)" : `Worker failed: ${truncate(failure ?? "", 500)}`;
      if (target.speculative) await this.settleSpeculative(target, text, done);
      else for (const tid of this.reportThreads(target)) await this.enqueueReport(tid, target, text);
    }
  }

  private reportThreads(ticket: Ticket): string[] {
    const state = this.store.get();
    return [...new Set([ticket.threadId, ...conversationFollows(state, ticket).filter((id) => state.threads.find((th) => th.id === id)?.state === "active")])];
  }

  private async settleSpeculative(ticket: Ticket, text: string, done: boolean): Promise<void> {
    if (done && !/^\s*(?:\*\*)?DISCARD\b/i.test(text)) return this.enqueueReport(ticket.threadId, ticket, `(speculative background attempt — nobody asked; relay only if still useful)\n${text}`);
    const thread = this.store.get().threads.find((th) => th.id === ticket.threadId);
    await this.store.update((next) => next.triggers.push(makeTrigger({
      kind: "report", sender: `worker:${ticket.id}`, threadKey: thread?.key ?? `manual:${ticket.threadId}`, threadId: ticket.threadId,
      text: `Worker report for "${ticket.title}":\n${truncate(text, 2000)}`, status: "evaluated", note: done ? "speculative attempt discarded" : "speculative attempt failed; discarded",
    })));
    await retireWorker(this.requirePaseo(), ticket, true);
  }

  // ------------------------------------------------------------ watchdog

  private async recover(): Promise<void> {
    await this.store.ready;
    await this.flushQueuedBeforeStart();
    const state = this.store.get();
    for (const th of state.threads) if (th.state === "active" && state.triggers.some((tr) => tr.threadId === th.id && tr.status === "pending")) this.scheduleEval(th.id, 0);
    for (const k of state.tickets) if (["running", "launching"].includes(k.status) && k.workerAgentId) this.watchTicket(k.id);
    await this.watchdogTick();
  }

  private async flushQueuedBeforeStart(): Promise<void> {
    for (const tr of this.store.get().triggers.filter((x) => x.status === "pending" && x.note === QUEUED_BEFORE_START).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))) {
      const cmd = tr.threadId ? humanApprovalCommand(tr) : null, imCmd = tr.threadId ? imRequestCommand(tr) : null;
      await this.store.update((next) => {
        const target = next.triggers.find((x) => x.id === tr.id);
        if (target?.note === QUEUED_BEFORE_START) target.note = null;
        if (target && (cmd || imCmd)) { target.status = "delivered"; target.note = "approval command"; }
      });
      if (cmd || imCmd) {
        const target = this.store.get().triggers.find((x) => x.id === tr.id);
        if (target) await (imCmd ? this.executeImRequest(target, imCmd) : this.executeApprovalCommand(target, cmd!));
        continue;
      }
      if (!tr.context && tr.threadId) {
        const direct = this.subscribedTickets(this.store.get(), tr.threadId).filter((k) => k.workerAgentId);
        if (direct.length) await this.deliverDirect({ ...tr, note: null }, direct);
      }
    }
  }

  private async watchdogTick(): Promise<void> {
    if (!this.primed || !this.paseo || this.watchdogInFlight) return;
    this.watchdogInFlight = true;
    try {
      this.lastWatchdogNote = await this.reconcile();
      this.lastWatchdogAt = new Date().toISOString();
      void this.maybePatrol().catch((e) => console.error("[superagent] watchdog patrol failed", e));
    } finally { this.watchdogInFlight = false; }
  }

  private prepareImDelivery(decision: Decision, origin: TriggerOrigin, text: string, workerRequest?: ImDelivery["workerRequest"]): ImDelivery {
    return { id: `im-${decision.id}`, threadId: decision.threadId, origin, workerRequest, parts: splitImReply(text, this.settingsValues.imReplyMaxChars), nextPart: 0, status: "pending", sentMessageIds: [], createdAt: decision.createdAt, updatedAt: decision.createdAt };
  }

  private async notifyThread(
    threadId: string, text: string,
    opts: { outcome?: "error" | "reply"; ticketId?: string | null; rationale?: string; triggerIds?: string[]; workerApprovalNotice?: true; origin?: TriggerOrigin; workerRequest?: ImDelivery["workerRequest"]; hostOnly?: boolean } = {},
  ): Promise<void> {
    const src = latestOrigin(this.store.get(), threadId);
    const dec = opts.outcome === "reply"
      ? newDecision(threadId, opts.triggerIds ?? [], "reply", { reply: text, rationale: opts.rationale ?? null, ticketId: opts.ticketId ?? null, workerApprovalNotice: opts.workerApprovalNotice })
      : newDecision(threadId, opts.triggerIds ?? [], "error", { rationale: text, ticketId: opts.ticketId ?? null });
    const origin = opts.hostOnly ? null : opts.origin ?? src?.origin;
    const delivery = origin ? this.prepareImDelivery(dec, origin, text, opts.workerRequest) : null;
    await this.store.update((next) => { next.decisions.push(dec); if (delivery) next.imDeliveries.push(delivery); });
    if (delivery) void this.sendImDelivery(delivery.id);
    else if (!opts.hostOnly && src?.replyToAgentId) await bounded(() => this.requirePaseo().agents.ref(src.replyToAgentId!).send(text), "engine notice").catch((e) => console.error("[superagent] notice failed", e));
  }

  private threadHasPendingWork(threadId: string): boolean {
    const state = this.store.get();
    return this.evalRuns.has(threadId) || this.currentEvalThread === threadId || this.evalQueued.has(threadId) || this.batchTimers.has(threadId)
      || state.triggers.some((tr) => tr.threadId === threadId && tr.status === "pending")
      || state.pendingActions.some((a) => a.threadId === threadId)
      || state.imDeliveries.some((d) => d.threadId === threadId && d.status !== "sent" && this.imDeliveryInConversation(state, d));
  }

  private canExpireThread(threadId: string, cutoff: number, daily: boolean): boolean {
    const state = this.store.get(), th = state.threads.find((x) => x.id === threadId);
    if (!th || th.state !== "active" || this.threadHasPendingWork(threadId) || (!daily && Date.parse(th.lastActivityAt ?? th.updatedAt) > cutoff)) return false;
    return !state.tickets.some((k) => (k.threadId === threadId || conversationFollows(state, k).includes(threadId))
      && (["pending", "launching", "running"].includes(k.status) || Boolean(k.pendingRequests?.length) || k.retireRequested || (!daily && k.status === "waiting")
        || (k.threadId === threadId && conversationFollows(state, k).some((id) => state.threads.some((o) => o.id === id && o.state === "active")))));
  }

  private touchThreads(state: SuperagentState, ids: string[], at: string): void {
    for (const id of ids) { const th = state.threads.find((x) => x.id === id); if (th && Date.parse(at) > Date.parse(th.lastActivityAt ?? th.updatedAt)) th.lastActivityAt = at; }
  }

  private async expireIdleWorker(ticketId: string): Promise<void> {
    if (this.retiringTickets.has(ticketId)) return;
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k?.workerAgentId) return;
    const cutoff = this.now().getTime() - this.settingsValues.workerIdleTimeoutMin * 60_000;
    const eligible = () => !this.sendingWorkers.has(ticketId) && (k.retireRequested || (k.status === "waiting" && !k.pendingRequests?.length && Date.parse(k.updatedAt) <= cutoff
      && ![k.threadId, ...conversationFollows(this.store.get(), k)].some((id) => this.threadHasPendingWork(id))));
    if (!eligible()) return;
    this.retiringTickets.add(ticketId);
    const agentId = k.workerAgentId;
    try {
      const live = await bounded(() => this.requirePaseo().agents.ref(agentId).refresh(), "idle Worker refresh");
      if (live?.agent.updatedAt && !k.retireRequested && Date.parse(live.agent.updatedAt) > Date.parse(k.updatedAt)) {
        await this.store.update((next) => { k.updatedAt = live.agent.updatedAt; this.touchThreads(next, [k.threadId, ...conversationFollows(next, k)], live.agent.updatedAt); });
      }
      if (!eligible() || k.workerAgentId !== agentId) return;
      if (live && !live.agent.archivedAt && (live.agent.status === "running" || live.agent.status === "initializing" || live.agent.pendingPermissions?.length || (!k.retireRequested && (live.agent.backgroundWork?.count ?? 0) > 0))) return;
      await this.store.update(() => Object.assign(k, { status: "completed", subscribed: false, follows: [], retireRequested: true }));
      await bounded(() => this.requirePaseo().agents.ref(agentId).archive(), "idle Worker archive");
      if (k.ownsWorkspace && k.workspaceId) await bounded(() => this.requirePaseo().workspaces.ref(k.workspaceId!).archive(), "idle Worker workspace archive");
      await this.store.update(() => { if (k.workerAgentId === agentId) { k.workerAgentId = null; if (k.ownsWorkspace) k.workspaceId = null; k.retireRequested = false; } });
    } catch (e) { console.error("[superagent] idle Worker retirement failed", e); }
    finally { this.retiringTickets.delete(ticketId); }
  }

  private async remindRequestWait(ticketId: string): Promise<void> {
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k?.pendingRequests?.length || k.requestWaitNotifiedAt || this.now().getTime() - Date.parse(k.requestWaitSince ?? k.updatedAt) < 24 * 60 * 60_000) return;
    await this.store.update(() => { k.requestWaitNotifiedAt = this.now().toISOString(); });
    await this.notifyThread(k.threadId, t("server.engine.waitingTooLong", { title: k.title }));
  }

  // ------------------------------------------------------- LLM watchdog

  async maybePatrol(force = false): Promise<void> {
    await this.store.ready;
    await this.settingsReady;
    const s = this.settingsValues, last = this.store.get().kv.watchdog?.lastRunAt;
    if (!s.watchdogEnabled || !this.primed || !this.paseo || this.patrolInFlight || (!force && last && Date.now() - Date.parse(last) < s.watchdogIntervalMin * 60_000)) return;
    const run = (this.patrolRun = new Deadline(WATCHDOG_RUN_TIMEOUT_MS, "Watchdog patrol"));
    this.patrolInFlight = true; this.markChanged();
    try { await run.wait(() => this.runPatrol(run)); }
    catch (error) {
      if (this.primed) await this.updateWatchdogState({ lastRunAt: this.now().toISOString(), lastError: truncate(error instanceof Error ? error.message : String(error), 400), lastActions: 0, inference: undefined });
      throw error;
    } finally { run.cancel(); this.patrolRun = null; this.patrolInFlight = false; this.markChanged(); }
  }

  private updateWatchdogState(patch: Partial<WatchdogState>) {
    return this.store.update((next) => { const cur = next.kv.watchdog ?? { lastActions: 0, seen: {} }; next.kv.watchdog = { ...cur, ...patch, seen: patch.seen ?? cur.seen ?? {} }; });
  }

  private async runPatrol(run: Deadline): Promise<void> {
    const now = this.now(), state = this.store.get();
    const tickets = new Map(state.tickets.map((k) => [k.id, { status: k.status, workerAgentId: k.workerAgentId, attempts: k.attempts, updatedAt: k.updatedAt }]));
    const threads = new Map(state.threads.filter((th) => th.state === "active").map((th) => [th.id, { updatedAt: th.updatedAt, evalRetry: th.evalRetry }]));
    const { digest, seen } = await collectPatrolDigest(this.requirePaseo(), state, now, run, { intervalMin: this.settingsValues.watchdogIntervalMin, maxActionAttempts: MAX_ACTION_ATTEMPTS, evalFailures: this.evalFailures, evalErrors: this.evalErrors });
    run.check();
    if (digest.tickets.every((k) => k.parked) && !digest.health.length) {
      await this.updateWatchdogState({ lastRunAt: now.toISOString(), lastSummary: digest.tickets.length ? `nothing to patrol: ${digest.tickets.length} parked waiting ticket(s)` : "nothing to patrol", lastError: null, lastActions: 0, seen, inference: undefined });
      return;
    }
    const config = this.inferenceConfig("watchdog");
    const parsed = await runInference({ config, instructions: composeWatchdogInstructions(), context: composePatrolPrompt(digest, null), recall: this.inferenceRecall("watchdog"), parse: parseWatchdogVerdict, repair: (err) => `The verdict could not be parsed: ${err}\nReturn the full patrol JSON with summary and actions.`, deadline: run }, this.inferenceRequest);
    run.check();
    if ("error" in parsed) { await this.updateWatchdogState({ provider: config.model, lastRunAt: now.toISOString(), lastError: `unparsed: ${truncate(parsed.error, 300)}`, lastActions: 0, inference: parsed.trace }); return; }
    const executed = await this.executeWatchdogActions(parsed.verdict.actions, run, (th, k) => {
      const pt = threads.get(th.id), pk = k ? tickets.get(k.id) : null;
      return Boolean(pt && th.state === "active" && (k ? pk && k.status === pk.status && k.workerAgentId === pk.workerAgentId && k.attempts === pk.attempts && k.updatedAt === pk.updatedAt : th.updatedAt === pt.updatedAt && isDeepStrictEqual(th.evalRetry, pt.evalRetry)));
    });
    run.check();
    await this.updateWatchdogState({ provider: config.model, lastRunAt: now.toISOString(), lastSummary: truncate(parsed.verdict.summary, 300), lastError: null, lastActions: executed, seen, inference: parsed.trace });
  }

  private async executeWatchdogActions(actions: WatchdogAction[], run: Deadline, current: (th: Thread, k?: Ticket) => boolean): Promise<number> {
    let executed = 0;
    for (const a of actions) {
      run.check();
      const state = this.store.get(), k = "ticketId" in a && a.ticketId ? state.tickets.find((x) => x.id === a.ticketId) : undefined;
      const th = state.threads.find((x) => x.id === (("threadId" in a && a.threadId) || k?.threadId));
      if (!th || ("ticketId" in a && a.ticketId && !k) || (k && k.threadId !== th.id && !conversationFollows(state, k).includes(th.id)) || !current(th, k)) {
        console.warn(`[superagent] watchdog ${a.action} skipped: unknown or changed target`); continue;
      }
      let note: string;
      try {
        if (a.action === "nudge" || a.action === "interrupt") {
          if (!k) continue;
          const out = await this.applySteer(k.id, "[watchdog] Review your mandate and recent progress before continuing.", a.action === "interrupt" ? "interrupt" : "steer", () => run.check());
          if (!out.ok) throw new Error(out.error);
          note = `${a.action}: ${a.text}`;
        } else if (a.action === "cancel") { if (!k) continue; await this.cancelTicket(k.id); note = `cancel: ${a.reason}`; await this.enqueueEngineNote(th.id, "[watchdog] A Worker task was canceled. See the Paseo activity for details."); }
        else if (a.action === "retry") { if (!k) continue; await this.retryTicket(k.id, () => run.check()); note = `retry${a.reason ? `: ${a.reason}` : ""}`; }
        else if (a.action === "reeval") { await this.forceEval(th.id); note = `reeval${a.reason ? `: ${a.reason}` : ""}`; }
        else { note = `escalate: ${a.text}`; await this.enqueueEngineNote(th.id, "[watchdog] A task needs the host user's attention. See the Paseo activity for details."); }
      } catch (e) { run.check(); note = `${a.action} failed: ${e instanceof Error ? e.message : String(e)}`; }
      run.check(); executed++;
      await this.store.update((next) => next.decisions.push(newDecision(th.id, [], "watchdog", { ticketId: k?.id ?? null, rationale: truncate(note, 500) })));
    }
    return executed;
  }

  private async enqueueEngineNote(threadId: string, text: string): Promise<void> {
    const state = this.store.get(), th = state.threads.find((x) => x.id === threadId);
    if (!th || th.state !== "active") return;
    const src = latestOrigin(state, threadId, { onlyProcessed: true });
    await this.store.update((next) => next.triggers.push(makeTrigger({ kind: "engine", sender: "watchdog", threadKey: th.key, threadId, text: truncate(text, 2000), replyToAgentId: src?.replyToAgentId ?? null, origin: src?.origin ?? null })));
    this.scheduleEval(threadId);
  }

  orchestrationRole(agentId: string): "worker" | null { return this.store.get().tickets.some((k) => k.workerAgentId === agentId) ? "worker" : null; }

  private async reconcile(): Promise<string | null> {
    await this.store.ready;
    const paseo = this.paseo;
    if (!paseo) return null;
    const state = this.store.get();
    let acted = 0;
    for (const d of state.imDeliveries) if (d.status === "pending" && !this.sendingDeliveries.has(d.id)) { acted++; void this.sendImDelivery(d.id); }
    for (const k of state.tickets) {
      if (k.status === "pending" && state.threads.find((th) => th.id === k.threadId)?.state === "active") { acted++; void this.startTicket(k.id).catch((e) => console.error("[superagent] pending ticket recovery failed", e)); }
      else if (k.status === "launching" && Date.now() - (k.startedAt ? Date.parse(k.startedAt) : 0) > LAUNCH_STUCK_MS) { acted++; await this.settleLaunchFailure(k.id, "launch stuck (watchdog)"); }
      else if (["running", "waiting"].includes(k.status) && k.workerAgentId) {
        const agentId = k.workerAgentId;
        try {
          if (await this.syncWorkerPermissions(agentId)) { await this.remindRequestWait(k.id); continue; }
          if (k.status !== "running") continue;
          const ref = await bounded(() => paseo.agents.ref(agentId).refresh(), "Worker refresh");
          if (ref?.agent.pendingPermissions?.length) { await this.syncWorkerPermissions(agentId); continue; }
          const { status } = ref?.agent ?? {}, timedOut = Date.now() - (k.startedAt ? Date.parse(k.startedAt) : Date.now()) > this.settingsValues.workerTimeoutMin * 60_000;
          if (ref?.agent.archivedAt) { acted++; await this.settleTicketRun(k.id, "worker agent was archived", agentId); }
          else if (status === "idle") { acted++; await this.settleTicketRun(k.id, null, agentId); }
          else if (status === "error") { acted++; await this.settleTicketRun(k.id, ref?.agent.lastError ?? "worker reported error", agentId); }
          else if (status === "running" && timedOut) { acted++; await bounded(() => paseo.agents.ref(agentId).reload(), "Worker interrupt").catch((e) => console.error("[superagent] worker timeout reload failed", e)); await this.settleTicketRun(k.id, `exceeded ${this.settingsValues.workerTimeoutMin}min runtime`, agentId); }
          else if (status === "running") this.watchTicket(k.id);
        } catch (e) { console.error("[superagent] watchdog refresh failed", agentId, e); }
      }
    }
    const heads = new Set<string>();
    for (const a of state.pendingActions) if (!heads.has(a.threadId)) { heads.add(a.threadId); acted++; void this.runPendingAction(a.id); }
    for (const tid of new Set(state.triggers.filter((tr): tr is Trigger & { threadId: string } => tr.status === "pending" && Boolean(tr.threadId)).map((tr) => tr.threadId))) {
      const th = state.threads.find((x) => x.id === tid);
      if (!th || th.state === "closed" || (this.evalFailures.get(tid) ?? th.evalRetry?.unparsed ?? 0) >= 3 || (this.evalErrors.get(tid) ?? th.evalRetry?.errors ?? 0) >= MAX_EVAL_ERRORS || (th.evalRetry?.nextAt && Date.parse(th.evalRetry.nextAt) > Date.now())) continue;
      if (!this.batchTimers.has(tid) && !this.evalQueued.has(tid) && !(this.evalInFlight && this.currentEvalThread === tid)) { acted++; this.scheduleEval(tid, 0); }
    }
    for (const k of this.store.get().tickets) await this.expireIdleWorker(k.id);
    const cutoff = this.now().getTime() - this.settingsValues.threadIdleTimeoutMin * 60_000;
    for (const th of this.store.get().threads) {
      const daily = Boolean(th.imDay && th.imDay < imDay(this.now()));
      if (!this.canExpireThread(th.id, cutoff, daily)) continue;
      let busy = false;
      for (const id of this.store.get().tickets.filter((k) => k.threadId === th.id).map((k) => k.workerAgentId).filter((x): x is string => Boolean(x))) {
        try {
          const live = await bounded(() => paseo.agents.ref(id).refresh(), "thread expiry refresh");
          if (live?.agent.updatedAt && !live.agent.archivedAt) await this.store.update((next) => this.touchThreads(next, [th.id], live.agent.updatedAt));
          if (live && !live.agent.archivedAt && (live.agent.status === "running" || live.agent.status === "initializing" || live.agent.pendingPermissions?.length)) { busy = true; break; }
        } catch { busy = true; break; }
      }
      if (!busy && this.canExpireThread(th.id, cutoff, daily)) { await this.closeThread(th.id); acted++; }
    }
    return acted ? `reconciled ${acted} item(s)` : null;
  }

  // -------------------------------------------------------------- actions

  async forceEval(threadId: string): Promise<void> {
    if (!this.store.get().threads.some((th) => th.id === threadId)) throw new Error("thread not found");
    this.evalFailures.delete(threadId); this.evalErrors.delete(threadId); this.actionFailures.delete(threadId);
    await this.store.update((next) => { const th = next.threads.find((x) => x.id === threadId); if (th) th.evalRetry = { errors: 0, unparsed: 0, nextAt: null }; });
    this.scheduleEval(threadId, 0);
  }

  async cancelTicket(ticketId: string): Promise<void> {
    const paseo = this.requirePaseo(), k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k) throw new Error("ticket not found");
    if (TERMINAL_TICKET_STATUSES.includes(k.status)) { if (k.workerAgentId) await retireWorker(paseo, k, true); return; }
    await this.patchTicket(ticketId, (x, next) => { x.status = "canceled"; x.subscribed = false; x.updatedAt = new Date().toISOString(); clearWorkerRequests(next, x); });
    this.watchedTickets.delete(ticketId);
    await retireWorker(paseo, k, true);
  }

  async retryTicket(ticketId: string, check: () => void = () => {}): Promise<void> {
    await this.store.ready;
    const paseo = this.requirePaseo(), k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k) throw new Error("ticket not found");
    if (k.retireRequested || this.retiringTickets.has(ticketId)) throw new Error("Worker is retiring; retry after cleanup completes");
    if (!TERMINAL_TICKET_STATUSES.includes(k.status)) throw new Error(`ticket is ${k.status}; only failed/canceled/completed tickets retry`);
    this.retiringTickets.add(ticketId);
    try {
      check();
      const previous = { ...k };
      this.watchedTickets.delete(ticketId);
      // Retry retains the worktree and must surface archive errors, unlike best-effort cleanup.
      if (previous.workerAgentId) await bounded(() => paseo.agents.ref(previous.workerAgentId!).archive(), "retry Worker archive");
      check();
      await this.store.durableUpdate((next) => {
        check();
        const x = next.tickets.find((ticket) => ticket.id === ticketId);
        if (!x || !TERMINAL_TICKET_STATUSES.includes(x.status) || x.workerAgentId !== previous.workerAgentId
          || next.threads.find((th) => th.id === x.threadId)?.state !== "active") throw new Error("Ticket or thread changed during retry");
        const history = x.attemptHistory ?? [];
        x.attemptHistory = [...history, { attempt: history.length + 1, workerAgentId: previous.workerAgentId ?? null,
          workspaceId: previous.workspaceId ?? null, ownsWorkspace: previous.ownsWorkspace ?? null, branchName: previous.branchName ?? null,
          status: previous.status, startedAt: previous.startedAt ?? null, finishedAt: previous.updatedAt, lastError: previous.lastError ?? null,
          report: previous.report ?? null, provider: previous.provider ?? null }];
        Object.assign(x, { status: "pending", workerAgentId: null, workspaceId: null, ownsWorkspace: null, branchName: null, provider: null,
          startedAt: null, attempts: 0, report: null, lastError: null, subscribed: true, requestWaitSince: null, requestWaitNotifiedAt: null,
          updatedAt: new Date().toISOString() });
        clearWorkerRequests(next, x);
      });
      await this.startTicket(ticketId);
    } finally { this.retiringTickets.delete(ticketId); }
  }

  async closeThread(threadId: string): Promise<void> {
    const retiring = this.store.get().tickets.filter((k) => k.threadId === threadId && k.workerAgentId);
    await this.markThreadClosed(threadId);
    for (const k of retiring) await retireWorker(this.requirePaseo(), k, true);
  }

  private inferenceConfig = (role: "router" | "watchdog"): InferenceConfig => ({
    baseUrl: this.settingsValues.inferenceBaseUrl, model: (role === "watchdog" ? this.settingsValues.watchdogModel : "") || this.settingsValues.routerModel,
    apiKey: this.settingsValues.inferenceApiKey, reasoningEffort: role === "router" ? this.settingsValues.routerReasoningEffort : undefined,
  });

  private inferenceRecall = (scope: RecallScope): Recall => ({
    list: async () => listThreads(this.recallState(scope)),
    read: (id) => readRecord(this.recallState(scope), id, this.paseo),
    search: async (q) => searchRecords(this.recallState(scope), q, scope === "watchdog" ? null : scope.threadId),
  });

  private recallState = (scope: RecallScope): ConversationRecords => scope === "watchdog" ? this.store.get() : conversationView(this.store.get(), scope.threadId);

  private async markThreadClosed(threadId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.store.update((next) => {
      const th = next.threads.find((x) => x.id === threadId);
      if (!th) return;
      th.state = "closed"; th.updatedAt = now;
      for (const k of next.tickets) {
        if (k.threadId === threadId && !TERMINAL_TICKET_STATUSES.includes(k.status)) { k.status = "canceled"; k.subscribed = false; k.updatedAt = now; clearWorkerRequests(next, k); }
        else if (k.threadId !== threadId && followsOf(k).includes(threadId)) { k.follows = followsOf(k).filter((id) => id !== threadId); k.updatedAt = now; }
      }
      for (const tr of next.triggers) if (tr.threadId === threadId && tr.status === "pending") { tr.status = "evaluated"; tr.note = "thread closed"; }
    });
  }

  private detachSub(k: Ticket, target: string | null): boolean {
    if (!target) { k.subscribed = false; k.follows = []; }
    else if (target === k.threadId) k.subscribed = false;
    else if (followsOf(k).includes(target)) k.follows = followsOf(k).filter((id) => id !== target);
    else return false;
    k.updatedAt = new Date().toISOString();
    if (k.status === "waiting" && !k.subscribed && !followsOf(k).length) { k.status = "completed"; return true; }
    return false;
  }

  async unsubscribe(threadId: string, ticketId: string): Promise<void> { await this.patchTicket(ticketId, (k) => this.detachSub(k, threadId)); }
  async readRecord(id: string, scope: RecallScope): Promise<string | null> { await this.store.ready; return readRecord(this.recallState(scope), id, this.paseo); }
  async searchRecords(q: string, scope: RecallScope): Promise<string> { await this.store.ready; return searchRecords(this.recallState(scope), q, scope === "watchdog" ? null : scope.threadId); }
  async listThreads(scope: RecallScope): Promise<string> { await this.store.ready; return listThreads(this.recallState(scope)); }

  async workerUnsubscribe(ticketId: string, threadId?: string): Promise<ToolOutcome> {
    await this.store.ready;
    const k = this.store.get().tickets.find((x) => x.id === ticketId);
    if (!k) return { ok: false, error: `ticket ${ticketId} does not exist` };
    if (!SUBSCRIBED_STATUSES.includes(k.status)) return { ok: false, error: `ticket ${ticketId} is ${k.status}; only running/waiting workers can unsubscribe` };
    const target = threadId?.trim() || null;
    if (target && target !== k.threadId && !followsOf(k).includes(target)) return { ok: false, error: `ticket ${ticketId} does not follow thread ${target}` };
    if ((!target || target === k.threadId) && !k.subscribed && (target || !followsOf(k).length)) return { ok: true, note: "already unsubscribed; future thread events go to the Router" };
    let completed = false;
    await this.patchTicket(ticketId, (cur) => { completed = this.detachSub(cur, target); });
    const scope = target ? ` from thread ${target}` : "";
    return { ok: true, note: completed ? `unsubscribed${scope}; the ticket is completed. Future thread events go to the Router.` : `unsubscribed${scope}; future thread events go to the Router instead of your session.` };
  }

  async workerHandback(ticketId: string, text: string, options: { unsubscribe?: boolean } = {}): Promise<ToolOutcome> {
    await this.store.ready;
    const message = text.trim();
    if (!message) return { ok: false, error: "handback text is empty" };
    const state = this.store.get(), k = state.tickets.find((x) => x.id === ticketId);
    if (!k) return { ok: false, error: `ticket ${ticketId} does not exist` };
    const th = state.threads.find((x) => x.id === k.threadId);
    if (!th || th.state === "closed") return { ok: false, error: "the thread of this ticket is closed; state the outcome in your final report instead" };
    if (options.unsubscribe && k.subscribed) await this.workerUnsubscribe(ticketId).catch((e) => console.error("[superagent] handback unsubscribe failed", e));
    const src = latestOrigin(state, th.id, { onlyProcessed: true }), now = new Date().toISOString();
    await this.store.update((next) => {
      next.triggers.push(makeTrigger({ kind: "engine", sender: `worker:${ticketId}`, threadKey: th.key, threadId: th.id, receivedAt: now, text: `[handback] ${message}`.slice(0, this.settingsValues.triggerMaxChars), replyToAgentId: src?.replyToAgentId ?? null, origin: src?.origin ?? null }));
      const target = next.threads.find((x) => x.id === th.id); if (target) target.updatedAt = now;
    });
    this.scheduleEval(th.id, 0);
    return { ok: true, note: "handed back to the Router for re-routing; continue with your own ticket." };
  }

  // ------------------------------------------------------------- snapshot

  snapshot(options: { includeClosed?: boolean; threadId?: string; omitRecords?: boolean } = {}): SuperagentSnapshot {
    const state = this.store.get(), s = this.settingsValues;
    const threads = state.threads
      .filter((th) => (!options.threadId || th.id === options.threadId) && (options.includeClosed || th.state === "active" || state.tickets.some((k) => k.threadId === th.id && k.status === "running")))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((th) => {
        const ticketCounts: Record<string, number> = {};
        for (const k of state.tickets) if (k.threadId === th.id) ticketCounts[k.status] = (ticketCounts[k.status] ?? 0) + 1;
        const last = state.decisions.reduce<Decision | null>((best, d) => d.threadId === th.id && (!best || d.createdAt >= best.createdAt) ? d : best, null);
        return { ...th, latestResult: th.latestResult ?? null, lastDecision: last ? { outcome: last.outcome, createdAt: last.createdAt } : null,
          pendingTriggers: state.triggers.filter((tr) => tr.threadId === th.id && tr.status === "pending").length, ticketCounts };
      });
    const inView = (id: string | null | undefined) => threads.some((th) => th.id === id);
    return {
      revision: this.revision, configured: Boolean(s.workingDir), inferenceConfigured: Boolean(s.inferenceBaseUrl && s.routerModel),
      workingDir: s.workingDir, workingDirIssue: this.cachedWorkingDirIssue(), routerProvider: s.routerModel || null,
      workerProvider: state.kv.workerProvider || s.workerProvider || null,
      workerProfiles: s.workerProfiles.map(({ name, provider, modeId, thinkingOptionId, description, workingDir }) => ({ name, provider, modeId: modeId ?? "", thinkingOptionId: thinkingOptionId ?? "", description, workingDir: workingDir ?? "" })),
      threads,
      tickets: state.tickets.map((k) => ({ ...k, follows: conversationFollows(state, k) })).filter((k) => inView(k.threadId) || k.follows.some(inView)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      triggers: options.omitRecords ? [] : state.triggers.filter((tr) => inView(tr.threadId)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 120),
      decisions: options.omitRecords ? [] : state.decisions.filter((d) => inView(d.threadId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 120),
      imDeliveries: state.imDeliveries.filter((d) => !options.threadId || d.threadId === options.threadId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(({ id, threadId, origin, parts, nextPart, status, updatedAt }) => ({ id, threadId, title: state.threads.find((th) => th.id === threadId)?.title ?? threadId, channel: origin.channel, totalParts: parts.length, nextPart, status, updatedAt, preview: deliveryPreview(parts) })),
      engine: {
        running: this.primed, primed: this.primed, lastWatchdogAt: this.lastWatchdogAt, lastWatchdogNote: this.lastWatchdogNote, evalInFlight: this.evalInFlight, currentEvalThreadId: this.currentEvalThread,
        patrol: { enabled: s.watchdogEnabled, lastRunAt: state.kv.watchdog?.lastRunAt ?? null, lastSummary: state.kv.watchdog?.lastSummary ?? null, lastError: state.kv.watchdog?.lastError ?? null, inference: state.kv.watchdog?.inference, running: this.patrolInFlight },
      },
      chatTabs: this.chatTabs(),
    };
  }

  chatTabs(): ChatTabs {
    const state = this.store.get();
    const tabs = state.kv.chatTabs ? pruneChatTabs(state.kv.chatTabs, new Set(state.threads.map((th) => th.id))) : defaultChatTabs(state.threads, state.triggers);
    return { ...tabs, titles: tabs.titles ?? {} };
  }

  async saveChatTabs(tabs: ChatTabs): Promise<void> {
    await this.store.ready;
    await this.store.update((next) => { const pruned = pruneChatTabs(tabs, new Set(next.threads.map((th) => th.id))); next.kv = { ...next.kv, chatTabs: { ...pruned, titles: pruned.titles ?? {} } }; });
  }

  // ------------------------------------------------------------- helpers

  private instructionFilesFor = (dir: string) => this.settingsValues.workerIsolation !== "shared" ? Promise.resolve([]) : findInstructionFiles(dir, this.workingDirProbe).catch(() => []);

  private ticketWorkingDir(profileName: string | null | undefined) {
    const customDir = profileName ? this.settingsValues.workerProfiles.find((p) => p.name === profileName)?.workingDir?.trim() : "";
    const defaultDir = this.settingsValues.workingDir.trim();
    return customDir && resolve(customDir) !== resolve(defaultDir) ? { dir: customDir, custom: true } : { dir: defaultDir, custom: false };
  }

  private inspectDir = (dir: string) => resolve(dir) === resolve(this.settingsValues.workingDir)
    ? this.refreshWorkingDirIssue()
    : inspectWorkingDir(dir, this.settingsValues.workerIsolation, this.workingDirProbe).catch((e) => { console.error("[superagent] working directory check failed", e); return null; });

  private sharedWorkspaceFor(dir: string, title: string | readonly string[]): Promise<PaseoWorkspaceHandle> {
    const directory = resolve(dir);
    const ensure = this.workspaceChain.then(() => {
      const deadline = new Deadline(30_000, "shared workspace lookup");
      return deadline.wait(async () => {
        const cached = this.sharedWorkspaceCache.get(directory);
        if (cached) {
          const desc = await cached.refresh().catch(() => null);
          deadline.check();
          if (desc && !desc.archivingAt && resolve(desc.workspaceDirectory) === directory) return cached;
          this.sharedWorkspaceCache.delete(directory);
        }
        const remembered = this.store.get().kv.sharedWorkspaces?.[directory];
        const { handle } = await ensureSharedWorkspace(this.requirePaseo(), remembered, directory, title, false, () => deadline.check());
        deadline.check();
        this.sharedWorkspaceCache.set(directory, handle);
        if (remembered !== handle.id) await this.store.update((next) => { next.kv.sharedWorkspaces = { ...next.kv.sharedWorkspaces, [directory]: handle.id }; });
        return handle;
      });
    });
    this.workspaceChain = ensure.catch((e) => console.error("[superagent] shared workspace ensure failed", e));
    return ensure;
  }

  private workingDirKey = () => `${this.settingsValues.workingDir}\u0000${this.settingsValues.workerIsolation}`;
  private cachedWorkingDirIssue(): string | null {
    const key = this.workingDirKey();
    if (!this.workingDirCheck || this.workingDirCheck.key !== key || Date.now() - this.workingDirCheck.at > 5_000) void this.refreshWorkingDirIssue();
    return this.workingDirCheck?.key === key ? this.workingDirIssue : null;
  }
  private requirePaseo(): PaseoApi { if (!this.paseo) throw new Error("engine not primed yet"); return this.paseo; }

  private async fetchProviderEntries(): Promise<readonly ProviderSnapshotEntryLike[] | null> {
    try {
      const paseo = this.requirePaseo();
      await paseo.providers.waitForReady({ timeoutMs: 20_000 }).catch(() => undefined);
      return (await paseo.providers.snapshot()).entries;
    } catch (e) { console.error("[superagent] provider snapshot unavailable", e); return null; }
  }

  private async resolveTicketWorker(ticket: Ticket, state: SuperagentState) {
    const profile = ticket.profile ? this.settingsValues.workerProfiles.find((p) => p.name === ticket.profile) : undefined;
    if (ticket.profile && !profile) console.warn(`[superagent] worker profile "${ticket.profile}" of ticket ${ticket.id} is no longer configured; using the default worker`);
    const label = profile ? `worker profile "${profile.name}"` : "worker";
    const entries = await this.fetchProviderEntries();
    const provider = profile ? this.validateConfiguredProvider(label, profile.provider, entries) : await this.resolveWorkerProvider(state.kv.workerProvider, entries);
    const rawMode = (profile ? profile.modeId : this.settingsValues.workerModeId)?.trim() ?? "";
    let modeId = rawMode;
    if (rawMode && isPiProviderSelection(provider)) {
      const pi = readPiPermissionModes();
      if (!pi.available) modeId = "";
      else if (!pi.modes.some((m) => m.id === rawMode)) { console.warn(`[superagent] ${label} mode "${rawMode}" is not defined by pi-permission-modes; using pi's default mode${pi.defaultModeId ? ` ("${pi.defaultModeId}")` : ""}`); modeId = ""; }
    } else if (rawMode && entries) {
      try { validateProviderMode(provider, rawMode, entries); } catch (e) { throw new Error(`${label} mode setting is invalid: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const thinkingOptionId = (profile ? profile.thinkingOptionId : this.settingsValues.workerThinkingOptionId)?.trim() ?? "";
    if (thinkingOptionId && entries) {
      try { validateProviderThinkingOption(provider, thinkingOptionId, entries); } catch (e) { throw new Error(`${label} thinking setting is invalid: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return { provider, profile: profile?.name ?? null, modeId, thinkingOptionId };
  }

  private async resolveWorkerProvider(remembered: string | null | undefined, entries?: readonly ProviderSnapshotEntryLike[] | null): Promise<string> {
    const configured = this.settingsValues.workerProvider.trim();
    const list = entries !== undefined ? entries : await this.fetchProviderEntries();
    if (configured) return this.validateConfiguredProvider("worker", configured, list);
    if (remembered) return remembered;
    const ready = (list ?? []).filter((e) => e.enabled !== false && e.status === "ready");
    const pick = ready.find((e) => PREFERRED_PROVIDERS.includes(e.provider)) ?? ready[0];
    if (!pick) return "";
    const model = pick.models?.find((m) => m.isDefault) ?? pick.models?.[0];
    return model ? `${pick.provider}/${model.id}` : pick.provider;
  }

  private validateConfiguredProvider(label: string, configured: string, entries: readonly ProviderSnapshotEntryLike[] | null): string {
    if (!entries) return configured;
    const res = resolveProviderSelection(configured, entries);
    if ("error" in res) throw new Error(`${label} provider setting "${configured}" is invalid: ${res.error}`);
    if (res.note && !this.providerNotes.has(`${label}:${configured}`)) { this.providerNotes.add(`${label}:${configured}`); console.warn(`[superagent] ${label} provider: ${res.note}`); }
    return res.selection;
  }
}

import { TERMINAL_TICKET_STATUSES, type Decision, type Ticket, type Trigger, type WorkerRequest } from "./model";
import type { MessageKey, Translate } from "./i18n";
import { outcomeLabel, triggerKindLabel, triggerSenderLabel, type Tone } from "./labels";

export type ChatEntry =
  | { kind: "user"; id: string; at: string; text: string; source: string | null; status: Trigger["status"]; note: string | null; resendable: boolean; resendOf?: string }
  | { kind: "reply"; id: string; at: string; text: string }
  | { kind: "event"; id: string; at: string; icon: string; tone: Tone; label: string; detail: string | null; text: string | null; markdown: boolean; ticketId: string | null; live: boolean };

export const pendingWorkerRequests = (tickets: readonly Ticket[]): { ticket: Ticket; agentId: string; request: WorkerRequest }[] =>
  tickets.flatMap((ticket) =>
    !ticket.workerAgentId || TERMINAL_TICKET_STATUSES.includes(ticket.status) ? []
      : (ticket.pendingRequests ?? []).map((request) => ({ ticket, agentId: ticket.workerAgentId!, request })));

const USER_KINDS: readonly Trigger["kind"][] = ["manual", "agent", "feishu", "qq", "dingtalk", "wecom", "weixin"];
export const canResendTrigger = (trigger: Trigger): boolean =>
  trigger.kind === "manual" && trigger.sender === "user" && !trigger.origin && !trigger.context && !trigger.workerRequest && !trigger.imCardSubmission
  && !/^(?:@\S+\s+)*[/／](?:approve|deny|answer)(?=\s|$)/i.test(trigger.text.trim());
const DECISION_ICONS: Record<Decision["outcome"], string> = {
  dispatch: "Bot", steer: "CornerDownRight", respond: "ShieldCheck", cancel: "CircleSlash", retry: "RotateCcw",
  reply: "MessageSquare", ignore: "EyeOff", stop: "OctagonX", subscribe: "Link", watchdog: "ShieldCheck", unparsed: "CircleAlert", error: "CircleAlert",
};
const DECISION_LABELS: Partial<Record<Decision["outcome"], MessageKey>> = {
  dispatch: "labels.chatEvent.dispatch", steer: "labels.chatEvent.steer", respond: "labels.chatEvent.respond",
  cancel: "labels.chatEvent.cancel", retry: "labels.chatEvent.retry", ignore: "labels.chatEvent.ignore",
  stop: "labels.chatEvent.stop", subscribe: "labels.chatEvent.subscribe", watchdog: "labels.chatEvent.watchdog",
  unparsed: "labels.chatEvent.unparsed", error: "labels.chatEvent.error",
};
const DECISION_TONES: Partial<Record<Decision["outcome"], Tone>> = {
  cancel: "warning", watchdog: "warning", stop: "warning", unparsed: "danger", error: "danger",
};

function userSource(trigger: Trigger, t: Translate): string | null {
  if (trigger.kind === "manual") return null;
  const sender = triggerSenderLabel(trigger);
  if (trigger.kind === "agent") return sender ? t("labels.chatEvent.delegatedBy", { sender }) : triggerKindLabel("agent", t);
  return [triggerKindLabel(trigger.kind, t), sender].filter(Boolean).join(" · ");
}

export function buildChatEntries(
  triggers: readonly Trigger[],
  decisions: readonly Decision[],
  tickets: readonly Ticket[],
  t: Translate,
): ChatEntry[] {
  const byId = new Map(tickets.map((k) => [k.id, k]));
  const entries: ChatEntry[] = [];
  for (const tr of triggers) {
    if (USER_KINDS.includes(tr.kind)) {
      entries.push({ kind: "user", id: tr.id, at: tr.receivedAt, text: tr.text, source: userSource(tr, t), status: tr.status, note: tr.note ?? null,
        resendable: canResendTrigger(tr), ...(tr.resendOf ? { resendOf: tr.resendOf } : {}) });
    } else if (tr.kind === "report") {
      const ticket = tr.sender.startsWith("worker:") ? byId.get(tr.sender.slice(7)) : undefined;
      const text = ticket?.report?.trim() || tr.text.replace(/^Worker report for "[^\n]*":\n/, "");
      entries.push({ kind: "event", id: tr.id, at: tr.receivedAt, icon: "FileCheck", tone: "default", label: triggerKindLabel("report", t), detail: ticket?.title ?? null, text, markdown: true, ticketId: ticket?.id ?? null, live: false });
    } else {
      entries.push({ kind: "event", id: tr.id, at: tr.receivedAt, icon: "Cog", tone: tr.status === "failed" ? "danger" : "warning", label: triggerKindLabel(tr.kind, t), detail: tr.note ?? null, text: tr.text, markdown: false, ticketId: null, live: false });
    }
  }
  for (const d of decisions) {
    if (d.outcome === "reply") {
      if (!d.workerApprovalNotice && d.reply?.trim()) entries.push({ kind: "reply", id: d.id, at: d.createdAt, text: d.reply });
      continue;
    }
    const ticket = d.ticketId ? byId.get(d.ticketId) : undefined;
    const profile = d.outcome === "dispatch" && ticket?.profile ? ` · ${ticket.profile}` : "";
    const text = (d.outcome === "unparsed" ? d.raw ?? d.rationale : d.rationale)?.trim() || null;
    const key = DECISION_LABELS[d.outcome];
    entries.push({
      kind: "event", id: d.id, at: d.createdAt, icon: DECISION_ICONS[d.outcome], tone: DECISION_TONES[d.outcome] ?? "default",
      label: key ? t(key as "labels.chatEvent.dispatch") : t("labels.chatEvent.routerOutcome", { outcome: outcomeLabel(d.outcome, t) }),
      detail: ticket ? `${ticket.title}${profile}` : null, text, markdown: false, ticketId: d.ticketId ?? null,
      live: d.outcome === "dispatch" && Boolean(ticket),
    });
  }
  return entries.map((e, i) => ({ e, i })).sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i).map(({ e }) => e);
}

export function userStatusLabel(entry: Extract<ChatEntry, { kind: "user" }>, t: Translate): { label: string; tone: Tone } | null {
  if (entry.status === "pending") return { label: t("labels.userStatus.pending"), tone: "warning" };
  if (entry.status === "delivered") return { label: t("labels.userStatus.delivered"), tone: "muted" };
  if (entry.status === "filtered") return { label: entry.note ? t("labels.userStatus.filteredWithNote", { note: entry.note }) : t("labels.userStatus.filtered"), tone: "muted" };
  if (entry.status === "failed") return { label: entry.note ? t("labels.userStatus.failedWithNote", { note: entry.note }) : t("labels.userStatus.failed"), tone: "danger" };
  return null;
}

import { useCallback, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { SUBSCRIBED_STATUSES, TERMINAL_TICKET_STATUSES, type InferenceTrace, type SuperagentSnapshot, type Ticket } from "../shared/model";
import { agentStatus, currentTickets, directTickets, elapsedTime, followsOf, subscribesTo, ticketPriority } from "../shared/execution";
import {
  ACTIVE_TICKET_STATUSES, clockTime, markdownPreview, outcomeLabel, patrolSummaryLabel, relativeTime,
  threadStatus, ticketStatusLabel, ticketStatusTone, watchdogNoteLabel, type StatusLabel,
} from "../shared/labels";
import {
  superagentCancelTicketRpc, superagentCloseThreadRpc, superagentForceEvalRpc,
  superagentRetryImDeliveryRpc, superagentRetryTicketRpc, superagentUnsubscribeRpc,
} from "../shared/rpc";
import { superagentSettings, type SuperagentSettingsValues } from "../shared/settings";
import { TYPE } from "../shared/design";
import { STATE_QUERY_KEY, useExecutionAgents, type AgentObservation } from "./query";
import {
  Button, Card, cardSurface, chatTokens, ConfirmButton, ExpandableText, GroupLabel, HAIRLINE,
  radius, RunningDot, space, StatTile, StatusBadge, TextButton, toneColor, toneDotColor, WEB_TRANSITION, type CardState, type Theme,
} from "./ui";
import { useT } from "./i18n";
import type { Translate } from "../shared/i18n";

export type SidebarTab = "tasks" | "threads" | "status";
export const SIDEBAR_WIDTH = 320;

const TABS: { id: SidebarTab; label: "sidebar.tabs.tasks" | "sidebar.tabs.threads" | "sidebar.tabs.status"; icon: string }[] = [
  { id: "tasks", label: "sidebar.tabs.tasks", icon: "Workflow" },
  { id: "threads", label: "sidebar.tabs.threads", icon: "MessagesSquare" },
  { id: "status", label: "sidebar.tabs.status", icon: "Activity" },
];

type Thread = SuperagentSnapshot["threads"][number];
type Delivery = SuperagentSnapshot["imDeliveries"][number];

export interface ChatSidebarProps {
  tab: SidebarTab;
  onTab(tab: SidebarTab): void;
  snapshot: SuperagentSnapshot | undefined;
  routerDecisions?: SuperagentSnapshot["decisions"];
  threadId: string | null;
  onSelectThread(threadId: string | null): void;
  onThreadClosed(threadId: string): void;
  theme: Theme;
  hostId: string;
  navigation: PluginScreenProps["navigation"];
  openSettings(): void;
  onInspectWorker?(agentId: string, title: string): void;
  trailing?: ReactNode;
}

export function SidebarTabs({ tab, onTab, theme, trailing }: Pick<ChatSidebarProps, "tab" | "onTab" | "theme" | "trailing">) {
  const t = useT();
  const tokens = chatTokens(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, height: 44, paddingHorizontal: space.sm, borderBottomWidth: HAIRLINE, borderBottomColor: theme.colors.border }}>
      {TABS.map((item) => {
        const active = item.id === tab;
        const color = active ? theme.colors.foreground : theme.colors.foregroundMuted;
        return (
          <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => onTab(item.id)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 10, borderRadius: radius.block, backgroundColor: active || pressed ? tokens.pressed : "transparent", ...WEB_TRANSITION })}>
            <Icon name={item.icon} size={14} color={color} />
            <Text style={{ color, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight, fontWeight: active ? "500" : "400" }}>{t(item.label)}</Text>
          </Pressable>
        );
      })}
      <View style={{ flex: 1 }} />
      {trailing}
    </View>
  );
}

export function SidebarContent(props: ChatSidebarProps) {
  const t = useT();
  if (!props.snapshot) {
    return <Text style={{ padding: space.lg, color: props.theme.colors.foregroundMuted, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight }}>{t("sidebar.loading")}</Text>;
  }
  return (
    <View style={{ padding: space.md, gap: space.lg }}>
      {props.tab === "tasks" ? <TasksTab {...props} snapshot={props.snapshot} /> : null}
      {props.tab === "threads" ? <ThreadsTab {...props} snapshot={props.snapshot} /> : null}
      {props.tab === "status" ? <StatusTab {...props} snapshot={props.snapshot} /> : null}
    </View>
  );
}

function useAction() {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  return useCallback(async (successLabel: string, fn: () => Promise<{ ok: boolean; error?: string | null }>): Promise<boolean> => {
    try {
      const res = await fn();
      void qc.invalidateQueries({ queryKey: STATE_QUERY_KEY });
      if (res.ok) toast.show(successLabel, { variant: "success" }); else toast.error(res.error ?? t("sidebar.actionFailed"));
      return res.ok;
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); return false; }
  }, [qc, toast, t]);
}

function useCloseThread(onThreadClosed: (id: string) => void) {
  const t = useT(), run = useAction(), closeThread = useRpc(superagentCloseThreadRpc);
  return (threadId: string) => { void run(t("sidebar.threadClosed"), () => closeThread({ threadId })).then((ok) => { if (ok) onThreadClosed(threadId); }); };
}

const traceText = (trace: InferenceTrace, t: Translate) => {
  const extra = trace.cachedInputTokens !== undefined && trace.inputTokens
    ? ` · ${t("sidebar.status.inferenceCache", { percent: Math.round((trace.cachedInputTokens / trace.inputTokens) * 100) })}` : "";
  return t("sidebar.status.inferenceTrace", { model: trace.model, ms: trace.durationMs, calls: trace.recallCalls, extra });
};

const SidebarCard = ({ theme, state = "rest", children }: { theme: Theme; state?: CardState; children: ReactNode }) =>
  <View style={{ gap: space.sm, paddingTop: 10, paddingBottom: space.md, paddingHorizontal: space.md, ...cardSurface(theme, state) }}>{children}</View>;
const CardMeta = ({ theme, lines, children }: { theme: Theme; lines: number; children: string }) =>
  <Text numberOfLines={lines} style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.captionRead.size, lineHeight: TYPE.captionRead.lineHeight }}>{children}</Text>;

function TasksTab({ snapshot, routerDecisions = snapshot.decisions, threadId, onSelectThread, onThreadClosed, theme, hostId, navigation, onInspectWorker }: ChatSidebarProps & { snapshot: SuperagentSnapshot }) {
  const t = useT();
  const run = useAction();
  const forceEval = useRpc(superagentForceEvalRpc);
  const closeThread = useCloseThread(onThreadClosed);
  const thread = threadId ? snapshot.threads.find((th) => th.id === threadId) : undefined;
  const tickets = thread ? snapshot.tickets.filter((k) => k.threadId === thread.id || followsOf(k).includes(thread.id)) : currentTickets(snapshot.tickets);
  const agents = useExecutionAgents(hostId, currentTickets(tickets).flatMap((k) => (k.workerAgentId ? [k.workerAgentId] : [])));
  const observe = (k: Ticket) => (k.workerAgentId ? agents[k.workerAgentId] : undefined);
  const ordered = [...tickets].sort((a, b) => ticketPriority(a, observe(a)?.agent) - ticketPriority(b, observe(b)?.agent) || b.createdAt.localeCompare(a.createdAt));
  const directs = thread ? directTickets(tickets, thread.id) : [];

  const evalActive = snapshot.engine.evalInFlight && (!thread || snapshot.engine.currentEvalThreadId === thread.id);
  const evaluating = evalActive ? snapshot.threads.find((th) => th.id === snapshot.engine.currentEvalThreadId) : undefined;
  const latest = routerDecisions.find((d) => d.inference && (!thread || d.threadId === thread.id));
  const actions = latest ? routerDecisions.filter((d) => d.id === latest.id || (d.threadId === latest.threadId && latest.triggerIds.length > 0 && latest.triggerIds.length === d.triggerIds.length && latest.triggerIds.every((id, i) => id === d.triggerIds[i]) && d.createdAt >= latest.createdAt && d.outcome !== "unparsed" && d.outcome !== "error")) : [];
  const routerState: StatusLabel = evalActive ? { label: t("sidebar.router.evaluating"), tone: "warning" }
    : { label: t(snapshot.inferenceConfigured ? "sidebar.router.standby" : "sidebar.status.notConfigured"), tone: "muted" };

  const meta = [
    snapshot.routerProvider, evaluating ? t("sidebar.router.evaluatingThread", { title: evaluating.title }) : null,
    latest?.inference ? `${latest.id} · ${traceText(latest.inference, t)}` : null,
    latest?.inference ? actions.slice().reverse().map((d) => outcomeLabel(d.outcome, t)).join(" · ") : null,
    latest?.inference ? latest.rationale : null,
  ].filter((x): x is string => Boolean(x));

  return (
    <>
      <SidebarCard theme={theme}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 16, alignItems: "center" }}>
            {evalActive ? <RunningDot color={chatTokens(theme).status.running} accessibilityLabel={t("sidebar.router.evaluatingA11y")} /> : <Icon name="Route" size={15} color={theme.colors.foregroundMuted} />}
          </View>
          <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: TYPE.body.size, lineHeight: TYPE.body.lineHeight, fontWeight: "600" }}>Router</Text>
          <StatusBadge theme={theme} {...routerState} />
        </View>
        {meta.map((line, i) => <CardMeta key={i} theme={theme} lines={2}>{line}</CardMeta>)}
      </SidebarCard>
      <View style={{ gap: space.sm }}>
        <GroupLabel theme={theme}>{t(thread ? "sidebar.tasks.workersInThread" : "sidebar.tasks.workersActive", { count: tickets.length })}</GroupLabel>
        {!ordered.length ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.labelRead.size, lineHeight: TYPE.labelRead.lineHeight }}>{t(thread ? "sidebar.tasks.emptyThread" : "sidebar.tasks.emptyAll")}</Text>
          : ordered.map((k) => (
            <TicketItem key={k.id} ticket={k} observation={observe(k)} direct={directs.some((d) => d.id === k.id)} viewThreadId={thread?.id ?? null}
              threadTitle={thread && k.threadId === thread.id ? null : snapshot.threads.find((th) => th.id === k.threadId)?.title ?? (thread ? t("sidebar.tasks.otherConversation") : null)}
              readOnly={thread?.state === "closed"} theme={theme} navigation={navigation} onInspectWorker={onInspectWorker}
              onOpenThread={thread ? undefined : () => onSelectThread(k.threadId)} />
          ))}
      </View>
      {thread && thread.state !== "closed" ? (
        <View style={{ gap: space.sm }}>
          <GroupLabel theme={theme}>{t("sidebar.threadActions.title")}</GroupLabel>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Button theme={theme} size="xs" variant="outline" icon="RotateCcw" label={t("sidebar.threadActions.reevaluate")}
              onPress={() => void run(t("sidebar.threadActions.reevaluateRequested"), () => forceEval({ threadId: thread.id }))} />
            <ConfirmButton theme={theme} size="xs" icon="X" label={t("sidebar.threadActions.close")} confirmLabel={t("sidebar.threadActions.closeConfirm")}
              onConfirm={() => closeThread(thread.id)} />
          </View>
        </View>
      ) : null}
    </>
  );
}

function TicketItem({ ticket, observation, direct, viewThreadId = null, threadTitle, readOnly, theme, navigation, onOpenThread, onInspectWorker }: {
  ticket: Ticket; observation?: AgentObservation; direct: boolean; viewThreadId?: string | null; threadTitle: string | null;
  readOnly: boolean; theme: Theme; navigation: PluginScreenProps["navigation"]; onOpenThread?(): void; onInspectWorker?(id: string, title: string): void;
}) {
  const t = useT(), run = useAction();
  const cancelTicket = useRpc(superagentCancelTicketRpc), retryTicket = useRpc(superagentRetryTicketRpc), unsubscribe = useRpc(superagentUnsubscribeRpc);
  const terminal = TERMINAL_TICKET_STATUSES.includes(ticket.status);
  const [retryBusy, setRetryBusy] = useState(false);
  const scopeThreadId = viewThreadId ?? ticket.threadId, following = scopeThreadId !== ticket.threadId;
  const subscribed = subscribesTo(ticket, scopeThreadId) && SUBSCRIBED_STATUSES.includes(ticket.status);
  const active = ACTIVE_TICKET_STATUSES.includes(ticket.status);
  const session = ticket.workerAgentId && observation && !observation.loading
    ? (observation.error ? { label: t("sidebar.sessionUnavailable"), tone: "warning" as const } : agentStatus(observation.agent, t)) : null;
  const sessionNotice = session && ![t("labels.agentStatus.running"), t("labels.agentStatus.idle"), t("labels.agentStatus.initializing")].includes(session.label) ? session : null;
  const attention = ticketPriority(ticket, observation?.error ? null : observation?.agent) === 0;
  const meta = [
    ticket.profile || t("sidebar.ticket.defaultWorker"), ticket.provider,
    ticket.branchName ? t("sidebar.ticket.branch", { name: ticket.branchName }) : null,
    active && ticket.startedAt ? t("sidebar.ticket.runningFor", { elapsed: elapsedTime(ticket.startedAt, t) }) : relativeTime(ticket.updatedAt, t),
    ticket.attemptHistory.length + 1 > 1 ? t("sidebar.ticket.attempt", { count: ticket.attemptHistory.length + 1 }) : null,
  ].filter(Boolean).join(" · ");
  const workerId = ticket.workerAgentId;
  return (
    <SidebarCard theme={theme} state={ticket.status === "failed" || (attention && (session?.tone ?? "danger") === "danger") ? "failed" : attention ? "attention" : "rest"}>
      {threadTitle ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("sidebar.ticket.openConversationA11y", { title: threadTitle })} disabled={!onOpenThread} onPress={onOpenThread}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="MessagesSquare" size={12} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{threadTitle}</Text>
        </Pressable>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <View style={{ width: 16, height: TYPE.body.lineHeight, alignItems: "center", justifyContent: "center" }}>
          {active ? <RunningDot color={chatTokens(theme).status.running} accessibilityLabel={ticketStatusLabel(ticket.status, t)} /> : <Icon name="Bot" size={15} color={theme.colors.foregroundMuted} />}
        </View>
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: TYPE.body.size, lineHeight: TYPE.body.lineHeight, fontWeight: "500" }}>{ticket.title}</Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        <StatusBadge theme={theme} label={ticketStatusLabel(ticket.status, t)} tone={ticketStatusTone(ticket.status)} />
        {sessionNotice ? <StatusBadge theme={theme} {...sessionNotice} /> : null}
        {direct ? <StatusBadge theme={theme} label={t("sidebar.ticket.badgeDirect")} tone="default" /> : null}
        {following ? <StatusBadge theme={theme} label={t("sidebar.ticket.badgeFollowing")} tone="default" /> : null}
        {!following && followsOf(ticket).length ? <StatusBadge theme={theme} label={t("sidebar.ticket.badgeFollowsOther", { count: followsOf(ticket).length })} tone="muted" /> : null}
        {ticket.speculative ? <StatusBadge theme={theme} label={t("sidebar.ticket.badgeSpeculative")} tone="warning" /> : null}
      </View>
      <CardMeta theme={theme} lines={3}>{meta}</CardMeta>
      {ticket.lastError ? <ExpandableText theme={theme} text={ticket.lastError} lines={2} color={theme.colors.statusDanger} /> : null}
      {ticket.attemptHistory.length ? <View style={{ gap: space.xs }}>
        <GroupLabel theme={theme}>{t("sidebar.ticket.history", { count: ticket.attemptHistory.length })}</GroupLabel>
        {ticket.attemptHistory.map((attempt) => <View key={attempt.attempt} style={{ gap: 2, paddingLeft: space.sm }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size }}>{t("sidebar.ticket.attempt", { count: attempt.attempt })} · {attempt.status}</Text>
          {attempt.lastError ? <ExpandableText theme={theme} text={attempt.lastError} lines={2} color={theme.colors.statusDanger} /> : null}
          {attempt.report ? <ExpandableText theme={theme} text={attempt.report} lines={2} /> : null}
          {attempt.workerAgentId && navigation ? <Button theme={theme} size="xs" variant="ghost" icon="ArrowUpRight" label={t("sidebar.ticket.openSession")} onPress={() => navigation.openAgent({ agentId: attempt.workerAgentId! })} /> : null}
        </View>)}
      </View> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {workerId && onInspectWorker ? <Button theme={theme} size="xs" variant="outline" icon="MessageSquare" label={t("sidebar.ticket.inspectSession")} onPress={() => onInspectWorker(workerId, ticket.title)} /> : null}
        {workerId && navigation ? <Button theme={theme} size="xs" variant={onInspectWorker ? "ghost" : "outline"} icon="ArrowUpRight" label={t("sidebar.ticket.openSession")} onPress={() => navigation.openAgent({ agentId: workerId })} /> : null}
        {onOpenThread ? <Button theme={theme} size="xs" variant="ghost" icon="MessagesSquare" label={t("sidebar.ticket.conversation")} onPress={onOpenThread} /> : null}
        {subscribed && !readOnly ? (
          <Button theme={theme} size="xs" variant="ghost"
            label={following ? t("sidebar.ticket.unfollow") : ticket.status === "waiting" && !followsOf(ticket).length ? t("sidebar.ticket.markComplete") : t("sidebar.ticket.stopDirect")}
            onPress={() => void run(following ? t("sidebar.ticket.unfollowed") : ticket.status === "waiting" && !followsOf(ticket).length ? t("sidebar.ticket.completed") : t("sidebar.ticket.directStopped"),
              () => unsubscribe({ threadId: scopeThreadId, ticketId: ticket.id }))} />
        ) : null}
         {terminal && !readOnly ? <Button theme={theme} size="xs" variant="ghost" icon="RotateCcw" disabled={retryBusy} label={retryBusy ? t("sidebar.ticket.retrying") : t("sidebar.ticket.retry")} onPress={() => { if (retryBusy) return; setRetryBusy(true); void run(t("sidebar.ticket.redispatched"), () => retryTicket({ ticketId: ticket.id })).finally(() => setRetryBusy(false)); }} /> : null}
        {terminal && !readOnly && workerId ? <ConfirmButton theme={theme} size="xs" icon="Trash2" label={t("sidebar.ticket.cleanup")} confirmLabel={t("sidebar.ticket.cleanupConfirm")} onConfirm={() => void run(t("sidebar.ticket.cleanedUp"), () => cancelTicket({ ticketId: ticket.id }))} /> : null}
        {!terminal && !readOnly ? <ConfirmButton theme={theme} size="xs" label={t("sidebar.ticket.cancel")} confirmLabel={t("sidebar.ticket.cancelConfirm")} onConfirm={() => void run(t("sidebar.ticket.canceled"), () => cancelTicket({ ticketId: ticket.id }))} /> : null}
      </View>
    </SidebarCard>
  );
}

function ThreadsTab({ snapshot, threadId, onSelectThread, onThreadClosed, theme }: ChatSidebarProps & { snapshot: SuperagentSnapshot }) {
  const t = useT();
  const open = snapshot.threads.filter((th) => th.state !== "closed");
  const closed = snapshot.threads.filter((th) => th.state === "closed");
  const [showClosed, setShowClosed] = useState(() => closed.some((th) => th.id === threadId));
  const closeThread = useCloseThread(onThreadClosed);
  const row = (th: Thread) => <ThreadRow key={th.id} thread={th} tickets={snapshot.tickets} selected={th.id === threadId} theme={theme}
    onPress={() => onSelectThread(th.id)} onClose={th.state === "closed" ? undefined : () => closeThread(th.id)} />;
  return (
    <>
      <Button theme={theme} variant="secondary" icon="SquarePen" label={t("sidebar.threads.new")} onPress={() => onSelectThread(null)} />
      <View style={{ gap: space.xs }}>
        <GroupLabel theme={theme}>{t("sidebar.threads.open", { count: open.length })}</GroupLabel>
        {open.length ? open.map(row) : <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight }}>{t("sidebar.threads.none")}</Text>}
      </View>
      {closed.length ? (
        <View style={{ gap: space.xs }}>
          <GroupLabel theme={theme} trailing={<TextButton theme={theme} label={showClosed ? t("sidebar.threads.collapse") : t("sidebar.threads.expand")} onPress={() => setShowClosed((v) => !v)} />}>
            {t("sidebar.threads.closed", { count: closed.length })}
          </GroupLabel>
          {showClosed ? closed.map(row) : null}
        </View>
      ) : null}
    </>
  );
}

function ThreadRow({ thread, tickets, selected, theme, onPress, onClose }: { thread: Thread; tickets: Ticket[]; selected: boolean; theme: Theme; onPress(): void; onClose?(): void }) {
  const t = useT();
  const [hovered, setHovered] = useState(false), [armed, setArmed] = useState(false), [armedWidth, setArmedWidth] = useState(0);
  const own = tickets.filter((k) => k.threadId === thread.id);
  const status = threadStatus(thread, own, thread.lastDecision ? [thread.lastDecision] : [], t);
  const preview = thread.latestResult ? markdownPreview(thread.latestResult.text).replace(/\s+/g, " ").trim() : thread.summary ?? "";
  const workers = own.filter((k) => !TERMINAL_TICKET_STATUSES.includes(k.status)).length;
  const showAction = Boolean(onClose) && (armed || (Platform.OS === "web" ? hovered : selected));
  const tokens = chatTokens(theme);
  const busy = thread.state !== "closed" && (thread.pendingTriggers > 0 || own.some((k) => ACTIVE_TICKET_STATUSES.includes(k.status)));
  return (
    <View onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      style={{ borderRadius: radius.block, ...WEB_TRANSITION, backgroundColor: selected ? tokens.pressed : hovered ? tokens.hover : "transparent" }}>
      <Pressable accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={t("sidebar.threads.rowA11y", { title: thread.title, status: status.label })}
        onPress={onPress} style={{ gap: 2, padding: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 8, alignItems: "center" }}>
            {busy ? <RunningDot color={tokens.status.running} accessibilityLabel={status.label} />
              : <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneDotColor(status.tone, theme) }} />}
          </View>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: thread.state === "closed" ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: TYPE.body.size, lineHeight: 20, fontWeight: selected ? "500" : "400" }}>{thread.title}</Text>
          <View style={{ minWidth: showAction ? (armed ? armedWidth : 28) : 0, alignItems: "flex-end" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight, fontVariant: ["tabular-nums"], opacity: showAction ? 0 : 1 }}>{relativeTime(thread.updatedAt, t)}</Text>
          </View>
        </View>
        <Text numberOfLines={1} style={{ marginLeft: 16, color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>
          <Text style={{ color: status.tone === "danger" || status.tone === "warning" ? toneColor(status.tone, theme) : theme.colors.foregroundMuted }}>{status.label}</Text>
          {preview ? ` · ${preview}` : ""}
        </Text>
      </Pressable>
      {onClose && showAction ? (
        <View onLayout={armed ? (e) => setArmedWidth(e.nativeEvent.layout.width) : undefined} style={{ position: "absolute", right: space.sm, top: 4 }}>
          <ConfirmButton theme={theme} size="xs" variant="ghost" icon="Archive" accessibilityLabel={t("sidebar.threads.closeA11y", { title: thread.title })}
            confirmLabel={workers ? t("sidebar.threads.closeAndCancel", { count: workers }) : t("sidebar.threads.confirmClose")} onArmedChange={setArmed} onConfirm={onClose} />
        </View>
      ) : null}
    </View>
  );
}

const CHANNELS: [keyof SuperagentSettingsValues, "feishu" | "qq" | "dingtalk" | "wecom" | "weixin"][] = [
  ["feishuEnabled", "feishu"], ["qqEnabled", "qq"], ["dingtalkEnabled", "dingtalk"], ["wecomEnabled", "wecom"], ["weixinEnabled", "weixin"],
];

function StatusTab({ snapshot, theme, hostId, openSettings }: ChatSidebarProps & { snapshot: SuperagentSnapshot }) {
  const t = useT();
  const sState = useSettings(superagentSettings);
  const settings = sState.status === "ready" ? sState.values : null;
  const { engine } = snapshot;
  const running = snapshot.tickets.filter((k) => ACTIVE_TICKET_STATUSES.includes(k.status)).length;
  const failed = snapshot.tickets.filter((k) => k.status === "failed").length;
  const pending = snapshot.threads.reduce((sum, th) => sum + th.pendingTriggers, 0);
  const undelivered = snapshot.imDeliveries.filter((d) => d.status !== "sent");
  const sources = ["App", settings?.agentToolEnabled ? t("sidebar.status.sourceAgent") : null,
    ...CHANNELS.map(([k, ch]) => (settings?.[k] ? t(`sidebar.channel.${ch}`) : null))].filter(Boolean).join(" · ");
  const watchdog = !engine.primed ? t("sidebar.status.watchdogIdle")
    : engine.lastWatchdogAt ? t("sidebar.status.watchdogLast", { time: clockTime(engine.lastWatchdogAt), note: watchdogNoteLabel(engine.lastWatchdogNote, t) }) : t("sidebar.status.watchdogWaiting");
  const patrol = engine.patrol;
  const patrolText = !patrol?.enabled ? null : patrol.running ? t("sidebar.status.patrolRunning")
    : patrol.lastRunAt ? t("sidebar.status.patrolResult", { time: clockTime(patrol.lastRunAt), result: patrol.lastError ? t("sidebar.status.patrolError", { error: patrol.lastError }) : patrolSummaryLabel(patrol.lastSummary, t) })
    : t("sidebar.status.patrolWaiting", { minutes: settings?.watchdogIntervalMin ?? 30 });

  const info = (label: string, value: string, tone?: "warning" | "danger") => (
    <View key={label} style={{ gap: 2 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{label}</Text>
      <Text selectable style={{ color: tone ? toneColor(tone, theme) : theme.colors.foreground, fontSize: TYPE.labelRead.size, lineHeight: TYPE.labelRead.lineHeight }}>{value}</Text>
    </View>
  );
  const rows: [string, string, ("warning" | "danger")?][] = [
    ["Router", snapshot.routerProvider || t("sidebar.status.notConfigured")],
    [snapshot.workerProfiles.length ? t("sidebar.ticket.defaultWorker") : "Worker", `${snapshot.workerProvider || t("sidebar.status.auto")} · ${t(settings?.workerIsolation === "shared" ? "sidebar.status.sharedDir" : "sidebar.status.isolatedWorktree")}`],
    ...(snapshot.workerProfiles.length ? [[t("sidebar.status.workerProfiles"), snapshot.workerProfiles.map((p) => `${p.name} → ${p.provider}`).join("\n")] as [string, string]] : []),
    [t("sidebar.status.workingDir"), snapshot.workingDir || t("sidebar.status.notConfigured"), snapshot.workingDirIssue || !snapshot.workingDir ? "warning" : undefined],
    ...(snapshot.workingDirIssue ? [[t("sidebar.status.dirIssue"), snapshot.workingDirIssue, "danger"] as [string, string, "danger"]] : []),
    [t("sidebar.status.triggerSources"), sources], [t("sidebar.status.watchdog"), watchdog],
    ...(patrolText ? [[t("sidebar.status.llmPatrol"), patrolText, patrol?.lastError ? "warning" : undefined] as [string, string, "warning" | undefined]] : []),
    ...(patrol?.enabled && patrol.inference ? [[t("sidebar.status.inferenceTraceLabel"), traceText(patrol.inference, t)] as [string, string]] : []),
  ];
  return (
    <>
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <StatTile theme={theme} label={t("sidebar.status.conversations")} value={snapshot.threads.filter((th) => th.state !== "closed").length} />
          <StatTile theme={theme} label={t("sidebar.status.running")} value={running} tone={running > 0 ? "warning" : "default"} />
        </View>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <StatTile theme={theme} label={t("sidebar.status.pendingEval")} value={pending} tone={engine.evalInFlight ? "warning" : "default"} caption={engine.evalInFlight ? t("sidebar.status.evaluating") : null} />
          <StatTile theme={theme} label={t("sidebar.status.failed")} value={failed} tone={failed > 0 ? "danger" : "default"} />
        </View>
      </View>
      <View style={{ gap: space.md }}><GroupLabel theme={theme}>{t("sidebar.status.components")}</GroupLabel>{rows.map(([l, v, tn]) => info(l, v, tn))}</View>
      {undelivered.length ? (
        <View style={{ gap: space.sm }}>
          <GroupLabel theme={theme}>{t("sidebar.status.undelivered", { count: undelivered.length })}</GroupLabel>
          {undelivered.map((d) => <ImDeliveryCard key={d.id} item={d} theme={theme} hostId={hostId} />)}
        </View>
      ) : null}
      <View style={{ flexDirection: "row" }}><Button theme={theme} variant="outline" size="xs" icon="Settings" label={t("sidebar.status.openSettings")} onPress={openSettings} /></View>
    </>
  );
}

function ImDeliveryCard({ item, theme, hostId }: { item: Delivery; theme: Theme; hostId: string }) {
  const t = useT(), toast = useToast(), retry = useRpc(superagentRetryImDeliveryRpc), qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const failed = item.status === "failed";
  const caption = { fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight };
  return (
    <Card theme={theme} state={failed ? "failed" : "rest"} style={{ paddingTop: 10, paddingBottom: space.md, paddingHorizontal: space.md, gap: 6 }}>
      <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: TYPE.body.size, lineHeight: TYPE.body.lineHeight, fontWeight: "500" }}>{item.preview || item.title}</Text>
      <Text style={{ ...caption, color: failed ? theme.colors.statusDanger : theme.colors.foregroundMuted }}>
        {t(`sidebar.channel.${item.channel}`)} · {relativeTime(item.updatedAt, t)} · {t(failed ? "sidebar.im.partFailed" : "sidebar.im.sending", { current: failed ? item.nextPart + 1 : item.nextPart, total: item.totalParts })}
      </Text>
      {item.preview ? <Text numberOfLines={1} style={{ ...caption, color: theme.colors.foregroundMuted }}>{t("sidebar.im.conversation", { title: item.title })}</Text> : null}
      {failed ? (
        <View style={{ alignItems: "flex-start", gap: space.sm, marginTop: space.xs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.captionRead.size, lineHeight: TYPE.captionRead.lineHeight }}>{t("sidebar.im.note")}</Text>
          <Button theme={theme} variant="outline" size="xs" icon="RefreshCw" disabled={busy}
            label={busy ? t("sidebar.im.resending") : t("sidebar.im.resendFrom", { part: item.nextPart + 1 })}
            onPress={() => {
              if (busy) return;
              setBusy(true);
              void retry({ deliveryId: item.id }).then((res) => {
                if (!res.ok) throw new Error(res.error || t("sidebar.im.resendFailed"));
                toast.show(t("sidebar.im.resent"), { variant: "success" });
              }).catch((e) => toast.error(e instanceof Error ? e.message : t("sidebar.im.resendFailed")))
                .finally(() => { setBusy(false); void qc.invalidateQueries({ queryKey: [...STATE_QUERY_KEY, hostId] }); });
            }} />
        </View>
      ) : null}
    </Card>
  );
}

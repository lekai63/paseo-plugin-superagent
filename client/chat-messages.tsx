import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView as NativeScrollView } from "react-native";
import type { PluginHostProps, PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import type { Ticket } from "../shared/model";
import { pendingWorkerRequests, userStatusLabel, type ChatEntry } from "../shared/chat";
import { TYPE, bubbleStep, proseScale, type ProseScale, type TypeStep } from "../shared/design";
import { elapsedTime } from "../shared/execution";
import { fullStamp, markdownPreview, stampTime, ticketStatusLabel, type Tone } from "../shared/labels";
import { extractFileLinks, type FileLink } from "../shared/file-links";
import { FileLinkList, FilePreviewModal, useFileKinds, type FileTarget } from "./file-preview";
import type { FileKind } from "../shared/file-preview";
import { chatTokens, CopyButton, HAIRLINE, radius, ROW, RunningDot, space, TextButton, toneColor, TOUCH, WEB_TRANSITION, type Theme } from "./ui";
import { useT } from "./i18n";
import { WorkerRequestCard } from "./worker-request-card";

type Navigation = PluginScreenProps["navigation"];
type UserEntry = Extract<ChatEntry, { kind: "user" }>;
type EventEntry = Extract<ChatEntry, { kind: "event" }>;
type FileRefs = { links: readonly FileLink[]; kinds: Readonly<Record<string, FileKind>> | undefined; onOpen(t: FileTarget): void };

export interface ChatMetrics { maxWidth: number; bubble: TypeStep; prose: ProseScale; rowHeight: number; touch: boolean; compact: boolean }
export interface WorkingState { label: string; since: string | null }

export function useChatMetrics(_theme: Theme, layout: PluginHostProps["layout"]): ChatMetrics {
  const touch = TOUCH || layout.compact;
  const contentFont = Platform.OS === "web" ? 15 : 16;
  return useMemo(() => ({
    maxWidth: 820, bubble: bubbleStep(contentFont), prose: proseScale(contentFont),
    rowHeight: touch ? ROW.height.touch : ROW.height.desktop, touch, compact: layout.compact,
  }), [touch, layout.compact, contentFont]);
}

function gapBefore(prev: ChatEntry | undefined, entry: ChatEntry): number {
  if (!prev) return 0;
  if (entry.kind === "user") return prev.kind === "user" ? space.sm : space.xl;
  if (prev.kind === "user" || (prev.kind === "reply" && entry.kind === "reply")) return space.lg;
  return prev.kind === "event" && entry.kind === "event" ? ROW.stackGap : space.md;
}

const NO_LINKS: readonly FileLink[] = [];
const ACTIVE_STATUSES: readonly Ticket["status"][] = ["launching", "running"];

export function ChatMessages({ hostId, threadId, entries, tickets, pendingText, working, truncated, theme, navigation, metrics, empty, onInspectWorker, onResend }: {
  hostId: string; threadId: string | null; entries: ChatEntry[]; tickets: Ticket[]; pendingText: string | null;
  working: WorkingState | null; truncated: boolean; theme: Theme; navigation: Navigation; metrics: ChatMetrics;
  empty?: ReactNode; onInspectWorker?(agentId: string, title: string): void; onResend?(triggerId: string, text: string): Promise<void>;
}) {
  const t = useT();
  const scrollRef = useRef<NativeScrollView>(null);
  const following = useRef(true);
  const lastOffset = useRef(0);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    if (contentSize.height - contentOffset.y - layoutMeasurement.height < 120) following.current = true;
    else if (contentOffset.y < lastOffset.current - 4) following.current = false;
    lastOffset.current = contentOffset.y;
  };
  useEffect(() => { if (pendingText) { following.current = true; scrollRef.current?.scrollToEnd({ animated: true }); } }, [pendingText]);

  const [preview, setPreview] = useState<FileTarget | null>(null);
  const fileLinks = useMemo(() => {
    const map = new Map<string, FileLink[]>();
    for (const e of entries) {
      if (e.kind !== "reply" && !(e.kind === "event" && e.markdown && e.text)) continue;
      const links = extractFileLinks(e.text ?? "");
      if (links.length) map.set(e.id, links);
    }
    return map;
  }, [entries]);
  const fileKinds = useFileKinds(hostId, fileLinks.values());
  const files = (id: string): FileRefs => ({ links: fileLinks.get(id) ?? NO_LINKS, kinds: fileKinds, onOpen: setPreview });
  const ticketById = new Map(tickets.map((k) => [k.id, k]));
  const requests = threadId ? pendingWorkerRequests(tickets) : [];
  const questions = requests.filter(({ request }) => request.kind === "question");
  const permissions = requests.filter(({ request }) => request.kind !== "question");
  const last = entries.at(-1);
  return (
    <>
      <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, paddingHorizontal: metrics.compact ? space.md : space.lg, paddingVertical: space.lg }}
        onScroll={onScroll} scrollEventThrottle={64} keyboardShouldPersistTaps="handled"
        onContentSizeChange={() => { if (following.current) scrollRef.current?.scrollToEnd({ animated: false }); }}
        onLayout={() => { if (following.current) scrollRef.current?.scrollToEnd({ animated: false }); }}>
        <View style={{ flexGrow: 1, width: "100%", maxWidth: metrics.maxWidth, alignSelf: "center", paddingHorizontal: space.sm }}>
          {!entries.length && !pendingText && !requests.length && empty ? empty : null}
          {truncated ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, marginBottom: space.lg }}>
              <Icon name="History" size={12} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{t("chat.messages.truncated")}</Text>
            </View>
          ) : null}
          {entries.map((entry, i) => (
             <View key={entry.id} style={{ marginTop: gapBefore(entries[i - 1], entry) }}>
               {entry.kind === "user" ? <UserBubble entry={entry} theme={theme} metrics={metrics} onResend={onResend ? () => onResend(entry.id, entry.text) : undefined} />
                : entry.kind === "reply" ? <ReplyMessage text={entry.text} at={entry.at} theme={theme} metrics={metrics} files={files(entry.id)} />
                : <EventRow entry={entry} ticket={entry.ticketId ? ticketById.get(entry.ticketId) : undefined} theme={theme} navigation={navigation} metrics={metrics} files={files(entry.id)} onInspectWorker={onInspectWorker} />}
            </View>
          ))}
           {pendingText ? (
            <View style={{ marginTop: entries.length ? (last?.kind === "user" ? space.sm : space.xl) : 0 }}>
             <UserBubble entry={{ kind: "user", id: "pending", at: "", text: pendingText, source: null, status: "pending", note: null, resendable: false }} theme={theme} metrics={metrics} sending />
            </View>
          ) : null}
          {working ? (
            <View style={{ marginTop: !last && !pendingText ? 0 : pendingText || last?.kind === "user" ? space.lg : last?.kind === "event" ? ROW.stackGap : space.md }}>
              <WorkingRow working={working} theme={theme} metrics={metrics} />
            </View>
          ) : null}
          {threadId && permissions.map(({ ticket, agentId, request }) => (
            <View key={JSON.stringify([ticket.id, agentId, request.id])} style={{ marginTop: space.md }}>
              <WorkerRequestCard hostId={hostId} threadId={threadId} ticket={ticket} agentId={agentId} request={request} theme={theme} navigation={navigation} onInspectWorker={onInspectWorker} />
            </View>
          ))}
        </View>
      </ScrollView>
      {threadId && questions.length > 0 ? (
        <ScrollView testID="worker-questions" style={{ flexGrow: 0, maxHeight: "45%", borderTopWidth: HAIRLINE, borderTopColor: theme.colors.border }}
          contentContainerStyle={{ paddingHorizontal: metrics.compact ? space.md : space.lg, paddingVertical: space.sm }} keyboardShouldPersistTaps="handled">
          <View style={{ width: "100%", maxWidth: metrics.maxWidth, alignSelf: "center", paddingHorizontal: space.sm, gap: space.sm }}>
            {questions.map(({ ticket, agentId, request }) => (
              <WorkerRequestCard key={JSON.stringify([ticket.id, agentId, request.id])} hostId={hostId} threadId={threadId} ticket={ticket} agentId={agentId} request={request} theme={theme} navigation={navigation} onInspectWorker={onInspectWorker} />
            ))}
          </View>
        </ScrollView>
      ) : null}
      <FilePreviewModal target={preview} hostId={hostId} theme={theme} onClose={() => setPreview(null)} />
    </>
  );
}

function UserBubble({ entry, theme, metrics, sending = false, onResend }: { entry: UserEntry; theme: Theme; metrics: ChatMetrics; sending?: boolean; onResend?(): Promise<void> }) {
  const t = useT();
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  const long = entry.text.length > 900 || entry.text.split("\n").length > 14;
  const status = sending ? { label: t("chat.messages.sending"), tone: "muted" as Tone } : userStatusLabel(entry, t);
  const caption = { fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight };
  return (
    <View style={{ alignSelf: "flex-end", alignItems: "flex-end", maxWidth: metrics.compact ? "86%" : 560 }}>
      <View style={{ minWidth: 0, backgroundColor: theme.colors.surface2, borderRadius: radius.bubble, borderTopRightRadius: radius.bubbleTail, padding: space.lg, opacity: sending ? 0.7 : 1 }}>
        <Text selectable numberOfLines={long && !open ? 14 : undefined} style={{ color: theme.colors.foreground, fontSize: metrics.bubble.size, lineHeight: metrics.bubble.lineHeight }}>{entry.text}</Text>
        {long ? <View style={{ marginTop: space.sm }}><TextButton theme={theme} label={open ? t("chat.collapse") : t("chat.expandAll")} onPress={() => setOpen((v) => !v)} /></View> : null}
      </View>
      <View style={{ flexDirection: "row-reverse", flexWrap: "wrap", alignItems: "center", minHeight: 24, marginTop: space.xs, columnGap: space.sm }}>
        {sending ? null : <CopyButton theme={theme} text={entry.text} label={t("chat.messages.copyMessage")} touch={metrics.touch} />}
         {!sending && entry.resendable && onResend ? <TextButton theme={theme} label={busy ? t("chat.messages.resending") : t("chat.messages.resend")} onPress={() => { if (busy) return; setBusy(true); void onResend().finally(() => setBusy(false)); }} /> : null}
        {entry.at ? <Text accessibilityLabel={fullStamp(entry.at)} style={{ ...caption, color: theme.colors.foregroundMuted, fontVariant: ["tabular-nums"] }}>{stampTime(entry.at, t)}</Text> : null}
        {status ? <Text numberOfLines={1} style={{ ...caption, flexShrink: 1, color: toneColor(status.tone, theme) }}>{status.label}</Text> : null}
        {entry.source ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1 }}>
            <Icon name="AtSign" size={12} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ ...caption, flexShrink: 1, color: theme.colors.foregroundMuted }}>{entry.source}</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function ReplyMessage({ text, at, theme, metrics, files }: { text: string; at: string; theme: Theme; metrics: ChatMetrics; files: FileRefs }) {
  const t = useT();
  const muted = theme.colors.foregroundMuted;
  const footerText = { fontSize: TYPE.button.size, lineHeight: TYPE.button.lineHeight, color: muted };
  return (
    <View>
      <Markdown>{text}</Markdown>
      {files.links.length ? <View style={{ marginTop: 10 }}><FileLinkList links={files.links} kinds={files.kinds} theme={theme} touch={metrics.touch} onOpen={files.onOpen} /></View> : null}
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 24, marginTop: space.sm, gap: space.sm }}>
        <View style={{ marginHorizontal: -space.xs }}><CopyButton theme={theme} text={text} label={t("chat.messages.copyReply")} touch={metrics.touch} /></View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}><Icon name="Route" size={13} color={muted} /><Text style={footerText}>Router</Text></View>
        <Text accessibilityLabel={fullStamp(at)} style={{ ...footerText, fontVariant: ["tabular-nums"] }}>{stampTime(at, t)}</Text>
      </View>
    </View>
  );
}

function EventRow({ entry, ticket, theme, navigation, metrics, files, onInspectWorker }: {
  entry: EventEntry; ticket?: Ticket; theme: Theme; navigation: Navigation; metrics: ChatMetrics; files: FileRefs; onInspectWorker?(id: string, title: string): void;
}) {
  const t = useT();
  const tokens = chatTokens(theme);
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const expandable = Boolean(entry.text);
  const live = entry.live && ticket ? ticket : null;
  const running = Boolean(live && ACTIVE_STATUSES.includes(live.status));
  const failed = entry.tone === "danger" || live?.status === "failed";
  const statusColor = failed ? theme.colors.statusDanger : entry.tone === "warning" ? theme.colors.statusWarning : null;
  const lit = expandable && (hovered || open);
  const verbColor = failed && statusColor ? statusColor : lit ? theme.colors.foreground : running ? tokens.row.targetActive : tokens.row.target;
  const metaColor = lit || running ? theme.colors.foregroundMuted : tokens.row.meta;
  const workerId = live?.workerAgentId ?? null;
  const preview = entry.markdown && entry.text && !open ? markdownPreview(entry.text).replace(/\s+/g, " ").trim() : "";
  const statusLabel = live ? `${live.status === "completed" ? "✓ " : ""}${ticketStatusLabel(live.status, t)}` : null;
  const glyph = !running && expandable && !metrics.touch && (hovered || open) ? (open ? "ChevronDown" : "ChevronRight") : entry.icon;
  const slop = metrics.touch ? Math.max(0, (ROW.hit - metrics.rowHeight) / 2) : 0;
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: -ROW.bleed, paddingRight: space.xs, borderRadius: radius.block,
        backgroundColor: expandable && hovered ? tokens.hover : "transparent", ...WEB_TRANSITION }}>
        <Pressable disabled={!expandable} accessibilityRole={expandable ? "button" : undefined} accessibilityState={expandable ? { expanded: open } : undefined}
          accessibilityLabel={[entry.label, entry.detail, statusLabel, fullStamp(entry.at)].filter(Boolean).join(" · ")}
          onPress={expandable ? () => setOpen((v) => !v) : undefined} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
          hitSlop={slop > 0 ? { top: slop, bottom: slop } : undefined}
          style={{ flex: 1, minWidth: 0, height: metrics.rowHeight, flexDirection: "row", alignItems: "center", gap: ROW.gap, paddingLeft: ROW.paddingX }}>
          <View style={{ width: ROW.iconSlot, paddingRight: ROW.iconSlotPad, alignItems: "center", justifyContent: "center" }}>
            {running ? <RunningDot color={tokens.status.running} accessibilityLabel={statusLabel ?? undefined} />
              : <Icon name={glyph} size={ROW.icon} color={glyph === entry.icon ? (statusColor ?? tokens.row.icon) : verbColor} />}
          </View>
          <Text numberOfLines={1} style={{ flexShrink: 0, maxWidth: "55%", color: verbColor, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight, fontWeight: "500" }}>{entry.label}</Text>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: lit ? theme.colors.foregroundMuted : running ? tokens.row.targetActive : tokens.row.target, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight }}>{entry.detail ?? ""}</Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
            {statusLabel ? <Text numberOfLines={1} style={{ flexShrink: 0, color: live?.status === "failed" ? theme.colors.statusDanger : running ? tokens.row.targetActive : metaColor, fontSize: TYPE.meta.size, lineHeight: TYPE.meta.lineHeight, fontVariant: ["tabular-nums"] }}>{statusLabel}</Text> : null}
            <Text numberOfLines={1} accessibilityLabel={fullStamp(entry.at)} style={{ flexShrink: 0, color: metaColor, fontSize: TYPE.meta.size, lineHeight: TYPE.meta.lineHeight, fontVariant: ["tabular-nums"] }}>{stampTime(entry.at, t)}</Text>
          </View>
        </Pressable>
        <View style={{ width: 24, height: 24, marginLeft: space.xs }}>
          {workerId && (onInspectWorker || navigation) ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("chat.messages.openWorkerSession", { title: ticket?.title ?? "" })} hitSlop={metrics.touch ? 10 : 4}
              onPress={() => onInspectWorker ? onInspectWorker(workerId, ticket?.title ?? workerId) : navigation?.openAgent({ agentId: workerId })}
              style={({ pressed }) => ({ flex: 1, borderRadius: radius.chip, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? tokens.pressed : "transparent" })}>
              <Icon name="ArrowUpRight" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>
      {open && entry.text ? (
        <View style={{ marginTop: 2, marginBottom: 6, paddingVertical: space.sm, paddingHorizontal: space.md, borderRadius: radius.block, backgroundColor: tokens.row.body }}>
          {entry.markdown ? (
            <>
              <Markdown>{entry.text}</Markdown>
              {files.links.length ? <View style={{ marginTop: 10 }}><FileLinkList links={files.links} kinds={files.kinds} theme={theme} touch={metrics.touch} onOpen={files.onOpen} /></View> : null}
            </>
          ) : <Text selectable style={{ color: tokens.row.bodyText, fontSize: metrics.prose.secondary.size, lineHeight: metrics.prose.secondary.lineHeight }}>{entry.text}</Text>}
        </View>
      ) : null}
      {preview ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("chat.messages.expand", { label: entry.label })} onPress={() => setOpen(true)}
          style={{ marginLeft: ROW.textColumn, marginTop: 2, marginBottom: space.xs, marginRight: 28 }}>
          <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.labelRead.size, lineHeight: TYPE.labelRead.lineHeight }}>{preview}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function WorkingRow({ working, theme, metrics }: { working: WorkingState; theme: Theme; metrics: ChatMetrics }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const tokens = chatTokens(theme);
  return (
    <View accessibilityLabel={working.label} style={{ flexDirection: "row", alignItems: "center", gap: ROW.gap, height: metrics.rowHeight }}>
      <View style={{ width: ROW.iconSlot, paddingRight: ROW.iconSlotPad, alignItems: "center", justifyContent: "center" }}>
        <RunningDot color={tokens.status.running} accessibilityLabel={working.label} />
      </View>
      <Text numberOfLines={1} style={{ flexShrink: 1, color: tokens.row.targetActive, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight, fontWeight: "500" }}>{working.label}</Text>
      {working.since ? <Text numberOfLines={1} style={{ flexShrink: 0, color: theme.colors.foregroundMuted, fontSize: TYPE.meta.size, lineHeight: TYPE.meta.lineHeight, fontVariant: ["tabular-nums"] }}>{elapsedTime(working.since, t, now)}</Text> : null}
    </View>
  );
}

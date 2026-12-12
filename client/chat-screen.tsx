import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Pressable, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useActionHandler, useActionScope, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { AgentChat, Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { SuperagentSnapshot } from "../shared/model";
import { buildChatEntries } from "../shared/chat";
import { closeChatTab, entryChatTab, openChatTab } from "../shared/chat-tabs";
import { directTickets, followsOf } from "../shared/execution";
import { TYPE } from "../shared/design";
import { markdownPreview, relativeTime, threadStatus } from "../shared/labels";
import { superagentDispatchRpc, superagentResendTriggerRpc } from "../shared/rpc";
import { ChatComposer, type ComposerHint } from "./chat-composer";
import { ChatTabBar } from "./chat-tab-bar";
import { useChatTabs } from "./chat-tabs-store";
import { ChatMessages, useChatMetrics, type WorkingState } from "./chat-messages";
import { SIDEBAR_WIDTH, SidebarContent, SidebarTabs, type SidebarTab } from "./chat-sidebar";
import { STATE_QUERY_KEY, useSuperagentState } from "./query";
import { Button, cardSurface, chatTokens, HAIRLINE, Notice, radius, space, StatusBadge, WEB_TRANSITION, type Theme } from "./ui";
import { useT } from "./i18n";

export interface ChatScreenProps extends PluginScreenProps {
  openSettings(): void;
  defaultPanel?: SidebarTab;
}

const DOCK_MIN_WIDTH = 800;
const RECORD_LIMIT = 120;
const panelParam = (v: string | undefined): SidebarTab | null => (v === "tasks" || v === "threads" || v === "status" ? v : null);

export function ChatScreen(props: ChatScreenProps) {
  const { theme, layout, host, params, navigation, openSettings } = props;
  const t = useT();
  const list = useSuperagentState(host.id, { includeClosed: true, omitRecords: true });
  const { tabs, update: updateTabs, rename: renameTab } = useChatTabs(host.id, list.data?.chatTabs, Boolean(list.data), list.isError);
  const [selected, setSelected] = useState<string | null | undefined>(() => params.threadId || (tabs ? entryChatTab(tabs) : undefined));
  const threadId = selected ?? null;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const deciding = selected === undefined;
  const requestedPanel = panelParam(params.panel) ?? props.defaultPanel ?? null;
  const [tab, setTab] = useState<SidebarTab>(requestedPanel ?? (selected ? "tasks" : "threads"));
  const [width, setWidth] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(Boolean(requestedPanel) && layout.compact);
  const [pending, setPending] = useState<{ text: string; threadId: string | null; triggerId: string | null } | null>(null);
  const [inspectWorker, setInspectWorker] = useState<{ agentId: string; title: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const docked = !layout.compact && width >= DOCK_MIN_WIDTH;
  const metrics = useChatMetrics(theme, layout);

  // Paseo 0.20.0 actions & keybindings scoped to the Superagent screen.
  const scope = useActionScope("superagent");
  useActionHandler("thread.new", () => { setSelected(null); setSheetOpen(false); }, { scope });
  useActionHandler("sidebar.toggle", () => { if (docked) setSidebarOpen((v) => !v); else setSheetOpen((v) => !v); }, { scope });

  const rootRef = useRef<View>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const measureOffset = useCallback(() => {
    rootRef.current?.measureInWindow((_x, y) => { setKeyboardOffset((cur) => (y >= 0 && cur !== y ? y : cur)); });
  }, []);
  useEffect(() => { measureOffset(); }, [measureOffset]);
  useEffect(() => { if (params.threadId) setSelected(params.threadId); }, [params.threadId]);
  useEffect(() => {
    if (selected !== undefined || !tabs) return;
    const entry = entryChatTab(tabs);
    setSelected(entry);
    if (!requestedPanel) setTab(entry ? "tasks" : "threads");
  }, [selected, tabs, requestedPanel]);
  const tabsReady = tabs !== null;
  useEffect(() => { if (tabsReady && selected) updateTabs((cur) => openChatTab(cur, selected)); }, [tabsReady, selected, updateTabs]);

  const detail = useSuperagentState(host.id, threadId ? { includeClosed: true, threadId } : { includeClosed: true }, Boolean(threadId));
  const snapshot = list.data;
  const detailData = threadId ? detail.data : undefined;
  const thread = detailData?.threads.find((th) => th.id === threadId) ?? snapshot?.threads.find((th) => th.id === threadId);
  const tickets = useMemo(() => (detailData?.tickets ?? snapshot?.tickets ?? [])
    .filter((k) => k.threadId === threadId || (threadId !== null && followsOf(k).includes(threadId))), [detailData, snapshot, threadId]);
  const entries = useMemo(() => (detailData ? buildChatEntries(detailData.triggers, detailData.decisions, detailData.tickets, t) : []), [detailData, t]);
  const truncated = Boolean(detailData && (detailData.triggers.length >= RECORD_LIMIT || detailData.decisions.length >= RECORD_LIMIT));
  const pendingText = pending && pending.threadId === threadId && !entries.some((e) => e.id === pending.triggerId) ? pending.text : null;
  useEffect(() => { if (pending?.triggerId && entries.some((e) => e.id === pending.triggerId)) setPending(null); }, [entries, pending]);

  const working = useMemo((): WorkingState | null => {
    const engine = (detailData ?? snapshot)?.engine;
    if (!thread || !engine) return null;
    const since = (detailData?.triggers ?? []).filter((tr) => tr.status === "pending").map((tr) => tr.receivedAt).sort()[0] ?? null;
    if (engine.currentEvalThreadId === thread.id) return { label: t("chat.working.evaluating"), since };
    if (thread.pendingTriggers > 0) return { label: t("chat.working.awaiting"), since };
    const active = tickets.filter((k) => !k.pendingRequests?.length && (k.status === "launching" || k.status === "running"));
    if (!active.length) return null;
    const started = active.map((k) => k.startedAt).filter((v): v is string => Boolean(v)).sort()[0] ?? null;
    return { label: active.length === 1 ? t("chat.working.workerRunning", { title: active[0].title }) : t("chat.working.workersRunning", { count: active.length }), since: started };
  }, [detailData, snapshot, thread, tickets, t]);

  const dispatch = useRpc(superagentDispatchRpc), resend = useRpc(superagentResendTriggerRpc), queryClient = useQueryClient(), toast = useToast();
  const submit = async (text: string): Promise<boolean> => {
    const target = threadId;
    setPending({ text, threadId: target, triggerId: null });
    try {
      const res = await dispatch({ task: text, ...(target ? { threadId: target } : {}) });
      setPending({ text, threadId: res.threadId, triggerId: res.triggerId });
      if (!target) {
        updateTabs((cur) => openChatTab(cur, res.threadId, false));
        setSelected((cur) => (cur === null ? res.threadId : cur));
      }
      void queryClient.invalidateQueries({ queryKey: STATE_QUERY_KEY });
      return true;
    } catch (error) {
      setPending(null);
      toast.error(t("chat.sendFailed", { error: error instanceof Error ? error.message : String(error) }));
      return false;
    }
  };
  const resendMessage = async (id: string, text: string) => {
    if (!threadId) return;
    setPending({ text, threadId, triggerId: id });
    try { await resend({ threadId, triggerId: id }); void queryClient.invalidateQueries({ queryKey: STATE_QUERY_KEY }); }
    catch (error) { setPending(null); toast.error(t("chat.messages.resendFailed", { error: error instanceof Error ? error.message : String(error) })); }
  };

  const selectThread = (id: string | null) => { setSelected(id); setSheetOpen(false); };
  const closeTab = (id: string | null) => {
    if (id === null) { setSelected(tabs ? entryChatTab(tabs) : null); return; }
    let next = threadIdRef.current;
    updateTabs((cur) => { const r = closeChatTab(cur, id, threadIdRef.current); next = r.next; return r.tabs; });
    setSelected(next);
  };

  const directs = thread && thread.state !== "closed" ? directTickets(tickets, thread.id) : [];
  const hint: ComposerHint = !threadId ? { icon: "Sparkles", label: t("chat.hint.newConversation") }
    : thread?.state === "closed" ? { icon: "RotateCcw", label: t("chat.hint.closed") }
    : directs.length === 1 ? { icon: "CornerDownRight", label: t("chat.hint.direct", { title: directs[0].title }) }
    : directs.length > 1 ? { icon: "CornerDownRight", label: t("chat.hint.directMany", { count: directs.length }) }
    : { icon: "Route", label: t("chat.hint.router") };
  const disabledReason = deciding ? t("chat.disabled.loadingConversation")
    : !threadId ? (!snapshot ? t(list.isError ? "chat.disabled.statusUnavailable" : "chat.disabled.loadingConfig")
      : !snapshot.inferenceConfigured ? t("chat.disabled.needInference") : null) : null;

  const activeQuery = threadId ? detail : list;
  const openWorkerModal = (agentId: string, title: string) => setInspectWorker({ agentId, title });
  const sidebarProps = { tab, onTab: setTab, snapshot, routerDecisions: detailData?.decisions, threadId, onSelectThread: selectThread, onThreadClosed: closeTab, theme, hostId: host.id, navigation, openSettings, onInspectWorker: openWorkerModal };

  return (
    <View ref={rootRef} style={{ flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 }} onLayout={(e) => { setWidth(e.nativeEvent.layout.width); measureOffset(); }}>
      <KeyboardAvoidingView style={{ flex: 1, minWidth: 0 }} behavior={layout.platform === "web" ? undefined : "padding"} keyboardVerticalOffset={keyboardOffset}>
        {deciding ? <View style={{ height: 44, borderBottomWidth: HAIRLINE, borderBottomColor: theme.colors.border }} /> : (
          <ChatTabBar tabIds={tabs?.open ?? []} activeId={threadId} titles={tabs?.titles} snapshot={snapshot} theme={theme} compact={layout.compact} onSelect={selectThread} onClose={closeTab}
            onRename={(id) => { setRenameTarget(id); setRenameText(tabs?.titles?.[id] ?? ""); }}
            trailing={docked ? (sidebarOpen ? null : <Button theme={theme} variant="ghost" size="xs" icon="PanelRightOpen" accessibilityLabel={t("chat.sidebar.show")} onPress={() => setSidebarOpen(true)} />)
              : <Button theme={theme} variant="ghost" size="xs" icon="PanelRight" accessibilityLabel={t("chat.sidebar.open")} onPress={() => setSheetOpen(true)} />} />
        )}
        {activeQuery.isError ? (
          <View style={{ paddingHorizontal: space.lg, paddingTop: space.md, alignItems: "center" }}>
            <View style={{ width: "100%", maxWidth: metrics.maxWidth }}>
              <Notice theme={theme} tone={activeQuery.data ? "warning" : "danger"} title={t(activeQuery.data ? "chat.stateRefreshFailed" : "chat.stateLoadFailed")}
                description={activeQuery.error instanceof Error ? activeQuery.error.message : String(activeQuery.error)}>
                <Button theme={theme} label={t("chat.retry")} size="xs" variant="outline" onPress={() => void activeQuery.refetch()} />
              </Notice>
            </View>
          </View>
        ) : null}
        {deciding || (threadId && !detailData && !pendingText && !detail.isError) ? <View style={{ flex: 1 }}><Loading /></View> : (
          <ChatMessages key={`messages:${host.id}:${threadId ?? "new"}`} hostId={host.id} threadId={threadId} entries={entries} tickets={tickets}
            pendingText={pendingText} working={working} truncated={truncated} theme={theme} navigation={navigation} metrics={metrics} onInspectWorker={openWorkerModal} onResend={resendMessage}
            empty={threadId && detailData && !thread ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md }}>
                <Icon name="MessageSquareOff" size={20} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.body.size, lineHeight: TYPE.body.lineHeight }}>{t("chat.notFound.message")}</Text>
                <Button theme={theme} variant="outline" size="xs" icon="X" label={t("chat.notFound.closeTab")} onPress={() => closeTab(threadId)} />
              </View>
            ) : threadId ? null : <Welcome snapshot={snapshot} theme={theme} openSettings={openSettings} onSelectThread={selectThread} />} />
        )}
        <ChatComposer key={`composer:${host.id}:${threadId ?? "new"}`} draftKey={`${host.id}:${threadId ?? "new"}`} theme={theme} layout={layout} metrics={metrics}
          placeholder={t(threadId ? "chat.composer.placeholderReply" : "chat.composer.placeholderNew")} hint={hint} disabledReason={disabledReason} onSubmit={submit} />
      </KeyboardAvoidingView>

      {docked && sidebarOpen ? (
        <View style={{ width: SIDEBAR_WIDTH, borderLeftWidth: HAIRLINE, borderLeftColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
          <SidebarTabs tab={tab} onTab={setTab} theme={theme} trailing={<Button theme={theme} variant="ghost" size="xs" icon="PanelRightClose" accessibilityLabel={t("chat.sidebar.hide")} onPress={() => setSidebarOpen(false)} />} />
          <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"><SidebarContent {...sidebarProps} /></ScrollView>
        </View>
      ) : null}
      {!docked ? (
        <Modal title="Superagent" open={sheetOpen} onOpenChange={setSheetOpen}>
          <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}><SidebarTabs tab={tab} onTab={setTab} theme={theme} /><SidebarContent {...sidebarProps} /></Modal.Content>
        </Modal>
      ) : null}
      {/* Paseo 0.20.0 <AgentChat>: inspect, steer, and approve live Worker sessions inline. */}
      <Modal title={inspectWorker?.title ?? "Worker"} icon={<Icon name="Bot" size={16} color={theme.colors.foregroundMuted} />}
        open={Boolean(inspectWorker)} onOpenChange={(open) => { if (!open) setInspectWorker(null); }}>
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          {inspectWorker ? (
            <View style={{ flex: 1, minHeight: 0 }}>
              {navigation ? (
                <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: space.md, paddingVertical: space.xs, borderBottomWidth: HAIRLINE, borderBottomColor: theme.colors.border }}>
                  <Button theme={theme} size="xs" variant="ghost" icon="ExternalLink" label={t("sidebar.ticket.openSession")}
                    onPress={() => { const id = inspectWorker.agentId; setInspectWorker(null); navigation.openAgent({ agentId: id }); }} />
                </View>
              ) : null}
              <View style={{ flex: 1, minHeight: 0 }}><AgentChat agentId={inspectWorker.agentId} hostId={host.id} /></View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
      <Modal title={t("chat.tabs.rename")} open={Boolean(renameTarget)} onOpenChange={(open) => { if (!open && !renameBusy) setRenameTarget(null); }}>
        <Modal.Content>
          <TextInput accessibilityLabel={t("chat.tabs.title")} maxLength={80} value={renameText} onChangeText={setRenameText} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{t("chat.tabs.autoTitle")}</Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} variant="ghost" label={t("chat.tabs.cancel")} disabled={renameBusy} onPress={() => setRenameTarget(null)} />
            <Button theme={theme} variant="primary" label={renameBusy ? t("chat.tabs.saving") : t("chat.tabs.save")} disabled={renameBusy} onPress={() => {
              if (!renameTarget || renameBusy) return;
              setRenameBusy(true);
              void renameTab(renameTarget, renameText).then(() => setRenameTarget(null)).catch((error) => toast.error(t("chat.tabs.saveFailed", { error: error instanceof Error ? error.message : String(error) }))).finally(() => setRenameBusy(false));
            }} />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function Welcome({ snapshot, theme, openSettings, onSelectThread }: { snapshot: SuperagentSnapshot | undefined; theme: Theme; openSettings(): void; onSelectThread(id: string): void }) {
  const t = useT();
  const recent = (snapshot?.threads ?? []).filter((th) => th.state !== "closed").slice(0, 4);
  const muted = theme.colors.foregroundMuted;
  return (
    <View style={{ flex: 1, justifyContent: "center", gap: space.xl, paddingVertical: space.xl }}>
      <View style={{ alignItems: "center", gap: space.sm }}>
        <View style={{ width: 40, height: 40, marginBottom: space.xs, borderRadius: radius.overlay, alignItems: "center", justifyContent: "center", ...cardSurface(theme) }}>
          <Icon name="Network" size={18} color={muted} />
        </View>
        <Text style={{ color: theme.colors.foreground, fontSize: TYPE.stat.size, lineHeight: 28, fontWeight: "600", textAlign: "center" }}>{t("chat.welcome.title")}</Text>
        <Text style={{ maxWidth: 480, color: muted, fontSize: TYPE.bodyRead.size, lineHeight: TYPE.bodyRead.lineHeight, textAlign: "center" }}>{t("chat.welcome.body")}</Text>
        {snapshot?.workingDir ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", marginTop: space.xs }}>
            <Icon name="Folder" size={12} color={muted} />
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, maxWidth: 440, color: muted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{snapshot.workingDir}</Text>
          </View>
        ) : null}
      </View>
      {snapshot && !snapshot.inferenceConfigured ? <Notice theme={theme} tone="warning" title={t("chat.disabled.needInference")}><Button theme={theme} variant="outline" size="xs" label={t("chat.welcome.openSettings")} onPress={openSettings} /></Notice> : null}
      {snapshot?.configured && snapshot.workingDirIssue ? <Notice theme={theme} tone="danger" title={t("chat.welcome.workerCannotStart")} description={snapshot.workingDirIssue}><Button theme={theme} variant="outline" size="xs" label={t("chat.welcome.openSettings")} onPress={openSettings} /></Notice>
        : snapshot && !snapshot.configured ? <Notice theme={theme} tone="warning" title={t("chat.welcome.setWorkingDir")}><Button theme={theme} variant="outline" size="xs" label={t("chat.welcome.openSettings")} onPress={openSettings} /></Notice> : null}
      {recent.length ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ color: muted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight, fontWeight: "600" }}>{t("chat.welcome.recent")}</Text>
          {recent.map((th) => {
            const status = threadStatus(th, snapshot!.tickets.filter((k) => k.threadId === th.id), th.lastDecision ? [th.lastDecision] : [], t);
            const preview = th.latestResult ? markdownPreview(th.latestResult.text).replace(/\s+/g, " ").trim() : th.summary ?? "";
            return (
              <Pressable key={th.id} accessibilityRole="button" accessibilityLabel={`${th.title},${status.label}`} onPress={() => onSelectThread(th.id)}
                style={({ pressed }) => ({ gap: space.xs, paddingVertical: 10, paddingHorizontal: space.md, ...cardSurface(theme), ...(pressed ? { backgroundColor: chatTokens(theme).card.controlHover } : null), ...WEB_TRANSITION })}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: TYPE.body.size, lineHeight: TYPE.body.lineHeight, fontWeight: "500" }}>{th.title}</Text>
                  <StatusBadge theme={theme} {...status} />
                </View>
                <Text numberOfLines={1} style={{ color: muted, fontSize: TYPE.caption.size, lineHeight: TYPE.caption.lineHeight }}>{relativeTime(th.updatedAt, t)}{preview ? ` · ${preview}` : ""}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

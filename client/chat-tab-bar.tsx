import { useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { SuperagentSnapshot } from "../shared/model";
import { threadStatus, type StatusLabel } from "../shared/labels";
import { TYPE } from "../shared/design";
import { agentStatusColors, chatTokens, HAIRLINE, radius, RunningStatusRing, space, toneColor, WEB_TRANSITION, type Theme } from "./ui";
import { useT } from "./i18n";

type Thread = SuperagentSnapshot["threads"][number];
const TAB_HEIGHT = 28, STATUS_BOX = 14, DRAFT = "__draft__";

export const threadBusy = (thread: Thread, snapshot: SuperagentSnapshot): boolean =>
  snapshot.engine.currentEvalThreadId === thread.id || thread.pendingTriggers > 0
  || snapshot.tickets.some((k) => k.threadId === thread.id && (k.status === "launching" || k.status === "running"));

export function ChatTabBar({ tabIds, activeId, titles, snapshot, theme, compact, onSelect, onClose, onRename, trailing }: {
  tabIds: string[]; activeId: string | null; snapshot: SuperagentSnapshot | undefined;
  titles?: Record<string, string>; onRename?(id: string): void;
  theme: Theme; compact: boolean; onSelect(id: string | null): void; onClose(id: string | null): void; trailing?: ReactNode;
}) {
  const t = useT();
  const ids = activeId && !tabIds.includes(activeId) ? [...tabIds, activeId] : tabIds;
  const draft = activeId === null;
  const threads = new Map((snapshot?.threads ?? []).map((th) => [th.id, th]));
  const closable = ids.length + (draft ? 1 : 0) > 1;
  const scroller = useRef<NativeScrollView>(null);
  const frames = useRef(new Map<string, { x: number; width: number }>());
  const view = useRef({ x: 0, width: 0 });
  const activeKey = activeId ?? DRAFT;
  const [ver, setVer] = useState(0);
  useEffect(() => {
    const f = frames.current.get(activeKey), { x, width } = view.current;
    if (!f || !width) return;
    if (f.x < x) scroller.current?.scrollTo({ x: f.x, animated: true });
    else if (f.x + f.width > x + width) scroller.current?.scrollTo({ x: f.x + f.width - width, animated: true });
  }, [activeKey, ver]);
  const measure = (id: string) => (e: { nativeEvent: { layout: { x: number; width: number } } }) => {
    const { x, width } = e.nativeEvent.layout, prev = frames.current.get(id);
    frames.current.set(id, { x, width });
    if (id === activeKey && (prev?.x !== x || prev?.width !== width)) setVer((v) => v + 1);
  };
  return (
    <View style={{ height: 44, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: compact ? space.sm : space.md, borderBottomWidth: HAIRLINE, borderBottomColor: theme.colors.border }}>
      <ScrollView ref={scroller} horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1, minWidth: 0 }}
        contentContainerStyle={{ alignItems: "center", gap: space.xs }} scrollEventThrottle={32}
        onScroll={(e) => { view.current.x = e.nativeEvent.contentOffset.x; }}
        onLayout={(e) => { view.current.width = e.nativeEvent.layout.width; }}>
        {ids.map((id) => {
          const th = threads.get(id);
          const status = th && snapshot ? threadStatus(th, snapshot.tickets.filter((k) => k.threadId === id), th.lastDecision ? [th.lastDecision] : [], t) : null;
          const indicator = th && snapshot && threadBusy(th, snapshot) ? <RunningStatusRing color={agentStatusColors(theme).running} size={STATUS_BOX} />
            : status && ["success", "danger", "warning"].includes(status.tone)
              ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: status.tone === "success" ? agentStatusColors(theme).success : toneColor(status.tone, theme) }} />
              : <Icon name="MessageSquare" size={12} color={theme.colors.foregroundMuted} />;
          return <Tab key={id} id={id} onLayout={measure(id)} label={titles?.[id] ?? th?.title ?? t("chat.tabs.conversation")} active={id === activeId}
            closable={closable} compact={compact} muted={th?.state === "closed"} status={status} indicator={indicator} theme={theme}
            onSelect={() => onSelect(id)} onClose={() => onClose(id)} onRename={onRename ? () => onRename(id) : undefined} />;
        })}
        {draft ? <Tab id={DRAFT} onLayout={measure(DRAFT)} label={t("chat.tabs.new")} active closable={closable} compact={compact} muted={false}
          status={null} indicator={<Icon name="SquarePen" size={STATUS_BOX} color={theme.colors.foreground} />} theme={theme}
          onSelect={() => onSelect(null)} onClose={() => onClose(null)} /> : null}
      </ScrollView>
      {draft ? null : (
        <Pressable accessibilityRole="button" accessibilityLabel={t("chat.tabs.new")} hitSlop={4} onPress={() => onSelect(null)}
          style={({ pressed }) => ({ width: TAB_HEIGHT, height: TAB_HEIGHT, flexShrink: 0, alignItems: "center", justifyContent: "center",
            borderRadius: radius.block, backgroundColor: pressed ? chatTokens(theme).pressed : "transparent", ...WEB_TRANSITION })}>
          <Icon name="Plus" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      )}
      <View style={{ flex: 1 }} />
      {trailing}
    </View>
  );
}

function Tab({ id, label, active, closable, compact, muted, status, indicator, theme, onSelect, onClose, onRename, onLayout }: {
  id: string; label: string; active: boolean; closable: boolean; compact: boolean; muted: boolean; status: StatusLabel | null;
  indicator: ReactNode; theme: Theme; onSelect(): void; onClose(): void; onRename?(): void; onLayout(e: { nativeEvent: { layout: { x: number; width: number } } }): void;
}) {
  const t = useT();
  const [hovered, setHovered] = useState(false);
  const tokens = chatTokens(theme);
  const showClose = closable && (active || (hovered && Platform.OS === "web"));
  const color = active || hovered ? theme.colors.foreground : theme.colors.foregroundMuted;
  return (
    <View testID={`superagent-tab-${id}`} onLayout={onLayout} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      style={{ flexDirection: "row", alignItems: "center", height: TAB_HEIGHT, maxWidth: compact ? 168 : 220, borderRadius: radius.block,
        backgroundColor: active ? tokens.pressed : hovered ? tokens.hover : "transparent", ...WEB_TRANSITION }}>
      <Pressable accessibilityRole="tab" accessibilityState={{ selected: active }} accessibilityLabel={status ? `${label},${status.label}` : label}
        onPress={onSelect} style={{ flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, height: TAB_HEIGHT, paddingLeft: space.sm, paddingRight: closable ? space.xs : space.sm }}>
        <View style={{ width: STATUS_BOX, height: STATUS_BOX, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{indicator}</View>
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color, opacity: muted ? 0.7 : 1, fontSize: TYPE.label.size, lineHeight: TYPE.label.lineHeight, fontWeight: active ? "500" : "400" }}>{label}</Text>
      </Pressable>
      {onRename ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("chat.tabs.renameTab", { label })} hitSlop={4} onPress={onRename}
          style={({ pressed }) => ({ width: 28, height: 28, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: radius.chip, backgroundColor: pressed ? tokens.card.controlHover : "transparent" })}>
          <Icon name="SquarePen" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
      {closable ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("chat.tabs.closeTab", { label })} hitSlop={4} onPress={onClose}
          disabled={!showClose} accessibilityElementsHidden={!showClose}
          style={({ pressed }) => ({ width: 20, height: 20, marginRight: space.xs, flexShrink: 0, alignItems: "center", justifyContent: "center",
            borderRadius: radius.chip, opacity: showClose ? 1 : 0, backgroundColor: pressed ? tokens.card.controlHover : "transparent", ...WEB_TRANSITION })}>
          <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

import { z } from "zod";

export const MAX_CHAT_TABS = 12;
export const SEED_TAB_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_SEED_TABS = 4;
export const MAX_CHAT_TAB_TITLE_LENGTH = 80;
const ChatTabTitleSchema = z.string().trim().min(1).max(MAX_CHAT_TAB_TITLE_LENGTH);

export const ChatTabsSchema = z.object({
  open: z.array(z.string().min(1)).max(MAX_CHAT_TABS),
  last: z.string().min(1).nullable(),
  titles: z.record(z.string(), ChatTabTitleSchema).default({}),
});
export type ChatTabs = z.infer<typeof ChatTabsSchema>;
export const EMPTY_CHAT_TABS: ChatTabs = { open: [], last: null, titles: {} };

const retainTitles = (tabs: ChatTabs, open: readonly string[]) =>
  ({ titles: Object.fromEntries(Object.entries(tabs.titles ?? {}).filter(([id]) => open.includes(id))) });

export function renameChatTab(tabs: ChatTabs, threadId: string, title: string): ChatTabs {
  if (!tabs.open.includes(threadId)) return tabs;
  const value = title.trim();
  const titles = { ...tabs.titles };
  if (value) titles[threadId] = ChatTabTitleSchema.parse(value);
  else delete titles[threadId];
  return { ...tabs, titles };
}

export function openChatTab(tabs: ChatTabs, threadId: string, activate = true): ChatTabs {
  let open = tabs.open.includes(threadId) ? tabs.open : [...tabs.open, threadId];
  while (open.length > MAX_CHAT_TABS) {
    const drop = open.find((id) => id !== threadId && id !== tabs.last) ?? open[0];
    open = open.filter((id) => id !== drop);
  }
  const last = activate ? threadId : tabs.last;
  return open === tabs.open && last === tabs.last ? tabs : { open, last, titles: retainTitles(tabs, open).titles };
}

export function closeChatTab(tabs: ChatTabs, threadId: string, activeId: string | null): { tabs: ChatTabs; next: string | null } {
  const i = tabs.open.indexOf(threadId);
  if (i < 0) return { tabs, next: activeId === threadId ? tabs.open.at(-1) ?? null : activeId };
  const open = tabs.open.filter((id) => id !== threadId);
  const next = activeId === threadId ? open[i] ?? open[i - 1] ?? null : activeId;
  return { tabs: { open, last: tabs.last === threadId ? next ?? open.at(-1) ?? null : tabs.last, titles: retainTitles(tabs, open).titles }, next };
}

export const entryChatTab = (tabs: ChatTabs): string | null =>
  tabs.last && tabs.open.includes(tabs.last) ? tabs.last : tabs.open.at(-1) ?? null;

export function pruneChatTabs(tabs: ChatTabs, threadIds: ReadonlySet<string>): ChatTabs {
  const open = tabs.open.filter((id) => threadIds.has(id));
  const last = tabs.last && threadIds.has(tabs.last) ? tabs.last : null;
  const next = { open, last, titles: retainTitles(tabs, open).titles };
  return sameChatTabs(tabs, next) ? tabs : next;
}

export function defaultChatTabs(
  threads: readonly { id: string; state: string; createdAt: string; updatedAt: string }[],
  triggers: readonly { threadId?: string | null; kind: string; sender: string; receivedAt: string }[],
  now = Date.now(),
): ChatTabs {
  const first = new Map<string, { kind: string; sender: string; receivedAt: string }>();
  for (const t of triggers) {
    if (!t.threadId) continue;
    const prev = first.get(t.threadId);
    if (!prev || t.receivedAt < prev.receivedAt) first.set(t.threadId, t);
  }
  const since = now - SEED_TAB_WINDOW_MS;
  const recent = threads
    .filter((th) => {
      const origin = first.get(th.id);
      return th.state === "active" && origin?.kind === "manual" && origin.sender === "user" && Date.parse(th.updatedAt) >= since;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_SEED_TABS);
  return {
    open: [...recent].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((th) => th.id),
    last: recent[0]?.id ?? null,
    titles: {},
  };
}

export const sameChatTabs = (a: ChatTabs, b: ChatTabs): boolean =>
  a.last === b.last && a.open.length === b.open.length && a.open.every((id, i) => id === b.open[i])
  && Object.keys(a.titles ?? {}).length === Object.keys(b.titles ?? {}).length
  && Object.entries(a.titles ?? {}).every(([id, title]) => b.titles?.[id] === title);

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { EMPTY_CHAT_TABS, renameChatTab, sameChatTabs, type ChatTabs } from "../shared/chat-tabs";
import { superagentSaveChatTabsRpc } from "../shared/rpc";

type Save = (tabs: ChatTabs) => Promise<{ ok: boolean; error?: string | null }>;
interface HostTabs {
  tabs: ChatTabs | null; timer: ReturnType<typeof setTimeout> | null; retryTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean; failures: number; saving: Promise<unknown> | null; renaming: boolean;
}

const hosts = new Map<string, HostTabs>();
const listeners = new Set<() => void>();
const entry = (id: string) => hosts.get(id) ?? (hosts.set(id, { tabs: null, timer: null, retryTimer: null, dirty: false, failures: 0, saving: null, renaming: false }), hosts.get(id)!);
const emit = () => { for (const fn of [...listeners]) fn(); };
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

function persist(hostId: string, save: Save) {
  const item = entry(hostId);
  if (item.timer !== null) clearTimeout(item.timer);
  item.dirty = true;
  item.timer = setTimeout(() => {
    item.timer = null;
    if (item.renaming) return;
    const sent = item.tabs;
    if (!sent) return;
    const onFail = (err: unknown) => {
      console.warn("[superagent] saving chat tabs failed", err ?? "unknown error");
      if (++item.failures < 3) {
        if (item.retryTimer !== null) clearTimeout(item.retryTimer);
        item.retryTimer = setTimeout(() => { item.retryTimer = null; if (item.timer === null) persist(hostId, save); }, 2000);
      } else { item.failures = 0; }
    };
    const saving = (item.saving ?? Promise.resolve()).catch(() => {}).then(() => save(sent));
    item.saving = saving;
    void saving.then((res) => {
      if (!res.ok) return onFail(res.error ?? res);
      item.failures = 0;
      if (item.retryTimer !== null) { clearTimeout(item.retryTimer); item.retryTimer = null; }
      if (!item.renaming && item.tabs && sameChatTabs(item.tabs, sent)) item.dirty = false;
    }, onFail);
  }, 300);
}

export function useChatTabs(hostId: string, saved: ChatTabs | null | undefined, loaded: boolean, failed: boolean) {
  const tabs = useSyncExternalStore(subscribe, () => entry(hostId).tabs, () => entry(hostId).tabs);
  const save = useRpc(superagentSaveChatTabsRpc);
  useEffect(() => {
    const item = entry(hostId);
    if (!item.tabs) {
      if (!loaded && !failed) return;
      item.tabs = saved ?? EMPTY_CHAT_TABS;
      emit();
      if (saved) persist(hostId, save);
      return;
    }
    if (saved && !item.dirty && !sameChatTabs(item.tabs, saved)) { item.tabs = saved; emit(); }
  }, [hostId, saved, loaded, failed, save]);

  const update = useCallback((change: (current: ChatTabs) => ChatTabs) => {
    const item = entry(hostId);
    if (!item.tabs) return;
    const next = change(item.tabs);
    if (sameChatTabs(item.tabs, next)) return;
    item.tabs = next;
    emit();
    persist(hostId, save);
  }, [hostId, save]);

  const rename = useCallback(async (threadId: string, title: string) => {
    const item = entry(hostId);
    if (!item.tabs || item.renaming) throw new Error("Tab rename is unavailable");
    const previous = item.tabs;
    item.renaming = true;
    item.dirty = true;
    if (item.timer !== null) { clearTimeout(item.timer); item.timer = null; }
    if (item.retryTimer !== null) { clearTimeout(item.retryTimer); item.retryTimer = null; }
    try {
      await item.saving?.catch(() => {});
      const sent = renameChatTab(previous, threadId, title);
      const saving = save(sent);
      item.saving = saving;
      const res = await saving;
      if (!res.ok) throw new Error(res.error || "Saving tab name failed");
      item.tabs = { ...item.tabs, titles: sent.titles };
      item.dirty = !sameChatTabs(item.tabs, sent);
      item.failures = 0;
      emit();
    } finally {
      item.renaming = false;
      if (item.retryTimer !== null) { clearTimeout(item.retryTimer); item.retryTimer = null; }
      if (item.dirty) persist(hostId, save);
    }
  }, [hostId, save]);

  return { tabs, update, rename };
}

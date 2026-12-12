import assert from "node:assert/strict";
import test from "node:test";
import {
  ChatTabsSchema, closeChatTab, defaultChatTabs, entryChatTab, MAX_CHAT_TABS, openChatTab, pruneChatTabs, sameChatTabs,
} from "../shared/chat-tabs.ts";
import * as chatTabs from "../shared/chat-tabs.ts";

test("legacy tabs default to an empty custom title map", () => {
  assert.deepEqual(ChatTabsSchema.parse({ open: ["a"], last: "a" }).titles, {});
});

test("renaming trims titles, rejects over 80 characters, and clears to the automatic title", () => {
  assert.equal(typeof chatTabs.renameChatTab, "function");
  const original = { open: ["a", "b"], last: "a", titles: {} };
  const renamed = chatTabs.renameChatTab(original, "a", "  My task  ");
  assert.deepEqual(renamed.titles, { a: "My task" });
  assert.equal(renamed.last, "a");
  assert.deepEqual(chatTabs.renameChatTab(renamed, "b", "x".repeat(80)).titles.b, "x".repeat(80));
  assert.throws(() => chatTabs.renameChatTab(renamed, "a", "x".repeat(81)));
  assert.deepEqual(chatTabs.renameChatTab(renamed, "a", " \n ").titles, {});
  assert.equal(chatTabs.renameChatTab(renamed, "missing", "lost"), renamed);
  assert.equal(sameChatTabs(original, { ...original, titles: {} }), true);
  assert.equal(sameChatTabs(original, renamed), false);
  assert.equal(sameChatTabs(renamed, { ...renamed, titles: { a: "Other" } }), false);
  assert.equal(ChatTabsSchema.safeParse({ ...original, titles: { a: "x".repeat(81) } }).success, false);
});

test("opening preserves titles and eviction, closing and pruning remove only unused titles", () => {
  const original = { open: ["a", "b"], last: "a", titles: { a: "First", b: "Second" } };
  assert.deepEqual(openChatTab(original, "c").titles, original.titles);
  assert.deepEqual(closeChatTab(original, "a", "a").tabs.titles, { b: "Second" });
  assert.deepEqual(pruneChatTabs(original, new Set(["a"])).titles, { a: "First" });
  assert.deepEqual(pruneChatTabs({ ...original, titles: { ...original.titles, gone: "Old" } }, new Set(["a", "b"])).titles, original.titles);
  const full = { open: Array.from({ length: MAX_CHAT_TABS }, (_, i) => `t${i}`), last: "t1", titles: { t0: "Oldest", t1: "Keep" } };
  assert.deepEqual(openChatTab(full, "new").titles, { t1: "Keep" });
});

test("opening a conversation appends one tab and remembers it as the last viewed", () => {
  const empty = { open: [], last: null, titles: {} };
  const one = openChatTab(empty, "a");
  assert.deepEqual(one, { open: ["a"], last: "a", titles: {} });
  const two = openChatTab(one, "b");
  assert.deepEqual(two, { open: ["a", "b"], last: "b", titles: {} });
  assert.deepEqual(openChatTab(two, "a"), { open: ["a", "b"], last: "a", titles: {} });
  assert.equal(openChatTab(two, "b"), two, "re-opening the current tab changes nothing");
  // 发送期间已切走:只加标签,不改最后查看。
  assert.deepEqual(openChatTab(two, "c", false), { open: ["a", "b", "c"], last: "b", titles: {} });
});

test("the tab bar is capped by dropping the oldest tab that is neither new nor last viewed", () => {
  let tabs = { open: [], last: null, titles: {} };
  for (let i = 0; i < MAX_CHAT_TABS; i++) tabs = openChatTab(tabs, `t${i}`);
  tabs = openChatTab(tabs, "t0");
  const next = openChatTab(tabs, "new", false);
  assert.equal(next.open.length, MAX_CHAT_TABS);
  assert.ok(next.open.includes("t0"), "the last viewed tab is kept");
  assert.ok(!next.open.includes("t1"));
  assert.equal(next.open.at(-1), "new");
});

test("closing the current tab moves to its right neighbour, then left, then a new conversation", () => {
  const tabs = { open: ["a", "b", "c"], last: "b", titles: {} };
  assert.deepEqual(closeChatTab(tabs, "b", "b"), { tabs: { open: ["a", "c"], last: "c", titles: {} }, next: "c" });
  assert.deepEqual(closeChatTab(tabs, "c", "c"), { tabs: { open: ["a", "b"], last: "b", titles: {} }, next: "b" });
  assert.deepEqual(closeChatTab({ open: ["a"], last: "a", titles: {} }, "a", "a"), { tabs: { open: [], last: null, titles: {} }, next: null });
  // 关的不是当前标签:停在当前。
  assert.deepEqual(closeChatTab(tabs, "a", "b"), { tabs: { open: ["b", "c"], last: "b", titles: {} }, next: "b" });
  // 当前对话不在标签里(找不到的线程):回到最后一个标签。
  assert.deepEqual(closeChatTab(tabs, "gone", "gone").next, "c");
});

test("entering the screen resumes the last viewed conversation instead of a new one", () => {
  assert.equal(entryChatTab({ open: ["a", "b"], last: "a", titles: {} }), "a");
  assert.equal(entryChatTab({ open: ["a", "b"], last: "removed", titles: {} }), "b");
  assert.equal(entryChatTab({ open: [], last: null, titles: {} }), null);
});

test("pruning drops tabs whose threads were cleaned up", () => {
  const tabs = { open: ["a", "b"], last: "b", titles: {} };
  assert.equal(pruneChatTabs(tabs, new Set(["a", "b"])), tabs);
  assert.deepEqual(pruneChatTabs(tabs, new Set(["a"])), { open: ["a"], last: null, titles: {} });
});

test("initial tabs are recent open conversations started from the UI, not IM or agent delegations", () => {
  const thread = (id, createdAt, updatedAt, state = "active") => ({ id, state, createdAt, updatedAt });
  const now = Date.parse("2026-01-10T00:00:00Z");
  const trigger = (threadId, kind, sender, receivedAt) => ({ threadId, kind, sender, receivedAt });
  const threads = [
    thread("ui-1", "2026-01-01", "2026-01-05"), thread("ui-2", "2026-01-02", "2026-01-03"),
    thread("closed", "2026-01-03", "2026-01-09", "closed"), thread("im", "2026-01-04", "2026-01-09"),
    thread("agent", "2026-01-05", "2026-01-09"),
  ];
  const triggers = [
    trigger("ui-1", "manual", "user", "2026-01-01"), trigger("ui-1", "report", "worker:t", "2026-01-04"),
    trigger("ui-2", "manual", "user", "2026-01-02"), trigger("closed", "manual", "user", "2026-01-03"),
    trigger("im", "feishu", "ou_x", "2026-01-04"), trigger("agent", "manual", "agent:abc", "2026-01-05"),
  ];
  // 日期都在 now 之前 5 天以上:全部过旧。
  assert.deepEqual(defaultChatTabs(threads, triggers, now), { open: [], last: null, titles: {} });
  assert.deepEqual(defaultChatTabs(threads, triggers, Date.parse("2026-01-05T12:00:00Z")), { open: ["ui-1"], last: "ui-1", titles: {} });
  assert.deepEqual(defaultChatTabs(threads, triggers, Date.parse("2026-01-04T00:00:00Z")), { open: ["ui-1", "ui-2"], last: "ui-1", titles: {} });
  assert.deepEqual(defaultChatTabs([], [], now), { open: [], last: null, titles: {} });
});

test("initial tabs keep only the few most recently active conversations, in the order they were started", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const threads = [1, 2, 3, 4, 5, 6].map((n) => ({
    id: `t${n}`, state: "active", createdAt: `2026-01-10T0${n}:00:00Z`, updatedAt: `2026-01-10T${String(12 - n).padStart(2, "0")}:00:00Z`,
  }));
  const triggers = threads.map((thread) => ({ threadId: thread.id, kind: "manual", sender: "user", receivedAt: thread.createdAt }));
  // 最近更新的是 t1(11:00)… t4(08:00);t5、t6 被上限挤掉。
  assert.deepEqual(defaultChatTabs(threads, triggers, now), { open: ["t1", "t2", "t3", "t4"], last: "t1", titles: {} });
});

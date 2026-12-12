import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as plugin from "@getpaseo/plugin";
import { defineTranslations } from "@getpaseo/plugin/client";
import * as zod from "zod";

const theme = { colors: { surface0: "#ffffff", surface1: "#fafafa", surface2: "#eeeeee", foreground: "#111111", foregroundMuted: "#666666", border: "#cccccc", accent: "#336699", statusDanger: "#cc3333" } };
const plain = (v) => JSON.parse(JSON.stringify(v));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function harness(entry, { save = async () => ({ ok: true }), rpc = save, query = {}, toast = {}, timers = false } = {}) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, format: "cjs", platform: "neutral", target: "es2020", jsx: "automatic",
    external: ["react", "react/jsx-runtime", "react-native", "@getpaseo/*", "@tanstack/react-query", "zod"], write: false,
  });
  const hooks = [], effects = [], scheduled = new Map();
  let cursor = 0, nextTimer = 0;
  const useState = (initial) => {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
    return [hooks[i], (update) => { hooks[i] = typeof update === "function" ? update(hooks[i]) : update; }];
  };
  const jsx = (type, props) => ({ type, props });
  const rpcs = new Map();
  const modules = {
    react: { useState, useRef: (current) => useState({ current })[0], useMemo: (fn) => fn(), useCallback: (fn) => fn,
      useEffect: (fn, deps) => { const i = cursor++, prev = hooks[i]; if (!prev || !deps || deps.some((v, n) => v !== prev[n])) effects.push(fn); hooks[i] = deps; }, useSyncExternalStore: (_sub, get) => get() },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Platform: { OS: "ios" }, View: "View", Text: "Text", Pressable: "Pressable", KeyboardAvoidingView: "KeyboardAvoidingView" },
    "@getpaseo/plugin": plugin,
    "@getpaseo/plugin/client": { defineTranslations, useTranslation: () => ({ locale: "en", t: (key) => key }),
      useRpc: (contract) => { if (!rpcs.has(contract)) rpcs.set(contract, (input) => rpc(input, contract)); return rpcs.get(contract); }, useActionScope() {}, useActionHandler() {}, useSubscription: () => ({ status: "live" }), usePaseo: () => ({}), useSettings: () => ({ status: "loading" }) },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", Modal: { Content: "Modal.Content" }, TextInput: "TextInput", useToast: () => ({ error() {}, show() {}, ...toast }) },
    "@tanstack/react-query": { useQuery: () => ({ data: undefined }), useQueryClient: () => ({ invalidateQueries() {}, ...query }) }, zod,
  };
  const sandbox = { module: { exports: {} }, require: (name) => { assert.ok(name in modules, name); return modules[name]; }, console,
    setTimeout: timers ? (fn) => { const id = ++nextTimer; scheduled.set(id, fn); return id; } : setTimeout,
    clearTimeout: timers ? (id) => scheduled.delete(id) : clearTimeout, setInterval, clearInterval };
  sandbox.exports = sandbox.module.exports;
  runInNewContext(result.outputFiles[0].text.replaceAll("get: () => from[key]", "value: from[key]"), sandbox);
  return { exports: sandbox.module.exports, render(fn) { cursor = 0; effects.length = 0; const tree = fn(); for (const effect of effects) effect(); return tree; },
    async flushTimers() { const tasks = [...scheduled.values()]; scheduled.clear(); tasks.forEach((fn) => fn()); await new Promise(setImmediate); } };
}

function nodes(tree, predicate) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap((v) => nodes(v, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)];
}
const button = (tree, label) => nodes(tree, (n) => n.props?.label === label || n.props?.accessibilityLabel === label)[0];

test("tab rename publishes only after durable success and preserves the old title on failure", async () => {
  let response = deferred();
  const calls = [];
  const h = await harness("../client/chat-tabs-store.ts", { timers: true, save: (tabs) => { calls.push(plain(tabs)); return response.promise; } });
  const initial = { open: ["a", "b"], last: "a", titles: { a: "Old" } };
  const render = () => h.render(() => h.exports.useChatTabs("rename", initial, true, false));
  render();
  let state = render();
  assert.equal(typeof state.rename, "function");
  const pending = state.rename("a", "  New  ");
  await new Promise(setImmediate);
  assert.equal(render().tabs.titles.a, "Old");
  response.resolve({ ok: true });
  await pending;
  assert.equal(render().tabs.titles.a, "New");
  assert.equal(calls[0].titles.a, "New");
  response = deferred();
  const failed = render().rename("a", "Lost");
  await new Promise(setImmediate);
  response.resolve({ ok: false, error: "disk full" });
  await assert.rejects(failed, /disk full/);
  assert.equal(render().tabs.titles.a, "New");
});

test("tab rename serializes with in-flight debounced saves and retains a concurrent tab selection", async () => {
  const first = deferred(), second = deferred();
  const calls = [];
  const h = await harness("../client/chat-tabs-store.ts", { timers: true, save: (tabs) => { calls.push(plain(tabs)); return calls.length === 1 ? first.promise : calls.length === 2 ? second.promise : Promise.resolve({ ok: true }); } });
  const initial = { open: ["a", "b"], last: "a", titles: { a: "Old" } };
  const render = () => h.render(() => h.exports.useChatTabs("race", initial, true, false));
  render();
  await h.flushTimers();
  const renaming = render().rename("a", "New");
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  first.resolve({ ok: true });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  render().update((cur) => ({ ...cur, last: "b" }));
  second.resolve({ ok: true });
  await renaming;
  assert.equal(render().tabs.last, "b");
  assert.equal(render().tabs.titles.a, "New");
  await h.flushTimers();
  assert.equal(calls.at(-1).last, "b");
  assert.equal(calls.at(-1).titles.a, "New");
});

test("failed tab saves keep dirty state so a stale server snapshot cannot erase a local title", async () => {
  const h = await harness("../client/chat-tabs-store.ts", { timers: true, save: async () => ({ ok: false, error: "disk full" }) });
  const initial = { open: ["a"], last: "a", titles: { a: "Old" } };
  let saved = initial;
  const render = () => h.render(() => h.exports.useChatTabs("failed-save", saved, true, false));
  render();
  render().update((cur) => ({ ...cur, titles: { ...cur.titles, a: "New" } }));
  for (let i = 0; i < 6; i++) await h.flushTimers();
  saved = { ...initial, titles: { a: "Old" } };
  render();
  assert.equal(render().tabs.titles.a, "New");
});

test("tabs expose a touch and keyboard rename control and use the custom title", async () => {
  const h = await harness("../client/chat-tab-bar.tsx");
  let renamed;
  const tree = h.render(() => h.exports.ChatTabBar({ tabIds: ["a"], activeId: "a", titles: { a: "My title" }, theme, compact: true, snapshot: { threads: [], tickets: [] }, onSelect() {}, onClose() {}, onRename: (id) => { renamed = id; } }));
  const tabNode = nodes(tree, (n) => n.props?.label === "My title")[0];
  assert.ok(tabNode, "custom title appears instead of automatic title");
  const tab = h.render(() => tabNode.type(tabNode.props));
  const edit = button(tab, "Rename tab My title");
  assert.ok(edit, "rename action does not require hover or a context menu");
  edit.props.onPress();
  assert.equal(renamed, "a");
});

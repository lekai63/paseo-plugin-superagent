import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SuperagentStore, stateFilePath } from "../server/store.ts";
import { emptyState, SuperagentStateSchema, TicketSchema } from "../shared/model.ts";
import { SuperagentEngine } from "../server/engine.ts";
import { SETTINGS_DEFAULTS } from "../shared/settings.ts";

test("old state defaults to an empty outbox", () => {
  const legacy = emptyState();
  delete legacy.imDeliveries;
  delete legacy.imReceipts;
  assert.deepEqual(SuperagentStateSchema.parse(legacy).imDeliveries, []);
  assert.deepEqual(SuperagentStateSchema.parse(legacy).imReceipts, []);
});

test("Worker attempt history and resend pointers survive real reload with legacy defaults", async () => {
  const home = await mkdtemp(join(process.env.HOME, ".cache/tmp/opencode/superagent-attempts-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const store = new SuperagentStore();
    const legacy = { id: "ticket", threadId: "thread", title: "task", mandate: "work", status: "completed", createdAt: "2026-12-01", updatedAt: "2026-12-02" };
    assert.deepEqual(TicketSchema.parse(legacy).attemptHistory, []);
    const history = [{ attempt: 1, workerAgentId: "old-worker", workspaceId: "old-workspace", ownsWorkspace: true, branchName: "old-branch",
      status: "failed", startedAt: "2026-12-01", finishedAt: "2026-12-02", lastError: "synthetic error", report: "saved report", provider: "codex/test" }];
    await store.update(state => {
      state.tickets.push({ ...legacy, attemptHistory: history });
      state.triggers.push({ id: "resent", kind: "manual", sender: "user", threadKey: "manual:test", threadId: "thread", text: "task",
        receivedAt: "2026-12-02", status: "pending", resendOf: "original" });
    });
    const restored = new SuperagentStore();
    assert.deepEqual(restored.get().tickets[0].attemptHistory, history);
    assert.equal(restored.get().triggers[0].resendOf, "original");
  } finally {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("IM receipts survive real reload and trigger/thread history trimming with a bounded independent window", async t => {
  const home = await mkdtemp(join(process.env.HOME, ".cache/tmp/opencode/superagent-receipts-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const engines = [];
  const engineFor = store => {
    const engine = new SuperagentEngine(store, { subscribe() {}, read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }) });
    engines.push(engine);
    return engine;
  };
  try {
    const store = new SuperagentStore();
    await store.ready;
    const engine = engineFor(store), origin = { channel: "qq", accountId: "synthetic-bot", chatId: "synthetic-chat", senderId: "synthetic-user", messageId: "synthetic-message" };
    const result = await engine.dispatch({ task: "durable admission", origin });
    const saved = JSON.parse(await readFile(stateFilePath(), "utf8"));
    assert.equal(saved.triggers[0].id, result.triggerId);
    assert.deepEqual(saved.imReceipts.map(({ threadId, triggerId }) => ({ threadId, triggerId })), [{ threadId: result.threadId, triggerId: result.triggerId }]);
    await store.update(state => {
      state.triggers[0].status = "delivered";
      state.triggers[0].receivedAt = "2000-01-01";
      state.threads[0].state = "closed";
      state.threads[0].updatedAt = "2000-01-01";
      for (let i = 0; i < 310; i++) state.triggers.push({
        ...state.triggers[0], id: `synthetic-trigger-${i}`, threadId: "synthetic-newer", receivedAt: "2026-12-01",
      });
      for (let i = 0; i < 45; i++) state.threads.push({
        ...state.threads[0], id: `synthetic-thread-${i}`, key: `synthetic:${i}`, updatedAt: "2026-12-01",
      });
    });
    assert.equal(store.get().triggers.some(trigger => trigger.id === result.triggerId), false);
    assert.equal(store.get().threads.some(thread => thread.id === result.threadId), false);
    const restored = new SuperagentStore();
    await restored.ready;
    const retry = await engineFor(restored).dispatch({ task: "durable admission", origin });
    assert.deepEqual(retry, { threadId: result.threadId, triggerId: result.triggerId, directDelivered: false, note: "duplicate" });
    await restored.update(state => {
      for (let i = 0; i < 2000; i++) state.imReceipts.push({ key: `synthetic-key-${i}`, threadId: "synthetic-thread", triggerId: `synthetic-trigger-${i}` });
    });
    const capped = new SuperagentStore();
    await capped.ready;
    assert.equal(capped.get().imReceipts.length, 2000);
    assert.equal(capped.get().imReceipts[0].key, "synthetic-key-0");
    assert.equal(capped.get().imReceipts.at(-1).key, "synthetic-key-1999");
  } finally {
    await Promise.all(engines.map(engine => engine.stop()));
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("failed durable IM admission leaves no receipt or thread and accepts a real write retry", async () => {
  const home = await mkdtemp(join(process.env.HOME, ".cache/tmp/opencode/superagent-admission-write-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const store = new SuperagentStore();
  const engine = new SuperagentEngine(store, { subscribe() {}, read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }) });
  try {
    await store.ready;
    await writeFile(join(home, "plugin-data"), "synthetic directory blocker");
    const input = { task: "retry admission", origin: { channel: "qq", chatId: "synthetic-chat", senderId: "synthetic-user", messageId: "synthetic-message" } };
    await assert.rejects(engine.dispatch(input));
    assert.deepEqual(store.get().imReceipts, []);
    assert.deepEqual(store.get().triggers, []);
    assert.deepEqual(store.get().threads, []);
    await rm(join(home, "plugin-data"));
    const result = await engine.dispatch(input);
    assert.notEqual(result.note, "duplicate");
    const restored = new SuperagentStore();
    await restored.ready;
    assert.equal(restored.get().triggers.length, 1);
    assert.equal(restored.get().imReceipts[0].triggerId, result.triggerId);
    await store.update(state => {
      state.imReceipts = Array.from({ length: 2000 }, (_, i) => ({ key: `synthetic-window-${i}`, threadId: "synthetic-thread", triggerId: `synthetic-trigger-${i}` }));
    });
    const previousReceipts = structuredClone(store.get().imReceipts);
    await mkdir(`${stateFilePath()}.tmp`);
    const nextInput = { ...input, origin: { ...input.origin, messageId: "synthetic-next-message" } };
    await assert.rejects(engine.dispatch(nextInput));
    assert.deepEqual(store.get().imReceipts, previousReceipts, "failed admission cannot evict a confirmed receipt");
    assert.equal(store.get().triggers.length, 1);
    await rm(`${stateFilePath()}.tmp`, { recursive: true });
    assert.notEqual((await engine.dispatch(nextInput)).note, "duplicate");
  } finally {
    await engine.stop();
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("a queued unrelated write cannot persist an unconfirmed failed IM receipt", async t => {
  const home = await mkdtemp(join(process.env.HOME, ".cache/tmp/opencode/superagent-receipt-race-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const store = new SuperagentStore();
  const engine = new SuperagentEngine(store, { subscribe() {}, read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }) });
  let enterRename, releaseRename;
  const entered = new Promise(resolve => { enterRename = resolve; });
  const release = new Promise(resolve => { releaseRename = resolve; });
  const rename = fsPromises.rename;
  let first = true;
  const mocked = t.mock.method(fsPromises, "rename", async (...args) => {
    if (first) {
      first = false;
      enterRename();
      await release;
      throw new Error("synthetic admission rename failure");
    }
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    const input = { task: "synthetic admission", origin: { channel: "qq", chatId: "synthetic-chat", senderId: "synthetic-user", messageId: "synthetic-message" } };
    const admission = assert.rejects(engine.dispatch(input), /synthetic admission rename failure/);
    await entered;
    const visible = structuredClone(store.get());
    const unrelated = store.update(state => { state.kv.workerProvider = "synthetic-provider"; });
    releaseRename();
    await admission;
    await unrelated;
    const restored = new SuperagentStore();
    await restored.ready;
    assert.equal(restored.get().kv.workerProvider, "synthetic-provider");
    assert.deepEqual(restored.get().imReceipts, [], "queued writes must not persist an unconfirmed receipt");
    assert.deepEqual(restored.get().triggers, []);
    assert.deepEqual(restored.get().threads, []);
    assert.deepEqual(visible.imReceipts, [], "unconfirmed admission must not be published in memory");
    assert.deepEqual(visible.triggers, []);
    assert.deepEqual(visible.threads, []);
    assert.notEqual((await engine.dispatch(input)).note, "duplicate");
  } finally {
    releaseRename();
    mocked.mock.restore();
    syncBuiltinESMExports();
    await engine.stop();
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("invalid state fails closed without exposing or overwriting the original", async () => {
  const home = await mkdtemp(join(tmpdir(), "superagent-invalid-store-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    await mkdir(join(home, "plugin-data", "superagent"), { recursive: true });
    for (const raw of ['{"secret-test-content":', JSON.stringify({ ...emptyState(), version: "secret-test-content" })]) {
      await writeFile(stateFilePath(), raw);
      assert.throws(() => new SuperagentStore(), (error) => {
        assert.match(error.message, /state.*load|load.*state/i);
        assert.doesNotMatch(error.message + String(error.cause ?? ""), /secret-test-content/);
        return true;
      });
      assert.equal(await readFile(stateFilePath(), "utf8"), raw);
    }
    await writeFile(stateFilePath(), JSON.stringify(emptyState()));
    await new SuperagentStore().ready;
    await rm(stateFilePath());
    await mkdir(stateFilePath());
    assert.throws(() => new SuperagentStore(), /state.*load|load.*state/i);
  } finally {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("saved state loads cleanly even with stripped legacy fields", async () => {
  const home = await mkdtemp(join(tmpdir(), "superagent-conversation-store-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    await mkdir(join(home, "plugin-data", "superagent"), { recursive: true });
    const legacy = { ...emptyState(), kv: { routerAgentId: "old", workerProvider: "claude/sonnet" } };
    const decision = { id: "dec_old", threadId: "thr_chat", triggerIds: [], outcome: "reply", reply: "existing reply",
      createdAt: "2026-11-21T00:00:00Z" };
    legacy.decisions.push(decision);
    await writeFile(stateFilePath(), JSON.stringify(legacy));
    const store = new SuperagentStore();
    await store.ready;
    assert.equal(store.get().decisions[0].reply, "existing reply");
    assert.equal(store.get().kv.workerProvider, "claude/sonnet");
  } finally {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("failed delivery progress survives a real store reload and closed-thread history trimming", async () => {
  const home = await mkdtemp(join(tmpdir(), "superagent-im-store-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const store = new SuperagentStore();
    await store.ready;
    await store.update((state) => {
      for (let i = 0; i < 45; i++) state.threads.push({
        id: `thread-${i}`, key: `manual:${i}`, title: `task ${i}`, state: "closed", createdAt: "2020-01-01",
        updatedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      });
      state.imDeliveries.push({
        id: "failed", threadId: "thread-0", origin: { channel: "qq", chatId: "g:1", senderId: "user" },
        parts: ["[1/2] one", "[2/2] two"], nextPart: 1, status: "failed", createdAt: "2020-01-01", updatedAt: "2020-01-01",
      });
    });
    const restored = new SuperagentStore();
    await restored.ready;
    assert.equal(restored.get().imDeliveries[0].nextPart, 1);
    assert.equal(restored.get().imDeliveries[0].status, "failed");
    assert.ok(restored.get().threads.some((thread) => thread.id === "thread-0"));
    assert.equal(restored.get().threads.length, 41);
  } finally {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

test("a failed durable write rejects the operation and a later write can recover", async () => {
  const home = await mkdtemp(join(tmpdir(), "superagent-im-write-"));
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const store = new SuperagentStore();
    await store.ready;
    await writeFile(join(home, "plugin-data"), "blocks directory creation");
    await assert.rejects(store.update((state) => { state.kv.workerProvider = "saved-after-recovery"; }));
    await rm(join(home, "plugin-data"));
    await mkdir(join(home, "plugin-data"));
    await store.update(() => {});
    const restored = new SuperagentStore();
    await restored.ready;
    assert.equal(restored.get().kv.workerProvider, "saved-after-recovery");
  } finally {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  }
});

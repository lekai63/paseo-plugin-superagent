import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { SETTINGS_DEFAULTS } from "../shared/settings.ts";
import { Server } from "node:http";
import { ImManager } from "../server/im.ts";
import { SuperagentEngine } from "../server/engine.ts";

const TABS = { open: [], last: null };

/** 装上真实的插件入口(假宿主),拿到它注册的 RPC 与订阅 handler。 */
async function loadPlugin(t) {
  const home = await mkdtemp(path.join(tmpdir(), "superagent-events-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { default: contribute } = await import("../index.server.ts");
  const handlers = new Map();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }),
      subscribe: () => () => {},
    }),
    handle: (contract, handler) => handlers.set(contract.name, handler),
    before: () => () => {},
    addHook: () => () => {},
    on: () => () => {},
  };
  const cleanup = contribute(server);
  assert.equal(typeof cleanup, "function", "Paseo 0.20.3 contributions synchronously return cleanup");
  t.after(async () => {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  return handlers;
}

test("plugin cleanup is awaitable and idempotent", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "superagent-cleanup-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const { default: contribute } = await import("../index.server.ts");
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }), subscribe: () => () => {} }),
      handle: () => {}, before: () => () => {}, addHook: () => () => {}, on: () => () => {},
    };
    const cleanup = contribute(server);
    const first = cleanup();
    assert.equal(typeof first?.then, "function");
    assert.strictEqual(cleanup(), first);
    await first;
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("cleanup waits for a late MCP listen and asynchronous IM and engine shutdown", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "superagent-late-cleanup-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const listen = Server.prototype.listen;
  const stopIm = ImManager.prototype.stopAll;
  const stopEngine = SuperagentEngine.prototype.stop;
  let releaseListen, releaseIm, releaseEngine, endpoint;
  const imGate = new Promise((resolve) => { releaseIm = resolve; });
  const engineGate = new Promise((resolve) => { releaseEngine = resolve; });
  let imStarted = false, engineStarted = false, finished = false, cleanup;
  t.mock.method(Server.prototype, "listen", function (...args) {
    endpoint = this;
    releaseListen = () => listen.apply(this, args);
    return this;
  });
  t.mock.method(ImManager.prototype, "stopAll", async function () {
    imStarted = true;
    await imGate;
    return stopIm.call(this);
  });
  t.mock.method(SuperagentEngine.prototype, "stop", async function () {
    engineStarted = true;
    await engineGate;
    return stopEngine.call(this);
  });
  try {
    const { default: contribute } = await import("../index.server.ts");
    cleanup = contribute({
      registerSettings: () => ({ read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }), subscribe: () => () => {} }),
      handle: () => {}, addHook: () => () => {},
    });
    const pending = cleanup().then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(imStarted, true);
    assert.equal(engineStarted, true);
    assert.equal(finished, false);
    releaseIm(); releaseEngine();
    await new Promise(setImmediate);
    assert.equal(finished, false, "late endpoint must also be closed before cleanup resolves");
    releaseListen(); releaseListen = null;
    await pending;
    assert.equal(endpoint.listening, false);
    assert.equal(finished, true);
  } finally {
    releaseListen?.(); releaseIm(); releaseEngine();
    await cleanup?.();
    t.mock.restoreAll();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("cleanup waits for an already running Worker hook", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "superagent-worker-hook-cleanup-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let releaseHook;
  const hookGate = new Promise((resolve) => { releaseHook = resolve; });
  let workerHook, started = false, finished = false;
  t.mock.method(SuperagentEngine.prototype, "onWorkerTurnAfter", async function () {
    started = true;
    await hookGate;
  });
  try {
    const { default: contribute } = await import("../index.server.ts");
    const cleanup = contribute({
      registerSettings: () => ({ read: async () => ({ status: "ready", values: SETTINGS_DEFAULTS }), subscribe: () => () => {} }),
      handle: () => {}, addHook: (name, callback) => { if (name === "agent.turn.after") workerHook = callback; return () => {}; },
    });
    const hookRun = workerHook({ agent: { id: "worker" }, outcome: { kind: "completed" } }, { paseo: {} });
    await Promise.resolve();
    assert.equal(started, true);
    const cleanupRun = cleanup().then(() => { finished = true; });
    await new Promise(setImmediate);
    assert.equal(finished, false);
    releaseHook();
    await hookRun;
    await cleanupRun;
    assert.equal(finished, true);
  } finally {
    releaseHook?.();
    t.mock.restoreAll();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("invalid state prevents plugin registrations and startup side effects", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "superagent-entry-invalid-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const dir = path.join(home, "plugin-data", "superagent");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "state.json"), "invalid-state-test");
    const { default: contribute } = await import("../index.server.ts");
    const server = new Proxy({}, { get: () => () => assert.fail("plugin must not register or start before state loads") });
    assert.throws(() => contribute(server), /state load failed/);
    assert.equal(await readFile(path.join(dir, "state.json"), "utf8"), "invalid-state-test");
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("state_events pushes the current revision, one revision per change burst, and stops on release", async (t) => {
  const handlers = await loadPlugin(t);
  const subscribe = handlers.get("superagent.state_events");
  const state = handlers.get("superagent.state");
  const saveTabs = handlers.get("superagent.save_chat_tabs");
  assert.equal(typeof subscribe, "function");
  assert.equal(typeof handlers.get("superagent.respond_to_permission"), "function");

  const paseo = {};
  // Let startup (state file load, settings read) settle before anyone listens.
  await saveTabs(TABS, { paseo });
  await sleep(300);
  const controller = new AbortController();
  const pushed = [];
  const result = subscribe({}, { paseo, signal: controller.signal, push: async (event) => { pushed.push(event.revision); } });
  // A handler that returns a promise closes the subscription when it settles.
  assert.equal(result, undefined);
  assert.equal(pushed.length, 1, "the current revision is pushed right away");

  const initial = await state({}, { paseo });
  assert.equal(typeof initial.revision, "string");

  // Two writes in quick succession reach the subscriber as one event.
  await saveTabs(TABS, { paseo });
  await saveTabs(TABS, { paseo });
  await sleep(400);
  assert.equal(pushed.length, 2);
  const after = await state({}, { paseo });
  assert.notEqual(after.revision, initial.revision);
  assert.equal(pushed[1], after.revision, "the pushed revision matches the snapshot the client then reads");

  controller.abort();
  await saveTabs(TABS, { paseo });
  await sleep(400);
  assert.equal(pushed.length, 2, "a released subscriber gets nothing more");
});

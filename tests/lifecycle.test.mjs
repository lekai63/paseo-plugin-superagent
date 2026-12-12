import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { SuperagentEngine } from "../server/engine.ts";
import { FeishuSource } from "../server/feishu.ts";
import { emptyState, SuperagentStateSchema } from "../shared/model.ts";
import { splitImReply } from "../server/im-replies.ts";
import { DEFAULT_WORKSPACE_TITLE, SETTINGS_DEFAULTS } from "../shared/settings.ts";
import { imDay, imConversationKey, dailyImThreadKey } from "../shared/im-threads.ts";
import { workspaceTitles } from "../server/workspace.ts";
import { approvalCode } from "../server/approvals.ts";
import { superagentRespondToPermissionRpc } from "../shared/rpc.ts";
import * as rpc from "../shared/rpc.ts";
import { buildChatEntries } from "../shared/chat.ts";

const createRespondToPermissionHandler = (engine) => async (input) => {
  try { await engine.respondToWorkerPermission(input); return { ok: true, error: null }; }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
};

const oldTime = "2020-01-01T00:00:00.000Z";

const PROVIDER_ENTRIES = [
  { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet", isDefault: true }], modes: [{ id: "default" }] },
  { provider: "codex", enabled: true, status: "ready", models: [{ id: "test", isDefault: true }], modes: [{ id: "full-access" }, { id: "read-only" }] },
  {
    provider: "zcode-acp", enabled: true, status: "ready",
    models: [{ id: "builtin:plan\\GLM-Flash", isDefault: false }, { id: "builtin:plan\\GLM", isDefault: true }],
    modes: [{ id: "ask" }, { id: "agent" }],
  },
  { provider: "pi", enabled: true, status: "ready", models: [{ id: "sonnet", isDefault: true }], modes: [] },
];

function installPiPermissionModes(dir, config) {
  const packageDir = join(dir, "npm", "node_modules", "pi-permission-modes");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "pi-permission-modes" }));
  if (!config) return;
  mkdirSync(join(dir, "permission-mode"), { recursive: true });
  writeFileSync(join(dir, "permission-mode", "permission-mode.json"), JSON.stringify(config));
}

/** 临时 pi agent 目录:Paseo 与插件都按 PI_CODING_AGENT_DIR 解析,测试后恢复。 */
function withPiAgentDir(t, setup) {
  const dir = mkdtempSync(join(tmpdir(), "superagent-pi-"));
  setup(dir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate) {
  for (let i = 0; i < 50; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.fail("expected lifecycle transition did not occur");
}

function fixture(t, status = "running", subscribed = true) {
  const state = emptyState();
  Object.assign(state.kv, {
    workerProvider: "codex/test",
  });
  state.threads.push({
    id: "thread", key: "manual:test", title: "test", state: "active", summary: null,
    createdAt: oldTime, updatedAt: oldTime,
  });
  const hasWorker = !["pending", "launching"].includes(status);
  state.tickets.push({
    id: "ticket", threadId: "thread", title: "test", mandate: "do the work", status,
    workerAgentId: hasWorker ? "worker" : null, workspaceId: hasWorker ? "workspace" : null,
    ownsWorkspace: hasWorker ? true : null,
    startedAt: oldTime, attempts: status === "pending" ? 0 : 1, subscribed,
    report: null, lastError: null, createdAt: oldTime, updatedAt: oldTime,
  });
  const calls = {
    sends: [], watches: [], archives: [], workspaceArchives: [], creates: 0, workspaceCreateOptions: [], evals: [],
    requests: [], workerCreates: [], prompts: [], patrols: [],
    permissionResponses: [], detaches: [], reloads: [],
  };
  const controls = {
    send: async () => {},
    createAgent: async () => ({ id: "new-worker" }),
    timeline: async () => ({ entries: [{ seqStart: 1, item: { type: "assistant_message", text: "work completed" } }] }),
    verdict: { decision: "reply", reply: "done" },
    patrolVerdict: { summary: "all good", actions: [] },
    providerSnapshot: async () => ({ entries: PROVIDER_ENTRIES }),
    isGit: true,
    instructionFiles: [],
    /** worktree 创建后工作区 descriptor 报告的实际分支;null 表示未报告(退回请求名)。 */
    workspaceBranch: null,
    pendingPermissions: new Map(),
    sessionStatuses: new Map(),
    agentWorkspaces: new Map(),
    parents: new Map(),
    respond: async (id, { requestId }) => {
      controls.pendingPermissions.set(id, (controls.pendingPermissions.get(id) ?? []).filter((request) => request.id !== requestId));
    },
  };
  const finishes = [];
  const handles = new Map();
  const ref = (id) => {
    if (!handles.has(id)) handles.set(id, {
      id,
      refresh: async () => ({ agent: { status: controls.sessionStatuses.get(id) ?? (id.includes("router") || id.includes("watchdog") ? "idle" : "running"), archivedAt: null,
        workspaceId: controls.agentWorkspaces.get(id),
        pendingPermissions: controls.pendingPermissions.get(id) ?? [] } }),
      reload: async () => { calls.reloads.push(id); },
      send: async (text, options) => {
        calls.sends.push({ id, text, options });
        await controls.send(text, options);
      },
      respondToPermission: async (options) => {
        calls.permissionResponses.push({ id, ...options });
        const wasPending = controls.pendingPermissions.get(id)?.some(request => request.id === options.requestId);
        await controls.respond(id, options);
        if (wasPending && !controls.pendingPermissions.get(id)?.some(request => request.id === options.requestId)) {
          await engine.workerPermissionResolved(id, { requestId: options.requestId, resolution: options.response });
        }
      },
      run: async () => { assert.fail("inference must not run a Paseo agent"); },
      waitForFinish: () => {
        calls.watches.push(id);
        const finish = deferred();
        finishes.push(finish);
        return finish.promise;
      },
      timeline: { refetch: () => controls.timeline() },
      detach: async () => { calls.detaches.push(id); controls.parents.delete(id); },
      archive: async () => {
        calls.archives.push(id);
        // 真 daemon 会级联归档同工作区的子 agent;迁移必须先解除这个关系。
        for (const [childId, parentId] of controls.parents) {
          if (parentId === id && controls.agentWorkspaces.get(childId) === controls.agentWorkspaces.get(id)) {
            calls.archives.push(childId);
          }
        }
      },
    });
    return handles.get(id);
  };
  // 伪 daemon 的 workspace 登记:创建/找回的工作区按 id 保存 descriptor,ref(id) 拿到的
  // 句柄可 refresh/archive;engine 用它复用「默认 workspace」与档位共享工作区。
  const daemonWorkspaces = new Map();
  const workspaceHandles = new Map();
  const workspaceHandle = (id) => {
    if (!workspaceHandles.has(id)) workspaceHandles.set(id, {
      id,
      current: () => daemonWorkspaces.get(id) ?? null,
      refresh: async () => daemonWorkspaces.get(id) ?? (id === "role-workspace" ? { background: true, workspaceDirectory: "/mock/repo" } : null),
      agents: {
        create: async (options) => {
          assert.equal(options.labels?.["superagent.role"], undefined);
          calls.workerCreates.push(options);
          return controls.createAgent(options);
        },
      },
      archive: async () => {
        calls.workspaceArchives.push(id);
        daemonWorkspaces.delete(id);
      },
    });
    return workspaceHandles.get(id);
  };
  const paseo = {
    agents: {
      ref,
      list: async ({ filter }) => ({
        entries: [...controls.parents]
          .filter(([, parentId]) => parentId === filter.labels["paseo.parent-agent-id"])
          .map(([id]) => ({ agent: { id, archivedAt: null } })),
        pageInfo: { nextCursor: null },
      }),
    },
    providers: {
      waitForReady: async () => ({ entries: PROVIDER_ENTRIES }),
      snapshot: () => controls.providerSnapshot(),
    },
    workspaces: {
      create: async (options) => {
        calls.creates++;
        calls.workspaceCreateOptions.push(options);
        const id = calls.creates === 1 ? "new-workspace" : `new-workspace-${calls.creates}`;
        daemonWorkspaces.set(id, {
          id,
          name: options.title ?? null,
          workspaceDirectory: options.source?.path ?? "/mock/repo",
          archivingAt: null,
          background: options.background === true,
          gitRuntime: { currentBranch: controls.workspaceBranch },
        });
        return workspaceHandle(id);
      },
      list: async (options) => ({
        entries: [...daemonWorkspaces.values()].filter((entry) => options?.filter?.includeBackground || !entry.background),
        pageInfo: { nextCursor: null },
      }),
      ref: (id) => workspaceHandle(id),
    },
  };
  const store = {
    ready: Promise.resolve(), get: () => state,
    update: async (mutate) => { mutate(state); return state; }, flush: async () => {},
    durableUpdate: async (mutate) => { mutate(state); return state; },
    patchInMemory: (mutate) => { mutate(state); },
    onChange: () => () => {},
  };
  const values = {
    ...SETTINGS_DEFAULTS, workingDir: "/mock/repo", inferenceBaseUrl: "https://inference.example/v1", routerModel: "test-router", workerProvider: "codex/test",
  };
  const inferenceRequest = async (url, init) => {
    const body = JSON.parse(init.body);
    const isPatrol = body.messages[1].content.startsWith("# Patrol");
    const prompt = body.messages.at(-1).content;
    calls.requests.push({ url: String(url), body, signal: init.signal, authorization: init.headers.authorization });
    (isPatrol ? calls.patrols : calls.prompts).push(prompt);
    const scripted = isPatrol ? controls.runWatchdog : controls.runRouter;
    const result = scripted
      ? await scripted(prompt, { signal: init.signal, body })
      : { lastMessage: JSON.stringify(isPatrol ? controls.patrolVerdict : controls.verdict) };
    if (result instanceof Response) return result;
    return Response.json({
      usage: { prompt_tokens: 12, completion_tokens: 5 },
      choices: [{ message: { content: result.lastMessage }, finish_reason: "stop" }],
    });
  };
  const engine = new SuperagentEngine(store, {
    subscribe: (listener) => { controls.settingsChanged = listener; }, read: async () => ({ status: "ready", values }),
  }, inferenceRequest);
  engine.paseo = paseo;
  engine.workingDirProbe = {
    isDirectory: async () => true,
    isFile: async (path) => controls.instructionFiles.some((name) => path === `/mock/repo/${name}`),
    isGitWorkTree: async () => controls.isGit,
  };
  engine.primed = true;
  engine.scheduleEval = (id) => { calls.evals.push(id); };
  t.after(() => engine.stop());
  return { engine, store, state, calls, controls, finishes, ref, values, paseo, inferenceRequest, ticket: state.tickets[0], daemonWorkspaces };
}

function markImThread(thread, origin = { channel: "feishu", accountId: "bot", chatId: "shared-chat" }, day = imDay(new Date())) {
  const key = imConversationKey(origin);
  Object.assign(thread, { imDay: day, imConversationKey: key, key: dailyImThreadKey(key, day) });
  return thread;
}

function markSameChatDays(first, second) {
  markImThread(first, undefined, "2026-11-12");
  markImThread(second, undefined, "2026-11-13");
}

function pendingTrigger(state) {
  state.triggers.push({
    id: "trigger", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "stop", status: "pending", context: false, receivedAt: oldTime,
  });
}

async function evaluateRouter(f, text = "new event") {
  f.state.triggers.push({
    id: `event-${f.state.triggers.length}`, threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text, status: "pending", context: false, receivedAt: new Date().toISOString(),
  });
  await f.engine.runEval("thread");
  return f.calls.prompts.at(-1);
}

const toolRequest = { id: "permission-shell", provider: "codex", name: "shell", kind: "tool", input: { command: "git status" } };
const questionRequest = {
  id: "permission-question", provider: "codex", name: "request_user_input", kind: "question",
  input: { questions: [{ header: "Color", question: "Which color?", options: [{ label: "Blue" }, { label: "Green" }] }] },
};

const toolCode = approvalCode("ticket", toolRequest.id);

const receiptOrigin = { channel: "feishu", accountId: "receipt-bot", chatId: "receipt-chat", senderId: "receipt-user", messageId: "receipt-message" };

test("concurrent IM retries deliver once and return the original receipt before quotes or thread reopening", async t => {
  const f = fixture(t);
  markImThread(f.state.threads[0], receiptOrigin);
  const input = { task: "one delivery", origin: receiptOrigin };
  const results = await Promise.all(Array.from({ length: 8 }, () => f.engine.dispatch(input)));
  assert.equal(f.calls.sends.length, 1);
  assert.equal(f.state.triggers.length, 1);
  assert.equal(f.state.imReceipts.length, 1);
  assert.match(f.state.imReceipts[0].key, /^[a-f0-9]{64}$/);
  assert.equal(f.state.imReceipts[0].key, createHash("sha256").update(JSON.stringify([
    receiptOrigin.channel, receiptOrigin.accountId, receiptOrigin.chatId, receiptOrigin.messageId,
  ])).digest("hex"));
  assert.equal(results[0].directDelivered, true);
  for (const result of results.slice(1)) assert.deepEqual(result, {
    threadId: results[0].threadId, triggerId: results[0].triggerId, directDelivered: false, note: "duplicate",
  });
  f.state.threads[0].state = "closed";
  f.engine.resolveQuoted = () => assert.fail("duplicates must not resolve quotes");
  const duplicate = await f.engine.dispatch({ ...input, replyTo: ["synthetic-quote"] });
  assert.equal(duplicate.note, "duplicate");
  assert.equal(f.state.threads[0].state, "closed");
});

test("IM receipts scope ordinary messages by channel, account, chat and message, but not sender or text", async t => {
  const f = fixture(t);
  const first = await f.engine.dispatch({ task: "first", origin: receiptOrigin });
  const duplicate = await f.engine.dispatch({ task: "changed text", origin: { ...receiptOrigin, senderId: "another-user" } });
  assert.equal(duplicate.triggerId, first.triggerId);
  for (const change of [{ channel: "qq" }, { accountId: "another-bot" }, { chatId: "another-chat" }, { messageId: "another-message" }]) {
    assert.notEqual((await f.engine.dispatch({ task: "distinct", origin: { ...receiptOrigin, ...change } })).triggerId, first.triggerId);
  }
  const absentAccount = { ...receiptOrigin, accountId: undefined };
  const noAccount = await f.engine.dispatch({ task: "no account", origin: absentAccount });
  assert.equal((await f.engine.dispatch({ task: "empty account", origin: { ...absentAccount, accountId: "" } })).triggerId, noAccount.triggerId);
  for (const messageId of [undefined, null, "", "   "]) {
    const input = { task: "no stable id", origin: { ...receiptOrigin, messageId } };
    const one = await f.engine.dispatch(input), two = await f.engine.dispatch(input);
    assert.notEqual(one.triggerId, two.triggerId);
  }
  assert.equal(f.state.imReceipts.length, 6);
});

test("filtered and normal IM dispatch share admission and suppress command replays", async t => {
  const f = fixture(t);
  const input = { task: "/approve abcdef", origin: receiptOrigin };
  await Promise.all([f.engine.dispatchFiltered(input, "not addressed"), f.engine.dispatch(input)]);
  assert.equal(f.state.triggers.length, 1);
  assert.equal(f.state.triggers[0].status, "filtered");
  assert.equal(f.state.decisions.length, 0);
  const normal = { ...input, origin: { ...receiptOrigin, messageId: "normal-command" } };
  const first = await f.engine.dispatch(normal);
  const decisions = f.state.decisions.length;
  assert.equal(decisions, 1);
  const duplicate = await f.engine.dispatch(normal);
  await f.engine.dispatchFiltered(normal, "reclassified");
  assert.equal(duplicate.triggerId, first.triggerId);
  assert.equal(duplicate.note, "duplicate");
  assert.equal(f.state.decisions.length, decisions);
  assert.equal(f.state.triggers.length, 2);
});

test("IM approval and answer commands do not repeat human responses or acknowledgement replies", async t => {
  for (const request of [toolRequest, questionRequest]) {
    const f = fixture(t);
    markImThread(f.state.threads[0], receiptOrigin);
    f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "synthetic", kind: "feishu", sender: "user",
      text: "task", origin: { ...receiptOrigin, messageId: "original-message" }, status: "delivered", receivedAt: oldTime });
    f.engine.setReplySink({ send: async () => "notice-message" });
    f.controls.pendingPermissions.set("worker", [request]);
    await f.engine.syncWorkerPermissions("worker");
    await until(() => f.state.imDeliveries[0]?.status === "sent");
    const task = request.kind === "question" ? `/answer ${approvalCode("ticket", request.id)} 2` : `/approve ${toolCode}`;
    const input = { task, origin: receiptOrigin };
    const first = await f.engine.dispatch(input), decisions = f.state.decisions.length;
    const retry = await f.engine.dispatch(input);
    assert.equal(retry.triggerId, first.triggerId);
    assert.equal(retry.note, "duplicate");
    assert.equal(f.calls.permissionResponses.length, 1);
    assert.equal(f.state.decisions.length, decisions);
  }
});

test("IM cards distinguish ordinary messages, operators and submitted content with stable object ordering", async t => {
  const f = fixture(t);
  const card = { deliveryId: "synthetic-card", behavior: "answer", fields: { q1: "Blue", q2: "notes" }, selections: { q1: ["1"] } };
  const first = await f.engine.dispatch({ task: "card", origin: receiptOrigin, imCardSubmission: card });
  const decisions = f.state.decisions.length;
  const retry = await f.engine.dispatch({ task: "card retry", origin: receiptOrigin, imCardSubmission: {
    selections: { q1: ["1"] }, fields: { q2: "notes", q1: "Blue" }, behavior: "answer", deliveryId: "synthetic-card",
  } });
  assert.equal(retry.triggerId, first.triggerId);
  assert.equal(f.state.decisions.length, decisions);
  const ordinary = await f.engine.dispatch({ task: "ordinary", origin: receiptOrigin });
  const otherOperator = await f.engine.dispatch({ task: "card", origin: { ...receiptOrigin, senderId: "another-operator" }, imCardSubmission: card });
  const otherAction = await f.engine.dispatch({ task: "card", origin: receiptOrigin, imCardSubmission: { ...card, behavior: "deny" } });
  const otherAnswer = await f.engine.dispatch({ task: "card", origin: receiptOrigin, imCardSubmission: { ...card, fields: { q1: "Green", q2: "notes" } } });
  assert.equal(new Set([first, ordinary, otherOperator, otherAction, otherAnswer].map(result => result.triggerId)).size, 5);
});

test("failed IM admission rolls back its thread and receipt without losing concurrent unrelated updates", async t => {
  for (const existing of [false, true]) {
    const f = fixture(t);
    if (existing) {
      markImThread(f.state.threads[0], receiptOrigin);
      f.state.threads[0].state = "closed";
    }
    const before = structuredClone(f.state.threads);
    f.store.durableUpdate = async () => { throw new Error("synthetic write failure"); };
    await assert.rejects(f.engine.dispatch({ task: "retry me", origin: receiptOrigin }), /synthetic write failure/);
    assert.deepEqual(f.state.threads, before);
    assert.deepEqual(f.state.imReceipts, []);
    assert.deepEqual(f.state.triggers, []);
    assert.deepEqual(f.calls.sends, []);
    assert.deepEqual(f.calls.evals, []);
    f.store.durableUpdate = async mutate => { mutate(f.state); return f.state; };
    const retried = await f.engine.dispatch({ task: "retry me", origin: receiptOrigin });
    assert.notEqual(retried.note, "duplicate");
    assert.equal(f.state.imReceipts.length, 1);
  }
});

test("failed filtered admission restores its bounded history and leaves a concurrent thread change intact", async t => {
  const f = fixture(t);
  markImThread(f.state.threads[0], receiptOrigin);
  for (let i = 0; i < 30; i++) f.state.triggers.push({
    id: `synthetic-filtered-${i}`, threadId: "thread", threadKey: f.state.threads[0].key, kind: "feishu", sender: "user",
    text: "filtered history", status: "filtered", receivedAt: oldTime,
  });
  const originalIds = f.state.triggers.map(trigger => trigger.id);
  f.store.durableUpdate = async () => { throw new Error("synthetic filtered write failure"); };
  const input = { task: "filtered retry", origin: receiptOrigin };
  await assert.rejects(f.engine.dispatchFiltered(input, "not addressed"), /synthetic filtered write failure/);
  assert.deepEqual(f.state.triggers.map(trigger => trigger.id).sort(), originalIds.sort());
  assert.deepEqual(f.state.imReceipts, []);
  assert.equal(f.state.threads[0].summary, null);
  f.store.durableUpdate = async mutate => { mutate(f.state); return f.state; };
  await f.engine.dispatchFiltered(input, "not addressed");
  assert.equal(f.state.triggers.length, 30);
  assert.equal((await f.engine.dispatch(input)).note, "duplicate");
});

test("IM Worker permissions and questions each produce one durable notification", async t => {
  const f = fixture(t);
  const origin = { channel: "qq", chatId: "chat", senderId: "user" };
  markImThread(f.state.threads[0], origin);
  f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user", text: "original task", origin, status: "delivered", receivedAt: oldTime });
  const sent = [];
  f.engine.setReplySink({ send: async (target, text) => { sent.push({ target, text }); } });
  f.controls.pendingPermissions.set("worker", [toolRequest, questionRequest]);
  await Promise.all([f.engine.syncWorkerPermissions("worker"), f.engine.syncWorkerPermissions("worker")]);
  assert.deepEqual(f.ticket.pendingRequests, [toolRequest, questionRequest]);
  assert.equal(f.state.triggers.some(trigger => trigger.workerRequest), false);
  const notices = f.state.decisions.filter(decision => decision.outcome === "reply" && decision.ticketId === "ticket");
  assert.equal(notices.length, 2);
  assert.match(notices[0].reply, /git status/);
  assert.match(notices[0].reply, new RegExp(`/approve ${toolCode}`));
  assert.match(notices[0].reply, /Router cannot approve/);
  await until(() => sent.length === 2);
  assert.deepEqual(sent[0].target, origin);
  assert.match(sent[0].text, new RegExp(`/deny ${toolCode}`));
  assert.match(sent[1].text, /Which color\?[\s\S]*Green[\s\S]*\/answer/);
  assert.deepEqual(f.calls.evals, []);
});

test("IM answer codes and quoted replies target the exact waiting Worker in the originating chat", async t => {
  for (const quoted of [false, true]) {
    const f = fixture(t);
    const origin = { channel: "qq", accountId: "bot", chatId: "chat", senderId: "user" };
    markImThread(f.state.threads[0], origin);
    f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "qq", sender: "user",
      text: "task", origin, status: "delivered", receivedAt: oldTime });
    f.engine.setReplySink({ send: async () => "question-message" });
    f.controls.pendingPermissions.set("worker", [questionRequest]);
    await f.engine.syncWorkerPermissions("worker");
    await until(() => f.state.imDeliveries[0]?.status === "sent");
    const command = `/answer ${approvalCode("ticket", questionRequest.id)}`;
    await f.engine.dispatch({ origin: { ...origin, accountId: "different-bot" }, task: `${command} 2` });
    await f.engine.dispatch({ origin, task: `${command} 99` });
    assert.deepEqual(f.calls.permissionResponses, []);
    await f.engine.dispatch(quoted ? { origin, replyTo: ["question-message"], task: "2" } : { origin, task: `${command} 2` });
    assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: questionRequest.id,
      response: { behavior: "allow", updatedInput: { ...questionRequest.input, answers: { Color: "Green" } } } }]);
    assert.deepEqual(f.calls.evals, []);
  }
});

test("IM card callbacks are checked against the persisted delivery and cannot authorize a different chat", async t => {
  const f = fixture(t);
  const origin = { channel: "wecom", accountId: "bot", chatId: "chat", senderId: "user" };
  markImThread(f.state.threads[0], origin);
  f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "wecom", sender: "user",
    text: "task", origin, status: "delivered", receivedAt: oldTime });
  const messages = [], cards = [];
  f.engine.setReplySink({ send: async (_origin, text) => { messages.push(text); },
    sendRequestCard: async (recipient, card) => { cards.push({ recipient, card }); return null; } });
  f.controls.pendingPermissions.set("worker", [toolRequest, questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await until(() => f.state.imDeliveries.length === 2 && f.state.imDeliveries.every(delivery => delivery.status === "sent"));
  assert.equal(cards.length, 2);
  assert.equal(messages.length, 0);
  const permission = { deliveryId: cards[0].card.deliveryId, behavior: "allow" };
  await f.engine.dispatch({ origin: { ...origin, chatId: "different" }, task: "card submission", imCardSubmission: permission });
  await f.engine.dispatch({ origin, context: true, task: "card submission", imCardSubmission: permission });
  assert.deepEqual(f.calls.permissionResponses, []);
  await Promise.all([1, 2].map(() => f.engine.dispatch({ origin, task: "card submission", imCardSubmission: permission })));
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
  await f.engine.dispatch({ origin, task: "card submission", imCardSubmission: {
    deliveryId: cards[1].card.deliveryId, behavior: "answer", selections: { q1: ["1"] },
  } });
  assert.equal(f.calls.permissionResponses[1]?.response.updatedInput.answers.Color, "Blue");
  assert.deepEqual(f.ticket.pendingRequests, []);
});

test("a permission wait releases its watcher and the human's approval reattaches it", async t => {
  const f = fixture(t);
  f.engine.watchTicket("ticket");
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  f.finishes[0].resolve({ status: "permission" });
  await until(() => f.ticket.pendingRequests?.length === 1);
  assert.equal(f.engine.watchedTickets.has("ticket"), false);
  assert.equal(f.ticket.status, "running");
  const result = await f.engine.dispatch({ threadId: "thread", task: `/approve ${toolCode.toUpperCase()}` });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
  assert.equal(f.calls.sends.length, 0);
  assert.equal(f.state.pendingActions.length, 0);
  assert.deepEqual(f.calls.evals, [], "the Router is not involved in the approval");
  const command = f.state.triggers.find(trigger => trigger.id === result.triggerId);
  assert.equal(command.status, "delivered");
  assert.match(command.note, /approved request permission-shell/);
  assert.match(f.state.decisions.at(-1).reply, /Approved once for Worker "test": shell/);
  assert.equal(f.calls.watches.length, 2);
  f.finishes[1].resolve({ status: "idle" });
  await until(() => f.state.triggers.some(trigger => trigger.kind === "report"));
  assert.equal(f.ticket.report, "work completed");
});

test("permission cards answer only the selected request and wait for Paseo to confirm it", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest, questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  const handle = createRespondToPermissionHandler(f.engine);
  const input = { threadId: "thread", ticketId: "ticket", agentId: "worker", requestId: toolRequest.id, behavior: "deny" };
  const apply = f.controls.respond;
  f.controls.respond = async () => {};

  const response = handle(input);
  await until(() => f.calls.permissionResponses.length === 1);
  assert.deepEqual(f.calls.permissionResponses[0], {
    id: "worker", requestId: toolRequest.id, response: { behavior: "deny", message: "Denied by the human" },
  });
  assert.equal(f.state.decisions.some(d => d.reply?.includes("Denied for Worker")), false);
  assert.equal((await handle({ ...input, behavior: "allow" })).ok, false, "the first response is still in flight");
  await apply("worker", { requestId: toolRequest.id });
  await f.engine.workerPermissionResolved("worker", { requestId: toolRequest.id, resolution: { behavior: "deny" } });
  assert.deepEqual(await response, { ok: true, error: null });
  assert.deepEqual(f.ticket.pendingRequests, [questionRequest]);
  assert.match(f.state.decisions.at(-1).reply, /Denied for Worker/);
  assert.equal((await handle(input)).ok, false, "a stale card cannot answer again");
  assert.equal(f.calls.permissionResponses.length, 1);
});

test("the permission card RPC rejects unrelated sessions, questions and ambiguous provider options", async t => {
  const f = fixture(t);
  const persistent = { ...toolRequest, id: "persistent", metadata: { options: [
    { optionId: "remember", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" },
  ] } };
  f.controls.pendingPermissions.set("worker", [toolRequest, questionRequest, persistent]);
  await f.engine.syncWorkerPermissions("worker");
  const handle = createRespondToPermissionHandler(f.engine);
  const input = { threadId: "thread", ticketId: "ticket", agentId: "worker", requestId: toolRequest.id, behavior: "allow" };
  assert.equal(superagentRespondToPermissionRpc.input.safeParse({ ...input, selectedActionId: "remember" }).success, false);
  assert.equal((await handle({ ...input, threadId: "another-thread" })).ok, false);
  assert.equal((await handle({ ...input, agentId: "old-worker" })).ok, false);
  assert.equal((await handle({ ...input, requestId: questionRequest.id })).ok, false);
  assert.equal((await handle({ ...input, requestId: persistent.id })).ok, false);
  assert.deepEqual(f.calls.permissionResponses, []);
  assert.deepEqual(await handle(input), { ok: true, error: null });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
});

test("the question card sends validated answers in Paseo format without answering another permission", async t => {
  const f = fixture(t);
  const question = { ...questionRequest, input: { questions: [
    { ...questionRequest.input.questions[0], multiSelect: true, allowOther: true },
    { header: "Notes", question: "Anything else?", options: [], allowEmpty: true },
  ], providerField: "preserved" } };
  f.controls.pendingPermissions.set("worker", [toolRequest, question]);
  await f.engine.syncWorkerPermissions("worker");
  const handle = createRespondToPermissionHandler(f.engine);
  const input = {
    threadId: "thread", ticketId: "ticket", agentId: "worker", requestId: question.id, behavior: "answer",
    answers: [{ header: "Color", selections: ["Blue", "Green"], text: " Violet " }, { header: "Notes", selections: [], text: "" }],
  };
  assert.equal(superagentRespondToPermissionRpc.input.safeParse(input).success, true);
  assert.equal((await handle({ ...input, requestId: toolRequest.id })).ok, false);
  assert.equal((await handle({ ...input, answers: input.answers.slice(0, 1) })).ok, false);
  assert.equal((await handle({ ...input, answers: [{ ...input.answers[0], selections: ["missing"] }, input.answers[1]] })).ok, false);
  assert.deepEqual(f.calls.permissionResponses, []);
  assert.deepEqual(await handle(input), { ok: true, error: null });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: question.id, response: {
    behavior: "allow", updatedInput: { ...question.input, answers: { Color: "Blue, Green, Violet", Notes: "" } },
  } }]);
  assert.deepEqual(f.ticket.pendingRequests, [toolRequest]);
  assert.match(f.state.decisions.at(-1).reply, /Answer sent to Worker/);
  assert.equal((await handle(input)).ok, false);
});

test("a different answer resolved in the native session is not credited to a card submission", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.respond = async () => {};
  const handle = createRespondToPermissionHandler(f.engine);
  const reply = handle({ threadId: "thread", ticketId: "ticket", agentId: "worker", requestId: questionRequest.id,
    behavior: "answer", answers: [{ header: "Color", selections: ["Blue"], text: "" }] });
  await until(() => f.calls.permissionResponses.length === 1);
  f.controls.pendingPermissions.set("worker", []);
  await f.engine.workerPermissionResolved("worker", { requestId: questionRequest.id,
    resolution: { behavior: "allow", updatedInput: { answers: { Color: "Green" } } } });
  assert.equal((await reply).ok, false);
  assert.equal(f.state.decisions.some(d => d.reply?.includes("Answer sent to Worker")), false);
});

test("the Router can never approve a permission request; the engine asks the human instead", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.verdict = { actions: [
    { action: "respond", ticketId: "ticket", requestId: toolRequest.id, response: { behavior: "allow" } },
    { action: "reply", reply: "Approved." },
  ] };
  const prompt = await evaluateRouter(f, "yes, go ahead");
  assert.match(prompt, new RegExp(`requestId permission-shell kind=tool: human approval only — /approve ${toolCode}`));
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.pendingActions.length, 0);
  assert.deepEqual(f.ticket.pendingRequests, [toolRequest]);
  const blocked = f.state.decisions.find(decision => /blocked Router approval/.test(decision.rationale ?? ""));
  assert.equal(blocked.outcome, "reply");
  assert.match(blocked.reply, new RegExp(`/approve ${toolCode}`));
});

test("a persisted Router approval from before the policy is dropped and the human is asked", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  f.state.pendingActions.push({ id: "respond-old", threadId: "thread", decisionId: "old", kind: "respond", ticketId: "ticket",
    workerAgentId: "worker", requestId: toolRequest.id, response: { behavior: "allow" }, attempts: 0, createdAt: oldTime });
  await f.engine.runPendingAction("respond-old");
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.pendingActions.length, 0);
  assert.equal(f.ticket.pendingRequests.length, 1);
  assert.match(f.state.decisions.at(-1).reply, new RegExp(`/approve ${toolCode}`));
});

test("/deny sends the human's reason to the exact request", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await f.engine.dispatch({ threadId: "thread", task: `/deny ${toolCode} not on main` });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "deny", message: "not on main" } }]);
  assert.match(f.state.decisions.at(-1).reply, /Denied for Worker "test": shell/);
});

test("approval commands need a matching code and never come from agents", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await f.engine.dispatch({ threadId: "thread", task: "/approve" });
  assert.match(f.state.decisions.at(-1).reply, new RegExp(`Send /approve <code>[\\s\\S]*${toolCode} \\(test: tool · shell\\)`));
  await f.engine.dispatch({ threadId: "thread", task: "/approve abcdef" });
  assert.match(f.state.decisions.at(-1).reply, /No request waiting for your approval has the code abcdef/);
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.deepEqual(f.calls.evals, []);
  // agent 委派(superagent_dispatch)里的命令只是普通消息:交 Router,Router 也批不了。
  const delegated = await f.engine.dispatch({ threadId: "thread", task: `/approve ${toolCode}`, kind: "agent", sender: "agent:other" });
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.triggers.find(trigger => trigger.id === delegated.triggerId).status, "pending");
  assert.deepEqual(f.calls.evals, ["thread"]);
});

test("IM approvals only resolve requests announced in the same chat and ignore overheard messages", async t => {
  const f = fixture(t);
  const origin = { channel: "feishu", chatId: "chat", senderId: "user" };
  f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "feishu", sender: "user", text: "original task", origin, status: "delivered", receivedAt: oldTime });
  Object.assign(f.state.threads[0], { imDay: imDay(new Date()), imConversationKey: imConversationKey(origin) });
  f.engine.setReplySink({ send: async () => {} });
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await until(() => f.state.imDeliveries[0]?.status === "sent");
  const otherChat = { ...origin, chatId: "other-chat" };
  await f.engine.dispatch({ task: `/approve ${toolCode}`, origin: otherChat });
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.match(f.state.decisions.at(-1).reply, /No request waiting/);
  const overheard = await f.engine.dispatch({ task: `/approve ${toolCode}`, origin, context: true });
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.triggers.find(trigger => trigger.id === overheard.triggerId).status, "pending");
  await f.engine.dispatch({ task: `@bot /approve ${toolCode}`, origin });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
});

test("IM permission commands and cards require a delivered request from the ticket's original thread", async t => {
  const f = fixture(t);
  const origin = { channel: "feishu", accountId: "bot", chatId: "original", senderId: "owner" };
  const follower = { ...origin, chatId: "follower", senderId: "other-user" };
  f.state.threads.push({ ...f.state.threads[0], id: "follower", key: "manual:follower" });
  f.ticket.follows = ["follower"];
  for (const [threadId, recipient] of [["thread", origin], ["follower", follower]]) {
    markImThread(f.state.threads.find(thread => thread.id === threadId), recipient);
    f.state.triggers.push({ id: `message-${threadId}`, threadId, threadKey: "manual:test", kind: "feishu", sender: recipient.senderId,
      text: "message", origin: recipient, status: "delivered", receivedAt: oldTime });
  }
  f.engine.setReplySink({ send: async (_origin, text) => {
    if (text.includes(`/approve ${toolCode}`)) throw new Error("delivery unavailable");
    return null;
  } });
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await until(() => f.state.imDeliveries[0]?.status === "failed");
  const [delivery] = f.state.imDeliveries;
  assert.deepEqual(f.state.imDeliveries.filter(item => item.workerRequest).map(item => item.origin), [origin]);
  await f.engine.dispatch({ task: `/approve ${toolCode}`, origin });
  assert.deepEqual(f.calls.permissionResponses, []);

  const legacyCard = { ...delivery, id: "legacy-follower-card", threadId: "follower", origin: follower,
    status: "sent", nextPart: delivery.parts.length };
  f.state.imDeliveries.push(legacyCard);
  await f.engine.dispatch({ task: `/approve ${toolCode}`, origin: follower });
  await f.engine.dispatch({ task: "card submission", origin: follower,
    imCardSubmission: { deliveryId: legacyCard.id, behavior: "allow" } });
  assert.deepEqual(f.calls.permissionResponses, []);

  f.engine.setReplySink({ send: async () => null });
  await f.engine.retryImDelivery(delivery.id);
  await f.engine.dispatch({ task: `/approve ${toolCode}`, origin: { ...origin, accountId: "other-bot" } });
  assert.deepEqual(f.calls.permissionResponses, []);
  await f.engine.dispatch({ task: `/approve ${toolCode}`, origin });
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
});

test("an approval that arrived before the engine started is executed by the engine, not the Router", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.state.triggers.push({ id: "queued", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: `/approve ${toolCode}`, status: "pending", context: false, note: "queued before the engine started", receivedAt: new Date().toISOString() });
  await f.engine.recover();
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response: { behavior: "allow" } }]);
  assert.equal(f.state.triggers.find(trigger => trigger.id === "queued").status, "delivered");
  assert.deepEqual(f.calls.evals, []);
});

test("an approval for a request that was already resolved does not answer anything", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.pendingPermissions.set("worker", []);
  await f.engine.dispatch({ threadId: "thread", task: `/approve ${toolCode}` });
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.match(f.state.decisions.at(-1).reply, /no longer pending/);
});

test("question clarification goes to IM and the human answer is filled through respond", async t => {
  const f = fixture(t);
  const origin = { channel: "qq", chatId: "chat", senderId: "user" };
  f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user", text: "original task", origin, status: "delivered", receivedAt: oldTime });
  Object.assign(f.state.threads[0], { imDay: imDay(new Date()), imConversationKey: imConversationKey(origin) });
  const sent = [];
  f.engine.setReplySink({ send: async (target, text) => { sent.push({ target, text }); } });
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.verdict = { actions: [{ action: "reply", reply: "请选择颜色：Blue 或 Green。" }] };
  await f.engine.runEval("thread");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].target, origin);
  assert.match(sent[0].text, /Blue/);
  const result = await f.engine.dispatch({ threadId: "thread", task: "Green", origin });
  assert.equal(result.directDelivered, false);
  assert.equal(f.calls.sends.length, 0, "no plain message clears the pending question");
  const response = { behavior: "allow", updatedInput: { answers: { Color: "Green" } } };
  f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: questionRequest.id, response }] };
  await f.engine.runEval("thread");
  assert.deepEqual(f.calls.permissionResponses[0].response, response);
  assert.match(f.calls.prompts.at(-1), /Pending Worker permissions\/questions[\s\S]*Which color/);
  assert.equal(f.ticket.pendingRequests.length, 0);
});

test("a pending question prevents reply fan-out to other Workers even when its hook was missed", async t => {
  const f = fixture(t);
  f.state.tickets.push({ ...f.ticket, id: "other-ticket", workerAgentId: "worker-b" });
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  const result = await f.engine.dispatch({ threadId: "thread", task: "Green" });
  assert.equal(result.directDelivered, false);
  assert.equal(f.calls.sends.length, 0);
  assert.equal(f.state.triggers.find(trigger => trigger.id === result.triggerId).status, "pending");
});

test("questions reach followed daily threads of the same chat with their own reply destinations", async t => {
  const f = fixture(t);
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "followed", key: "manual:followed" });
  markSameChatDays(...f.state.threads);
  f.ticket.follows = ["followed"];
  f.state.triggers.push({ id: "original", threadId: "followed", kind: "agent", replyToAgentId: "caller", status: "delivered", receivedAt: oldTime });
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  const trigger = f.state.triggers.find(trigger => trigger.workerRequest && trigger.threadId === "followed");
  assert.equal(trigger.replyToAgentId, "caller");
  const result = await f.engine.dispatch({ threadId: "followed", task: "Blue" });
  assert.equal(result.directDelivered, false);
  assert.equal(f.calls.sends.length, 0);
});

test("an idle session with a pending async question is neither completed nor timed out", async t => {
  const f = fixture(t);
  f.controls.sessionStatuses.set("worker", "idle");
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.reconcile();
  assert.equal(f.ticket.status, "running");
  assert.equal(f.ticket.report, null);
  assert.equal(f.state.triggers.filter(trigger => trigger.workerRequest).length, 1);
  f.controls.sessionStatuses.set("worker", "running");
  await f.engine.reconcile();
  assert.equal(f.ticket.attempts, 1, "waiting for a human does not exhaust runtime or retries");
  assert.equal(f.calls.sends.length, 0);
});

test("manual resolution removes stale notifications, resets the deadline, and resumes observation", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.pendingPermissions.set("worker", []);
  await f.engine.workerPermissionResolved("worker");
  assert.equal(f.ticket.pendingRequests.length, 0);
  assert.equal(f.state.triggers[0].status, "filtered");
  assert.ok(Date.parse(f.ticket.startedAt) > Date.parse(oldTime));
  assert.deepEqual(f.calls.watches, ["worker"]);
  f.finishes[0].resolve({ status: "idle" });
  await until(() => f.ticket.status === "waiting");
});

test("restart recovers pending requests and retries a durable question response without duplicates", async t => {
  let f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  const response = { behavior: "allow", updatedInput: { answers: { Color: "Blue" } } };
  f.controls.respond = async () => { throw new Error("connection lost"); };
  f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: questionRequest.id, response }] };
  await f.engine.runEval("thread");
  assert.equal(f.state.pendingActions.length, 1);
  assert.deepEqual(SuperagentStateSchema.parse(f.state).pendingActions[0].response, response);
  const saved = SuperagentStateSchema.parse(JSON.parse(JSON.stringify(f.state)));
  f = fixture(t);
  Object.assign(f.state, saved);
  f.ticket = f.state.tickets[0];
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  f.controls.respond = async () => { throw new Error("connection lost"); };
  const count = f.state.triggers.length;
  await f.engine.recover();
  await f.engine.actionChain;
  assert.equal(f.state.triggers.length, count, "restored requests are not announced again");
  f.controls.respond = async (id, { requestId }) => {
    f.controls.pendingPermissions.set(id, f.controls.pendingPermissions.get(id).filter(request => request.id !== requestId));
  };
  await f.engine.runPendingAction(f.state.pendingActions[0].id);
  assert.equal(f.state.pendingActions.length, 0);
  assert.equal(f.ticket.pendingRequests.length, 0);
});

test("exhausted permission responses return an error to the Router with the original IM destination", async t => {
  const f = fixture(t);
  const origin = { channel: "qq", chatId: "chat", senderId: "user" };
  f.state.triggers.push({ id: "original", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user", text: "original task", origin, status: "delivered", receivedAt: oldTime });
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.controls.respond = async () => { throw new Error("response rejected"); };
  f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: toolRequest.id, response: { behavior: "deny", message: "out of scope" } }] };
  await evaluateRouter(f, "no, do not run it");
  const actionId = f.state.pendingActions[0].id;
  await f.engine.runPendingAction(actionId);
  await f.engine.runPendingAction(actionId);
  assert.equal(f.calls.permissionResponses.length, 3);
  assert.equal(f.state.pendingActions.length, 0);
  const failure = f.state.triggers.find(trigger => trigger.sender === "engine");
  assert.match(failure.text, /response rejected/);
  assert.deepEqual(failure.origin, origin);
  assert.equal(f.ticket.pendingRequests.length, 1);
});

test("replaying an already answered response never answers a different request", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  f.state.pendingActions.push({ id: "respond-old", threadId: "thread", decisionId: "old", kind: "respond", ticketId: "ticket",
    workerAgentId: "worker", requestId: "already-answered", response: { behavior: "allow" }, attempts: 0, createdAt: oldTime });
  await f.engine.runPendingAction("respond-old");
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.pendingActions.length, 0);
  assert.equal(f.ticket.pendingRequests[0].id, questionRequest.id);
});

test("a persisted response is bound to the original Worker session", async t => {
  const f = fixture(t);
  f.state.pendingActions.push({ id: "respond-old", threadId: "thread", decisionId: "old", kind: "respond", ticketId: "ticket",
    workerAgentId: "retired-worker", requestId: toolRequest.id, response: { behavior: "allow" }, attempts: 0, createdAt: oldTime });
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.runPendingAction("respond-old");
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.state.pendingActions[0].attempts, 1);
});

test("steer cannot implicitly dismiss a pending request and allow needs an actual question answer", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  const result = await f.engine.applySteer("ticket", "continue", "steer");
  assert.equal(result.ok, false);
  assert.match(result.error, /use respond/);
  assert.equal(f.calls.sends.length, 0);
  f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: questionRequest.id, response: { behavior: "allow" } }] };
  await f.engine.runEval("thread");
  assert.equal(f.calls.permissionResponses.length, 0);
  assert.equal(f.ticket.pendingRequests.length, 1);
});

test("Worker session-control tool permissions stay automatic and do not notify the Router", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [{ ...toolRequest, name: "mcp__superagent__superagent_handback" }]);
  assert.equal(await f.engine.syncWorkerPermissions("worker"), false);
  assert.equal(f.state.triggers.length, 0);
});

test("a denied permission reaches the exact request and leaves other concurrent requests pending", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [toolRequest, questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  const response = { behavior: "deny", message: "Do not run this command" };
  f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: toolRequest.id, response }] };
  await f.engine.runEval("thread");
  assert.deepEqual(f.calls.permissionResponses, [{ id: "worker", requestId: toolRequest.id, response }]);
  assert.deepEqual(f.ticket.pendingRequests, [questionRequest]);
  assert.equal(f.calls.watches.length, 0, "one answered request does not spin on another pending request");
});

test("a malformed answer or selected action is held for correction without dismissing the request", async t => {
  for (const response of [
    { behavior: "allow", updatedInput: { answers: {} } },
    { behavior: "allow", updatedInput: { answers: { Color: " " } } },
    { behavior: "allow", updatedInput: { answers: { WrongHeader: "Blue" } } },
    { behavior: "allow", selectedActionId: "unknown", updatedInput: { answers: { Color: "Blue" } } },
  ]) {
    const f = fixture(t);
    f.controls.pendingPermissions.set("worker", [questionRequest]);
    await f.engine.syncWorkerPermissions("worker");
    f.controls.verdict = { actions: [{ action: "respond", ticketId: "ticket", requestId: questionRequest.id, response }] };
    await f.engine.runEval("thread");
    assert.equal(f.calls.permissionResponses.length, 0);
    assert.equal(f.ticket.pendingRequests.length, 1);
    assert.equal(f.state.pendingActions.length, 1);
  }
});

test("canceling a blocked Worker clears its pending input and cannot answer a future Worker", async t => {
  const f = fixture(t);
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  await f.engine.cancelTicket("ticket");
  assert.equal(f.ticket.pendingRequests.length, 0);
  assert.equal(f.state.triggers.find(trigger => trigger.workerRequest).status, "filtered");
  const result = await f.engine.dispatch({ threadId: "thread", task: "new task" });
  assert.equal(result.directDelivered, false);
  assert.equal(f.calls.permissionResponses.length, 0);
});

test("direct inference receives current configuration and temporary issues stay out of the system prompt", async (t) => {
  const f = fixture(t, "waiting");
  await evaluateRouter(f);
  assert.doesNotMatch(await evaluateRouter(f), /Superagent Router instructions/);
  f.controls.settingsChanged({ status: "ready", values: { ...f.values, routerInstructions: "报告先写结论。" } });
  assert.doesNotMatch(await evaluateRouter(f), /报告先写结论|Superagent Router instructions/);
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /报告先写结论/);
  const stableSystem = f.calls.requests.at(-1).body.messages[0].content;
  assert.doesNotMatch(await evaluateRouter(f), /报告先写结论|Superagent Router instructions/);
  f.controls.isGit = false;
  const unavailable = await evaluateRouter(f);
  assert.match(unavailable, /PROBLEM:/);
  assert.doesNotMatch(unavailable, /Superagent Router instructions/);
  f.controls.isGit = true;
  const ready = await evaluateRouter(f);
  assert.match(ready, /Worker environment: ready/);
  assert.doesNotMatch(ready, /PROBLEM:|Superagent Router instructions/);
  assert.equal(f.calls.requests.at(-1).body.messages[0].content, stableSystem);
});

test("inference uses only the API key configured in Superagent settings", async t => {
  const previous = process.env.SUPERAGENT_INFERENCE_API_KEY;
  process.env.SUPERAGENT_INFERENCE_API_KEY = "legacy-key";
  t.after(() => {
    if (previous === undefined) delete process.env.SUPERAGENT_INFERENCE_API_KEY;
    else process.env.SUPERAGENT_INFERENCE_API_KEY = previous;
  });
  const f = fixture(t, "waiting");
  await evaluateRouter(f);
  assert.equal(f.calls.requests.at(-1).authorization, undefined);
  f.controls.settingsChanged({ status: "ready", values: { ...f.values, inferenceApiKey: "plugin-key" } });
  await evaluateRouter(f);
  assert.equal(f.calls.requests.at(-1).authorization, "Bearer plugin-key");
  assert.doesNotMatch(JSON.stringify(f.calls.requests.at(-1).body), /plugin-key|legacy-key/);
});

test("configured reasoning effort is sent for the Router and omitted for the watchdog", async t => {
  const f = fixture(t);
  await evaluateRouter(f);
  assert.equal(Object.hasOwn(f.calls.requests.at(-1).body, "reasoning_effort"), false);
  f.controls.settingsChanged({ status: "ready", values: {
    ...f.values, routerReasoningEffort: "provider-specific", watchdogEnabled: true,
  } });
  await evaluateRouter(f);
  assert.equal(f.calls.requests.at(-1).body.reasoning_effort, "provider-specific");
  await f.engine.maybePatrol(true);
  const patrol = f.calls.requests.at(-1).body;
  assert.match(patrol.messages[1].content, /^# Patrol /);
  assert.equal(Object.hasOwn(patrol, "reasoning_effort"), false);
});

test("a new thread gets recovery context without resending the Router protocol", async (t) => {
  const f = fixture(t, "waiting");
  await evaluateRouter(f);
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thread-other", key: "manual:other", summary: "Other thread summary" });
  f.state.triggers.push({ ...f.state.triggers[0], id: "other-event", threadId: "thread-other", status: "pending", text: "Other thread request" });
  await f.engine.runEval("thread-other");
  const prompt = f.calls.prompts.at(-1);
  assert.match(prompt, /# Thread: thread-other/);
  assert.match(prompt, /Other thread summary/);
  assert.doesNotMatch(prompt, /Superagent Router instructions/);
});

test("direct context is bounded and older omitted messages do not leak into later evaluations", async (t) => {
  const f = fixture(t, "waiting");
  await evaluateRouter(f);
  for (let i = 0; i < 12; i++) f.state.triggers.push({ ...f.state.triggers[0], id: `direct-${i}`, status: "delivered",
    text: `context-${i}: ${"x".repeat(2000)}`, receivedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z` });
  const prompt = await evaluateRouter(f);
  assert.equal(prompt.match(/id: direct-/g).length, 8);
  assert.doesNotMatch(prompt, /context-0:/);
  assert.match(prompt, /context-11:/);
  const next = await evaluateRouter(f);
  assert.doesNotMatch(next, /context-0:/);
  assert.match(next, /context-11:/);
  assert.equal(next.match(/id: direct-/g).length, 8);
});

test("IM sends the complete long reply sequentially and persists each acknowledged part", async (t) => {
  const f = fixture(t, "waiting");
  f.values.imReplyMaxChars = 100;
  pendingTrigger(f.state);
  const origin = { channel: "dingtalk", chatId: "chat", senderId: "user", replyRef: "private-webhook" };
  f.state.triggers[0].origin = origin;
  markImThread(f.state.threads[0], origin);
  const text = "完整结果👩🏽‍💻\n\n".repeat(250);
  f.controls.verdict = { actions: [{ action: "reply", reply: text }, { action: "stop" }] };
  const sent = [];
  f.engine.setReplySink({ send: async (target, part) => {
    const delivery = f.state.imDeliveries[0];
    assert.deepEqual(target, origin);
    assert.equal(delivery.nextPart, sent.length, "progress advances only after the send resolves");
    assert.equal(delivery.parts[sent.length], part, "all parts are already durable before sending");
    sent.push(part);
  } });
  await f.engine.runEval("thread");
  assert.deepEqual(sent, splitImReply(text, 100));
  assert.equal(f.state.imDeliveries[0].status, "sent");
  assert.equal(f.state.imDeliveries[0].nextPart, sent.length);
  assert.equal(f.state.decisions[0].reply, text);
  assert.equal(f.state.threads[0].state, "closed");
  const snapshot = f.engine.snapshot();
  assert.equal(snapshot.imDeliveries[0].totalParts, sent.length);
  assert.equal(snapshot.imDeliveries[0].status, "sent");
  assert.match(snapshot.imDeliveries[0].preview, /^完整结果👩🏽‍💻 完整结果/, "the card names the reply itself, not the thread");
  assert.doesNotMatch(JSON.stringify(snapshot.imDeliveries), /private-webhook|origin|parts"/);
});

test("a failed IM part pauses delivery and manual retry resumes without repeating acknowledged parts", async (t) => {
  const f = fixture(t, "waiting");
  f.values.imReplyMaxChars = 100;
  pendingTrigger(f.state);
  f.state.triggers[0].origin = { channel: "qq", chatId: "g:1", senderId: "user" };
  markImThread(f.state.threads[0], f.state.triggers[0].origin);
  const text = "long reply ".repeat(60);
  f.controls.verdict = { actions: [{ action: "reply", reply: text }] };
  const expected = splitImReply(text, 100);
  const sent = [];
  let fail = true;
  f.engine.setReplySink({ send: async (_target, part) => {
    if (sent.length === 1 && fail) throw new Error("channel refused");
    sent.push(part);
  } });
  await f.engine.runEval("thread");
  const delivery = f.state.imDeliveries[0];
  assert.deepEqual(sent, [expected[0]]);
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.nextPart, 1);
  await f.engine.reconcile();
  assert.deepEqual(sent, [expected[0]], "failed deliveries require explicit retry");
  fail = false;
  await f.engine.retryImDelivery(delivery.id);
  assert.deepEqual(sent, expected);
  assert.equal(delivery.status, "sent");
  await assert.rejects(f.engine.retryImDelivery(delivery.id), /Only replies that failed to send/);
});

test("a restored pending IM delivery resumes at its durable offset and concurrent drains do not duplicate it", async (t) => {
  const f = fixture(t, "waiting");
  const delivery = { id: "saved-delivery", threadId: "thread", origin: { channel: "qq", chatId: "g:1", senderId: "user" },
    parts: ["[1/3] one", "[2/3] two", "[3/3] three"], nextPart: 1, status: "pending", createdAt: oldTime, updatedAt: oldTime };
  markImThread(f.state.threads[0], delivery.origin);
  const restored = SuperagentStateSchema.parse({ ...f.state, imDeliveries: [delivery] });
  f.state.imDeliveries = restored.imDeliveries;
  const entered = deferred();
  const finish = deferred();
  const sent = [];
  f.engine.setReplySink({ send: async (_target, part) => {
    sent.push(part);
    if (sent.length === 1) { entered.resolve(); await finish.promise; }
  } });
  await f.engine.reconcile();
  await entered.promise;
  const duplicate = f.engine.sendImDelivery(delivery.id);
  finish.resolve();
  await duplicate;
  assert.deepEqual(sent, delivery.parts.slice(1));
  assert.equal(f.state.imDeliveries[0].status, "sent");
});

test("an unavailable IM sink retains the answer for later retry", async (t) => {
  const f = fixture(t, "waiting");
  pendingTrigger(f.state);
  f.state.triggers[0].origin = { channel: "qq", chatId: "g:1", senderId: "user" };
  markImThread(f.state.threads[0], f.state.triggers[0].origin);
  await f.engine.runEval("thread");
  assert.equal(f.state.imDeliveries[0].status, "failed");
  assert.equal(f.state.imDeliveries[0].nextPart, 0);
});

test("IM recovery sends nothing while the durable outbox cannot be written", async (t) => {
  const f = fixture(t, "waiting");
  f.state.imDeliveries.push({ id: "unsaved", threadId: "thread", origin: { channel: "qq", chatId: "g:1", senderId: "user" },
    parts: ["answer"], nextPart: 0, status: "pending", createdAt: oldTime, updatedAt: oldTime });
  markImThread(f.state.threads[0], f.state.imDeliveries[0].origin);
  let sends = 0;
  f.engine.setReplySink({ send: async () => { sends++; } });
  f.engine.store.update = async () => { throw new Error("disk unavailable"); };
  await f.engine.sendImDelivery("unsaved");
  assert.equal(sends, 0);
  assert.equal(f.state.imDeliveries[0].nextPart, 0);
});

test("Router rules update in each inference system message and can be cleared", async (t) => {
  const f = fixture(t, "waiting");
  await setImmediate();
  for (const rules of ["中文汇报,列出验证情况。", "简洁答复,优先说明阻塞项。", ""]) {
    f.controls.settingsChanged({ status: "ready", values: { ...f.values, routerInstructions: rules } });
    pendingTrigger(f.state);
    await f.engine.runEval("thread");
    const prompt = f.calls.requests.at(-1).body.messages[0].content;
    if (rules) assert.ok(prompt.includes(rules));
    else assert.match(prompt, /No custom Router preferences are configured\. Use the built-in rules only/);
    f.state.triggers = [];
  }
  assert.equal(f.calls.prompts.length, 3);
  assert.equal(f.calls.requests.length, 3);
  assert.equal(f.calls.workerCreates.length, 0);
});

test("a waiting worker resumes tracking and produces a report for its follow-up", async (t) => {
  const f = fixture(t, "waiting");
  const origin = { channel: "dingtalk", chatId: "chat", senderId: "user", replyRef: "latest-webhook" };
  Object.assign(f.state.threads[0], { imDay: imDay(new Date()), imConversationKey: imConversationKey(origin) });
  const result = await f.engine.dispatch({ threadId: "thread", task: "follow-up", origin });
  assert.equal(result.directDelivered, true);
  assert.equal(f.ticket.status, "running");
  assert.ok(Date.parse(f.ticket.startedAt) > Date.parse(oldTime));
  assert.deepEqual(f.calls.watches, ["worker"]);
  f.finishes[0].resolve({ status: "idle" });
  await until(() => f.state.triggers.some((trigger) => trigger.kind === "report"));
  assert.equal(f.ticket.status, "waiting");
  assert.equal(f.ticket.report, "work completed");
  assert.deepEqual(f.state.triggers.find((trigger) => trigger.kind === "report").origin, origin);
});

test("steering an already running worker keeps its deadline and existing watcher", async (t) => {
  const f = fixture(t);
  f.engine.watchTicket("ticket");
  const result = await f.engine.dispatch({ threadId: "thread", task: "more context" });
  assert.equal(result.directDelivered, true);
  assert.equal(f.ticket.startedAt, oldTime);
  assert.deepEqual(f.calls.watches, ["worker"]);
  assert.equal(f.calls.sends[0].options.activeTurnBehavior, "steer");
});

test("chat tabs start from UI conversations, then restore exactly what the screen saved", async (t) => {
  const f = fixture(t);
  f.state.triggers.push({
    id: "first", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "hi", status: "evaluated", context: false, receivedAt: oldTime,
  });
  assert.deepEqual(f.engine.snapshot().chatTabs, { open: [], last: null, titles: {} }, "conversations idle for over a day are not reopened");
  f.state.threads[0].updatedAt = new Date().toISOString();
  assert.deepEqual(f.engine.snapshot().chatTabs, { open: ["thread"], last: "thread", titles: {} });
  await f.engine.saveChatTabs({ open: ["thread", "gone"], last: "gone", titles: {} });
  assert.deepEqual(f.state.kv.chatTabs, { open: ["thread"], last: null, titles: {} }, "unknown threads are not persisted");
  await f.engine.saveChatTabs({ open: [], last: null, titles: {} });
  assert.deepEqual(f.engine.snapshot().chatTabs, { open: [], last: null, titles: {} }, "closing every tab is not undone by the defaults");
  assert.deepEqual(SuperagentStateSchema.parse(JSON.parse(JSON.stringify(f.state))).kv.chatTabs, { open: [], last: null, titles: {} });
});

test("the snapshot identifies the evaluating thread and clears it when evaluation settles", async (t) => {
  const f = fixture(t);
  const finish = deferred();
  f.engine.runEval = () => finish.promise;
  f.engine.evalQueued.add("thread");
  const evaluation = f.engine.drainEvalQueue();
  assert.equal(f.engine.snapshot().engine.evalInFlight, true);
  assert.equal(f.engine.snapshot().engine.currentEvalThreadId, "thread");
  finish.resolve();
  await evaluation;
  assert.equal(f.engine.snapshot().engine.evalInFlight, false);
  assert.equal(f.engine.snapshot().engine.currentEvalThreadId, null);
});

test("reply then stop retains both the Router conclusion and full Worker report before archiving", async (t) => {
  const f = fixture(t);
  const report = `${"Verified output. ".repeat(400)}End of original report`;
  f.controls.timeline = async () => ({ entries: [{ seqStart: 1, item: { type: "assistant_message", text: report } }] });
  await f.engine.settleTicketRun("ticket", null);
  assert.equal(f.ticket.report, report);
  assert.equal(f.state.threads[0].latestResult.text, report);
  assert.ok(f.state.triggers.find((trigger) => trigger.kind === "report").text.length < report.length);
  f.controls.verdict = { actions: [{ action: "reply", reply: "The work is complete; outputs and checks are ready." }, { action: "stop", rationale: "done" }] };
  const archive = f.ref("worker").archive;
  f.ref("worker").archive = async () => {
    assert.equal(f.state.threads[0].latestResult.kind, "router_reply");
    assert.equal(f.ticket.report, report);
    await archive();
  };
  await f.engine.runEval("thread");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.equal(f.engine.snapshot().threads.length, 0);
  const closedThread = f.engine.snapshot({ includeClosed: true, threadId: "thread" }).threads[0];
  assert.equal(closedThread.latestResult.kind, "router_reply");
  assert.equal(closedThread.latestResult.text, "The work is complete; outputs and checks are ready.");
  assert.deepEqual(closedThread.latestResult.ticketIds, ["ticket"]);
  f.state.decisions = [];
  f.state.triggers = [];
  f.ref("worker").refresh = async () => null;
  assert.equal(f.engine.snapshot({ includeClosed: true, threadId: "thread" }).threads[0].latestResult.text, closedThread.latestResult.text);
  assert.equal(f.engine.snapshot({ includeClosed: true, threadId: "thread" }).tickets[0].report, report);
});

test("a stop without a Router reply still exposes the saved Worker report", async (t) => {
  const f = fixture(t);
  await f.engine.settleTicketRun("ticket", null);
  f.controls.verdict = { actions: [{ action: "stop", rationale: "done" }] };
  await f.engine.runEval("thread");
  const closedThread = f.engine.snapshot({ includeClosed: true, threadId: "thread" }).threads[0];
  assert.equal(closedThread.latestResult.kind, "worker_report");
  assert.equal(closedThread.latestResult.text, "work completed");
});

test("history includes closed threads without adding them to the live snapshot", (t) => {
  const f = fixture(t);
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "closed", key: "manual:closed", state: "closed" });
  f.state.tickets.push({ ...f.ticket, id: "old-ticket", threadId: "closed", status: "completed" });
  assert.deepEqual(f.engine.snapshot().threads.map((thread) => thread.id), ["thread"]);
  const history = f.engine.snapshot({ includeClosed: true });
  assert.equal(history.threads.length, 2);
  assert.equal(history.tickets.find((ticket) => ticket.id === "old-ticket").status, "completed");
  assert.equal(f.state.threads[1].state, "closed");
});

test("thread history keeps its message window even when other threads have newer activity", (t) => {
  const f = fixture(t);
  pendingTrigger(f.state);
  f.state.decisions.push({ id: "decision", threadId: "thread", triggerIds: ["trigger"], outcome: "reply", createdAt: oldTime });
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "busy", key: "manual:busy" });
  for (let index = 0; index < 125; index++) {
    f.state.triggers.push({ ...f.state.triggers[0], id: `other-${index}`, threadId: "busy", receivedAt: "2026-01-01T00:00:00Z" });
    f.state.decisions.push({ ...f.state.decisions[0], id: `other-${index}`, threadId: "busy", createdAt: "2026-01-01T00:00:00Z" });
  }
  assert.ok(!f.engine.snapshot().triggers.some((trigger) => trigger.id === "trigger"));
  const focused = f.engine.snapshot({ includeClosed: true, threadId: "thread" });
  assert.deepEqual(focused.threads.map((thread) => thread.id), ["thread"]);
  assert.deepEqual(focused.triggers.map((trigger) => trigger.id), ["trigger"]);
  assert.deepEqual(focused.decisions.map((decision) => decision.id), ["decision"]);
  assert.equal(f.engine.snapshot({ includeClosed: true, threadId: "missing" }).tickets.length, 0);
});

test("a failed direct send returns false and the Router evaluates the original message", async (t) => {
  const f = fixture(t, "waiting");
  f.controls.send = async () => { throw new Error("offline"); };
  const result = await f.engine.dispatch({ threadId: "thread", task: "preserve this message" });
  assert.equal(result.directDelivered, false);
  assert.equal(f.state.triggers[0].status, "pending");
  assert.match(f.state.triggers[0].note, /offline/);
  assert.equal(f.ticket.status, "waiting");
  assert.deepEqual(f.calls.evals, ["thread"]);
  await f.engine.runEval("thread");
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.state.triggers[0].text, "preserve this message");
  assert.equal(f.state.decisions[0].outcome, "reply");
});

test("a subscribed ticket without a worker falls back to Router evaluation", async (t) => {
  const f = fixture(t, "waiting");
  f.ticket.workerAgentId = null;
  const result = await f.engine.dispatch({ threadId: "thread", task: "follow-up" });
  assert.equal(result.directDelivered, false);
  assert.equal(f.state.triggers[0].status, "pending");
  assert.deepEqual(f.calls.evals, ["thread"]);
});

test("canceling during launch retires the late worker and workspace", async (t) => {
  const f = fixture(t, "pending");
  const created = deferred();
  f.controls.createAgent = () => created.promise;
  const launching = f.engine.startTicket("ticket");
  await until(() => f.calls.creates === 1);
  await f.engine.cancelTicket("ticket");
  created.resolve({ id: "late-worker" });
  await launching;
  assert.equal(f.ticket.status, "canceled");
  assert.deepEqual(f.calls.archives, ["late-worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["new-workspace"]);
  assert.deepEqual(f.calls.watches, []);
});

test("a canceled launch that fails does not retry or enqueue a failure report", async (t) => {
  const f = fixture(t, "pending");
  const created = deferred();
  f.controls.createAgent = () => created.promise;
  const launching = f.engine.startTicket("ticket");
  await until(() => f.calls.creates === 1);
  await f.engine.cancelTicket("ticket");
  created.reject(new Error("creation failed"));
  await launching;
  assert.equal(f.ticket.status, "canceled");
  assert.equal(f.calls.creates, 1);
  assert.deepEqual(f.state.triggers, []);
  assert.deepEqual(f.calls.workspaceArchives, ["new-workspace"]);
});

test("canceling during provider discovery prevents worker creation", async (t) => {
  const f = fixture(t, "pending");
  const provider = deferred();
  f.engine.resolveWorkerProvider = () => provider.promise;
  const launching = f.engine.startTicket("ticket");
  await setImmediate();
  await f.engine.cancelTicket("ticket");
  provider.resolve("codex/test");
  await launching;
  assert.equal(f.ticket.status, "canceled");
  assert.equal(f.calls.creates, 0);
});

for (const closer of ["closeThread", "Router stop"]) {
  test(`${closer} during launch retires the late worker and workspace`, async (t) => {
    const f = fixture(t, "pending", false);
    const created = deferred();
    f.controls.createAgent = () => created.promise;
    const launching = f.engine.startTicket("ticket");
    await until(() => f.calls.creates === 1);
    if (closer === "closeThread") {
      await f.engine.closeThread("thread");
    } else {
      pendingTrigger(f.state);
      f.controls.verdict = { decision: "stop" };
      await f.engine.runEval("thread");
    }
    created.resolve({ id: "late-worker" });
    await launching;
    assert.equal(f.ticket.status, "canceled");
    assert.equal(f.state.threads[0].state, "closed");
    assert.deepEqual(f.calls.archives, ["late-worker"]);
    assert.deepEqual(f.calls.workspaceArchives, ["new-workspace"]);
    assert.deepEqual(f.calls.watches, []);
  });
}

test("closing a thread retires unsubscribed workers", async (t) => {
  const f = fixture(t, "running", false);
  await f.engine.closeThread("thread");
  assert.equal(f.ticket.status, "canceled");
  assert.equal(f.state.threads[0].state, "closed");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
});

test("closing a thread also retires the leftover worker of a finished ticket", async (t) => {
  const f = fixture(t, "completed");
  await f.engine.closeThread("thread");
  assert.equal(f.ticket.status, "completed", "terminal statuses are not rewritten by closing");
  assert.equal(f.state.threads[0].state, "closed");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
});

test("canceling a finished ticket keeps its status and retires the leftover worker", async (t) => {
  const f = fixture(t, "completed");
  await f.engine.cancelTicket("ticket");
  assert.equal(f.ticket.status, "completed");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
});

test("canceling a failed ticket keeps its status and retires the leftover worker", async (t) => {
  const f = fixture(t, "failed");
  await f.engine.cancelTicket("ticket");
  assert.equal(f.ticket.status, "failed");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
});

test("terminal retry preserves the previous workspace and snapshot before relaunching", async (t) => {
  const f = fixture(t, "failed");
  Object.assign(f.ticket, { branchName: "old-branch", provider: "codex/old", report: "old report", lastError: "old error", attempts: 4 });
  await f.engine.retryTicket("ticket");
  await until(() => f.ticket.status === "running");
  assert.equal(f.ticket.workerAgentId, "new-worker");
  assert.equal(f.calls.creates, 1, "the relaunched worker gets a fresh workspace");
  assert.deepEqual(f.calls.archives, ["worker"], "the previous worker is archived, not orphaned");
  assert.deepEqual(f.calls.workspaceArchives, []);
  assert.deepEqual(f.ticket.attemptHistory, [{ attempt: 1, workerAgentId: "worker", workspaceId: "workspace", ownsWorkspace: true,
    branchName: "old-branch", status: "failed", startedAt: oldTime, finishedAt: oldTime, lastError: "old error", report: "old report", provider: "codex/old" }]);
  assert.equal(f.ticket.attempts, 1, "automatic continuation budget resets for the new Worker, not the history count");
  assert.equal(f.ticket.report, null);
  assert.equal(f.ticket.lastError, null);
  assert.equal(f.ticket.attemptHistory[0].report, "old report");
  f.ticket.status = "completed";
  f.controls.createAgent = async () => ({ id: "third-worker" });
  await f.engine.retryTicket("ticket");
  assert.equal(f.ticket.attemptHistory.length, 2);
  assert.equal(f.ticket.attemptHistory[1].workerAgentId, "new-worker");
  assert.equal(f.ticket.attemptHistory[1].attempt, 2);
  assert.equal(f.calls.creates, 2, "each retry gets a fresh workspace request");
});

test("terminal retry rejects active tickets and archive failure without starting a new Worker", async t => {
  for (const status of ["pending", "launching", "running", "waiting"]) {
    const f = fixture(t, status);
    await assert.rejects(f.engine.retryTicket("ticket"), /only failed\/canceled\/completed/);
    assert.equal(f.calls.workerCreates.length, 0);
  }
  const f = fixture(t, "canceled");
  const before = structuredClone(f.ticket);
  f.ref("worker").archive = async () => { throw new Error("synthetic archive failure"); };
  await assert.rejects(f.engine.retryTicket("ticket"), /synthetic archive failure/);
  assert.deepEqual(f.ticket, before);
  assert.equal(f.calls.workerCreates.length, 0);
  f.ref("worker").archive = async () => {};
  await f.engine.retryTicket("ticket");
  assert.equal(f.ticket.status, "running");
});

test("terminal retry excludes duplicate retries and watchdog launches until old Worker retirement finishes", async t => {
  const f = fixture(t, "failed"), archive = deferred();
  f.ref("worker").archive = () => { f.calls.archives.push("worker"); return archive.promise; };
  const retry = f.engine.retryTicket("ticket");
  await until(() => f.calls.archives.length === 1);
  await assert.rejects(f.engine.retryTicket("ticket"), /retiring|retry/);
  await f.engine.reconcile();
  assert.equal(f.calls.workerCreates.length, 0);
  assert.equal(f.ticket.status, "failed");
  archive.resolve();
  await retry;
  assert.equal(f.calls.workerCreates.length, 1);
  assert.equal(f.ticket.attemptHistory.length, 1);
});

test("a late old Worker hook or report cannot settle the replacement Worker", async t => {
  const f = fixture(t), report = deferred(), entered = deferred();
  f.controls.timeline = () => { entered.resolve(); return report.promise; };
  const settling = f.engine.onWorkerTurnAfter("worker", { kind: "completed" });
  await entered.promise;
  f.ticket.status = "failed";
  await f.engine.retryTicket("ticket");
  report.resolve({ entries: [{ seqStart: 1, item: { type: "assistant_message", text: "stale report" } }] });
  await settling;
  await f.engine.onWorkerTurnAfter("worker", { kind: "completed" });
  assert.equal(f.ticket.status, "running");
  assert.equal(f.ticket.report, null);
  assert.equal(f.state.triggers.length, 0);
});

test("an old Worker callback paused in permission refresh cannot settle a new attempt", async t => {
  const f = fixture(t), refresh = deferred(), entered = deferred();
  f.ref("worker").refresh = () => { entered.resolve(); return refresh.promise; };
  const callback = f.engine.onWorkerTurnAfter("worker", { kind: "completed" });
  await entered.promise;
  f.ticket.status = "failed";
  await f.engine.retryTicket("ticket");
  refresh.resolve({ agent: { status: "idle", archivedAt: null, pendingPermissions: [] } });
  await callback;
  assert.equal(f.ticket.workerAgentId, "new-worker");
  assert.equal(f.ticket.status, "running");
  assert.deepEqual(f.state.triggers, []);
  assert.deepEqual(f.calls.watches, ["new-worker"]);
});

test("retry clears old Worker identity before launch and preserves history on launch failure", async t => {
  const f = fixture(t, "completed"), entered = deferred(), create = deferred();
  f.controls.createAgent = () => { entered.resolve(); return create.promise; };
  const retry = f.engine.retryTicket("ticket");
  await entered.promise;
  assert.equal(f.ticket.workerAgentId, null);
  assert.equal(f.ticket.workspaceId, null);
  assert.equal(f.ticket.status, "launching");
  assert.equal(f.ticket.attemptHistory.length, 1);
  f.values.maxTicketAttempts = 0;
  create.reject(new Error("synthetic launch failure"));
  await retry;
  assert.equal(f.ticket.status, "failed");
  assert.equal(f.ticket.attemptHistory.length, 1);
  assert.equal(f.ticket.attempts, 1);
});

test("resend creates a manual trigger from server text and current subscriptions without an IM receipt", async t => {
  const f = fixture(t);
  const original = await f.engine.dispatch({ threadId: "thread", task: "original text" });
  f.calls.sends.length = 0;
  f.ticket.subscribed = false;
  const result = await f.engine.resendTrigger("thread", original.triggerId);
  assert.notEqual(result.triggerId, original.triggerId);
  assert.equal(result.threadId, "thread");
  assert.equal(result.directDelivered, false);
  assert.deepEqual(f.calls.sends, []);
  assert.equal(f.state.triggers.at(-1).resendOf, original.triggerId);
  assert.equal(f.state.triggers.at(-1).text, "original text");
  f.ticket.subscribed = true;
  f.values.triggerMaxChars = 3;
  const again = await f.engine.resendTrigger("thread", original.triggerId);
  assert.equal(again.directDelivered, true);
  assert.equal(f.calls.sends[0].text, "original text");
  assert.deepEqual(f.state.imReceipts, []);
  assert.equal(rpc.superagentResendTriggerRpc.name, "superagent.resend_trigger");
  assert.equal(rpc.superagentResendTriggerRpc.input.safeParse({ threadId: "thread", triggerId: original.triggerId, task: "replacement" }).success, false);
  assert.equal(rpc.superagentResendTriggerRpc.output.safeParse(again).success, true);
  const entries = buildChatEntries(f.state.triggers, [], [], key => key);
  assert.equal(entries.find(entry => entry.id === original.triggerId).resendable, true);
  assert.equal(entries.find(entry => entry.id === result.triggerId).resendOf, original.triggerId);
});

test("resend rejects cross-thread, non-user, context, IM and permission commands", async t => {
  const f = fixture(t);
  const base = { id: "original", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user", text: "task", status: "delivered", receivedAt: oldTime };
  const invalid = [{ threadId: "elsewhere" }, { kind: "agent" }, { sender: "worker" }, { context: true }, { origin: receiptOrigin },
    { text: "/approve abcdef" }, { text: "@bot ／deny abcdef no" }, { text: "/answer abcdef Blue" }, { imCardSubmission: { deliveryId: "x", behavior: "allow" } },
    { workerRequest: { ticketId: "ticket", agentId: "worker", requestId: "x" } }];
  for (const change of invalid) {
    f.state.triggers = [{ ...base, ...change }];
    await assert.rejects(f.engine.resendTrigger("thread", "original"), /resend|trigger/i);
    assert.equal(f.state.triggers.length, 1);
    const entry = buildChatEntries(f.state.triggers, [], [], key => key)[0];
    if (change.threadId !== "elsewhere") assert.equal(entry?.resendable ?? false, false);
  }
  await assert.rejects(f.engine.resendTrigger("thread", "missing"), /trigger/i);
  assert.deepEqual(f.calls.permissionResponses, []);
});

test("Router stop retires every worker on the thread, including unsubscribed, launching, and finished tickets", async (t) => {
  const f = fixture(t, "running", false);
  f.state.tickets.push({ ...f.ticket, id: "launching", status: "launching", workerAgentId: "starting-worker", workspaceId: "starting-workspace" });
  f.state.tickets.push({ ...f.ticket, id: "completed", status: "completed", workerAgentId: "finished-worker" });
  pendingTrigger(f.state);
  f.controls.verdict = { decision: "stop" };
  await f.engine.runEval("thread");
  assert.deepEqual(f.calls.archives.sort(), ["finished-worker", "starting-worker", "worker"]);
  assert.deepEqual(f.calls.workspaceArchives.sort(), ["starting-workspace", "workspace", "workspace"]);
  assert.deepEqual(f.state.tickets.map((ticket) => ticket.status), ["canceled", "canceled", "completed"]);
});

test("a fan-out verdict dispatches one worker per independent ask", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [
      { action: "dispatch", title: "First", mandate: "do the first thing" },
      { action: "dispatch", title: "Second", mandate: "do the second thing", unsubscribe: true },
    ],
  };
  await f.engine.runEval("thread");
  await until(() => f.calls.creates === 2);
  await until(() => f.state.tickets.filter((ticket) => ticket.status === "running").length === 2);
  assert.deepEqual(f.state.decisions.map((decision) => decision.outcome), ["dispatch", "dispatch"]);
  const launched = f.state.tickets.filter((ticket) => ticket.title !== "test");
  assert.deepEqual(launched.map((ticket) => ticket.subscribed), [true, false]);
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.state.threads[0].state, "active");
  // 成功裁决保留截断的原始回复,事后可从决策审计 Router 实际输出。
  assert.ok(f.state.decisions[0].raw.includes("do the first thing"));
});

test("a placeholder dispatch mandate is recorded unparsed and the trigger stays pending", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "dispatch", title: "...", mandate: "..." }] };
  await f.engine.runEval("thread");
  const decision = f.state.decisions.at(-1);
  assert.equal(decision.outcome, "unparsed");
  assert.match(decision.rationale, /placeholder/);
  assert.ok(decision.raw.includes("mandate"));
  // 整批触发保留 pending 供 watchdog 重试;不产生空工单。
  assert.equal(f.state.triggers[0].status, "pending");
  assert.equal(f.state.tickets.filter((ticket) => ticket.title === "...").length, 0);
});

test("Router receives the syntax error and resends all actions before any are executed", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  const initial = '{"actions":[{"action":"dispatch","title":"Job","mandate":"do the job"},{"action":"reply":"on it"}]}';
  const repaired = { actions: [
    { action: "dispatch", title: "Job", mandate: "do the job" },
    { action: "reply", reply: "on it" },
  ] };
  const prompts = [];
  const signals = [];
  f.controls.runRouter = async (prompt, options) => {
    prompts.push(prompt);
    signals.push(options.signal);
    assert.equal(f.calls.creates, 0);
    assert.equal(f.state.decisions.length, 0);
    assert.equal(f.state.triggers[0].status, "pending");
    return { lastMessage: prompts.length === 1 ? initial : JSON.stringify(repaired) };
  };
  f.engine.evalFailures.set("thread", 2);
  await f.engine.runEval("thread");
  await until(() => f.calls.creates === 1);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /thread thread/);
  assert.match(prompts[1], /No actions from it were executed/);
  assert.match(prompts[1], /COMPLETE verdict/);
  assert.match(prompts[1], /JSON syntax:/);
  assert.match(prompts[1], /position \d+/);
  assert.ok(prompts[1].includes('{"action":"reply","reply":"message text"}'));
  assert.equal(signals[0], signals[1]);
  assert.equal(f.calls.requests[1].body.tools, undefined);
  assert.deepEqual(f.state.decisions.map((decision) => decision.outcome), ["dispatch", "reply"]);
  assert.equal(f.state.decisions[0].raw, JSON.stringify(repaired));
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.engine.evalFailures.has("thread"), false);
});

test("Router gets one correction attempt then records the final error and keeps the batch pending", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  let attempts = 0;
  const final = '{"actions":[{"action":"reply":"still broken"}]}';
  f.controls.runRouter = async () => ({ lastMessage: ++attempts === 1 ? 'no JSON' : final });
  f.engine.evalFailures.set("thread", 2);
  await f.engine.runEval("thread");
  assert.equal(attempts, 2);
  assert.equal(f.calls.creates, 0);
  assert.equal(f.state.decisions.filter((d) => d.outcome === "unparsed").length, 1);
  assert.equal(f.state.decisions[0].outcome, "unparsed");
  assert.equal(f.state.decisions[0].raw, final);
  assert.match(f.state.decisions[0].rationale, /JSON syntax:/);
  assert.equal(f.state.triggers[0].status, "pending");
  assert.equal(f.engine.evalFailures.get("thread"), 3);
});

test("Router can correct a schema error using the same feedback path", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  const prompts = [];
  f.controls.runRouter = async (prompt) => {
    prompts.push(prompt);
    return { lastMessage: JSON.stringify({ actions: prompts.length === 1
      ? [{ action: "reply" }] : [{ action: "reply", reply: "corrected" }] }) };
  };
  await f.engine.runEval("thread");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /verdict schema/);
  assert.equal(f.state.decisions[0].reply, "corrected");
});

test("closing a thread during Router correction discards its late dispatch", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  const correction = deferred();
  const entered = deferred();
  let attempts = 0;
  f.controls.runRouter = async () => {
    if (++attempts === 1) return { lastMessage: 'no JSON' };
    entered.resolve();
    return correction.promise;
  };
  const evaluating = f.engine.runEval("thread");
  await entered.promise;
  await f.engine.closeThread("thread");
  correction.resolve({ lastMessage: JSON.stringify({ actions: [{ action: "dispatch", title: "late", mandate: "do work" }] }) });
  await evaluating;
  assert.equal(attempts, 2);
  assert.equal(f.state.tickets.length, 1);
  assert.equal(f.calls.creates, 0);
  assert.equal(f.state.decisions.length, 0);
});

test("a Router steer action reaches the ticket's worker and revives a waiting one", async (t) => {
  const f = fixture(t, "waiting");
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [{ action: "steer", ticketId: "ticket", text: "focus on the parser first", mode: "interrupt" }],
  };
  await f.engine.runEval("thread");
  assert.equal(f.calls.sends.length, 1);
  assert.ok(f.calls.sends[0].text.includes("focus on the parser first"));
  assert.equal(f.calls.sends[0].options.activeTurnBehavior, "interrupt");
  assert.equal(f.ticket.status, "running");
  assert.deepEqual(f.state.decisions.map((decision) => decision.outcome), ["steer"]);
  assert.equal(f.state.decisions[0].ticketId, "ticket");
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.deepEqual(f.calls.watches, ["worker"]);
});

test("a failed steer stays as a retriable pending action without replaying the batch", async (t) => {
  const f = fixture(t, "waiting");
  f.controls.send = async () => { throw new Error("offline"); };
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "steer", ticketId: "ticket", text: "hello?" }] };
  await f.engine.runEval("thread");
  assert.equal(f.state.decisions[0].outcome, "steer");
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.state.pendingActions.length, 1);
  assert.equal(f.state.pendingActions[0].attempts, 1);
  assert.equal(f.ticket.status, "waiting");
});

test("a dispatch before a failing steer runs exactly once and the failure reflows to the Router", async (t) => {
  const f = fixture(t, "running");
  f.ticket.startedAt = new Date().toISOString();
  f.controls.send = async () => { throw new Error("offline"); };
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [
      { action: "dispatch", title: "Job", mandate: "do the job" },
      { action: "steer", ticketId: "ticket", text: "and also this" },
    ],
  };
  await f.engine.runEval("thread");
  await until(() => f.calls.creates === 1);
  await until(() => f.state.tickets.filter((ticket) => ticket.title === "Job").length === 1);
  // 看门狗重试耗尽尝试上限后放弃,失败回流成触发,原批触发保持已消费。
  await f.engine.reconcile();
  await until(() => f.state.pendingActions[0]?.attempts === 2);
  await f.engine.reconcile();
  await until(() => f.state.pendingActions.length === 0);
  assert.equal(f.state.tickets.filter((ticket) => ticket.title === "Job").length, 1);
  const failure = f.state.triggers.find((trigger) => trigger.sender === "engine");
  assert.equal(failure.kind, "engine");
  assert.equal(failure.status, "pending");
  assert.match(failure.text, /Router steer action failed after 3 attempts: offline/);
  assert.match(failure.text, /Undelivered instruction for ticket: "and also this"/);
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.match(f.state.triggers[0].note, /steer action failed: offline/);
});

test("recovery re-executes a persisted cancel action after a restart", async (t) => {
  const f = fixture(t);
  f.ticket.startedAt = new Date().toISOString();
  f.state.pendingActions.push({
    id: "act_restart", threadId: "thread", decisionId: "dec_restart", kind: "cancel",
    ticketId: "ticket", text: null, mode: null, attempts: 0, createdAt: oldTime,
  });
  await f.engine.recover();
  await until(() => f.state.pendingActions.length === 0);
  assert.equal(f.ticket.status, "canceled");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
});

test("recovery re-executes a persisted steer action after a restart", async (t) => {
  const f = fixture(t);
  f.ticket.startedAt = new Date().toISOString();
  f.state.pendingActions.push({
    id: "act_restart", threadId: "thread", decisionId: "dec_restart", kind: "steer",
    ticketId: "ticket", text: "focus on tests", mode: "interrupt", attempts: 0, createdAt: oldTime,
  });
  await f.engine.recover();
  await until(() => f.state.pendingActions.length === 0);
  assert.equal(f.calls.sends.length, 1);
  assert.ok(f.calls.sends[0].text.includes("focus on tests"));
  assert.equal(f.calls.sends[0].options.activeTurnBehavior, "interrupt");
});

test("a steer before stop is delivered before the thread closes", async (t) => {
  const f = fixture(t);
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [
      { action: "steer", ticketId: "ticket", text: "wrap up now", mode: "interrupt" },
      { action: "stop", rationale: "conversation done" },
    ],
  };
  await f.engine.runEval("thread");
  assert.equal(f.calls.sends.length, 1);
  assert.ok(f.calls.sends[0].text.includes("wrap up now"));
  assert.equal(f.ticket.status, "canceled");
  assert.equal(f.state.threads[0].state, "closed");
  assert.deepEqual(f.calls.archives, ["worker"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace"]);
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.state.pendingActions.length, 0);
});

test("follow-ups on a thread with several subscribed tickets fan out to every worker", async (t) => {
  const f = fixture(t);
  f.state.tickets.push({
    ...f.ticket, id: "ticket2", workerAgentId: "worker2", workspaceId: "workspace2",
  });
  const result = await f.engine.dispatch({ threadId: "thread", task: "group follow-up" });
  assert.equal(result.directDelivered, true);
  assert.deepEqual(f.calls.sends.map((send) => send.id), ["worker", "worker2"]);
  assert.ok(f.calls.sends.every((send) => send.text.includes("group follow-up")));
  assert.equal(f.state.triggers[0].status, "delivered");
  assert.match(f.state.triggers[0].note, /direct → workers of ticket, ticket2/);
  assert.deepEqual(f.calls.evals, [], "no Router LLM call for the fan-out delivery");
});

test("a fan-out where one worker fails still delivers and records only the successes", async (t) => {
  const f = fixture(t);
  f.state.tickets.push({
    ...f.ticket, id: "ticket2", workerAgentId: "worker2", workspaceId: "workspace2",
  });
  // 失败注入:仅第二个 Worker 的会话发送报错。
  f.ref("worker2").send = async () => { throw new Error("worker2 offline"); };
  const result = await f.engine.dispatch({ threadId: "thread", task: "partial fan-out" });
  assert.equal(result.directDelivered, true);
  assert.equal(f.state.triggers[0].status, "delivered");
  assert.match(f.state.triggers[0].note, /direct → workers of ticket$/);
  assert.deepEqual(f.calls.evals, []);
});

test("a renamed worktree branch is read back from the created workspace", async (t) => {
  const f = fixture(t, "pending");
  f.controls.workspaceBranch = "superagent/test-ticket-2";
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.branchName, "superagent/test-ticket-2");
});

test("Workers always pass an explicit background flag that follows the setting", async (t) => {
  // Omitted, Paseo 0.16 lets a child inherit its parent Router's own background flag.
  const visible = fixture(t, "pending");
  await visible.engine.startTicket("ticket");
  assert.equal(visible.calls.workerCreates[0].background, false);
  assert.equal(visible.calls.workspaceCreateOptions[0].background, false);

  const hidden = fixture(t, "pending");
  hidden.values.workerBackground = true;
  await hidden.engine.startTicket("ticket");
  assert.equal(hidden.calls.workerCreates[0].background, true);
  assert.equal(hidden.calls.workspaceCreateOptions[0].background, true, "the ticket's own worktree workspace is hidden too");

  const shared = fixture(t, "pending");
  shared.values.workerBackground = true;
  shared.values.workerIsolation = "shared";
  await shared.engine.startTicket("ticket");
  assert.equal(shared.calls.workerCreates[0].background, true);
  assert.equal(shared.calls.workspaceCreateOptions[0].background, false, "the persistent shared workspace stays an ordinary workspace");
});

test("steering a ticket that has no worker yet keeps the steer as a pending action", async (t) => {
  const f = fixture(t, "launching");
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "steer", ticketId: "ticket", text: "go" }] };
  await f.engine.runEval("thread");
  assert.deepEqual(f.calls.sends, []);
  assert.equal(f.state.triggers[0].status, "evaluated");
  assert.equal(f.state.pendingActions.length, 1);
  assert.equal(f.state.pendingActions[0].attempts, 1);
});

test("a Router cancel action cancels exactly one ticket and keeps the thread open", async (t) => {
  const f = fixture(t, "running", false);
  f.state.tickets.push({
    ...f.ticket, id: "other", title: "other", workerAgentId: "worker2", workspaceId: "workspace2",
  });
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "cancel", ticketId: "other", rationale: "wrong approach" }] };
  await f.engine.runEval("thread");
  assert.equal(f.state.threads[0].state, "active");
  assert.equal(f.ticket.status, "running");
  assert.equal(f.state.tickets.find((ticket) => ticket.id === "other").status, "canceled");
  assert.deepEqual(f.calls.archives, ["worker2"]);
  assert.deepEqual(f.calls.workspaceArchives, ["workspace2"]);
  assert.equal(f.state.triggers[0].status, "evaluated");
});

test("a Router retry action relaunches a failed ticket", async (t) => {
  const f = fixture(t, "failed");
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "retry", ticketId: "ticket" }] };
  await f.engine.runEval("thread");
  await until(() => f.calls.creates === 1);
  await until(() => f.ticket.status === "running");
  assert.equal(f.ticket.workerAgentId, "new-worker");
  assert.deepEqual(f.state.decisions.map((decision) => decision.outcome), ["retry"]);
  assert.equal(f.state.triggers[0].status, "evaluated");
});

test("worktree workers surface their branch on the ticket and in the Router prompt", async (t) => {
  const f = fixture(t, "pending");
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.branchName, "superagent/test-ticket");
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "ignore", rationale: "status check" }] };
  await f.engine.runEval("thread");
  assert.match(
    f.calls.prompts.at(-1),
    /- \[ticket\] "test" status=running subscribed=true branch=superagent\/test-ticket/,
  );
});

test("recovery launches a persisted pending ticket once despite overlapping reconciliation", async (t) => {
  const f = fixture(t, "pending");
  await Promise.all([f.engine.recover(), f.engine.reconcile(), f.engine.reconcile()]);
  await until(() => f.ticket.status === "running");
  assert.equal(f.calls.creates, 1);
  assert.equal(f.ticket.attempts, 1);
  assert.equal(f.ticket.workerAgentId, "new-worker");
  assert.deepEqual(f.calls.watches, ["new-worker"]);
});

test("recovery does not launch pending work belonging to a closed thread", async (t) => {
  const f = fixture(t, "pending");
  f.state.threads[0].state = "closed";
  await f.engine.recover();
  await setImmediate();
  assert.equal(f.calls.creates, 0);
});

test("closing a thread during Router evaluation discards the late dispatch verdict", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  const verdict = deferred();
  const entered = deferred();
  f.controls.runRouter = () => { entered.resolve(); return verdict.promise; };
  const evaluating = f.engine.runEval("thread");
  await entered.promise;
  await f.engine.closeThread("thread");
  verdict.resolve({ lastMessage: JSON.stringify({ decision: "dispatch", title: "late", mandate: "do work" }) });
  await evaluating;
  assert.equal(f.state.tickets.length, 1);
  assert.equal(f.calls.creates, 0);
  assert.equal(f.state.decisions.length, 0);
});

test("cancellation during report collection remains canceled", async (t) => {
  const f = fixture(t);
  const report = deferred();
  const entered = deferred();
  f.controls.timeline = () => { entered.resolve(); return report.promise; };
  const settling = f.engine.settleTicketRun("ticket", null);
  await entered.promise;
  await f.engine.cancelTicket("ticket");
  report.resolve({ entries: [] });
  await settling;
  assert.equal(f.ticket.status, "canceled");
  assert.deepEqual(f.state.triggers, []);
});

test("Feishu stop closes its connection and is idempotent", async () => {
  const source = new FeishuSource({ appId: "mock", appSecret: "mock", allowUsers: [], allowChats: [] });
  const closes = [];
  source.wsClient = { close: (options) => closes.push(options) };
  source.client = {};
  await source.stop();
  await source.stop();
  assert.deepEqual(closes, [{ force: true }]);
  assert.equal(source.wsClient, null);
  assert.equal(source.client, null);
  assert.equal(source.stopped, true);
});

test("Feishu stop clears references even when closing throws", async () => {
  const source = new FeishuSource({ appId: "mock", appSecret: "mock", allowUsers: [], allowChats: [] });
  source.wsClient = { close: () => { throw new Error("close failed"); } };
  source.client = {};
  await assert.rejects(source.stop(), /close failed/);
  assert.equal(source.wsClient, null);
  assert.equal(source.client, null);
});

test("an invalid worker model keeps the ticket pending with a readable lastError", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProvider = "zcode-acp/nope";
  await assert.rejects(f.engine.startTicket("ticket"), /worker provider setting/);
  assert.equal(f.ticket.status, "pending");
  assert.match(f.ticket.lastError, /model "nope" is not offered by provider "zcode-acp"/);
  assert.equal(f.calls.creates, 0);
});

test("an over-escaped worker model id is normalized before launching the worker", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProvider = "zcode-acp/builtin:plan\\\\GLM";
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.status, "running");
  assert.equal(f.calls.workerCreates[0].config.provider, "zcode-acp/builtin:plan\\GLM");
});

test("a non-git base directory fails the launch with the directory and isolation named", async (t) => {
  const f = fixture(t, "pending");
  f.controls.isGit = false;
  await f.engine.startTicket("ticket");
  assert.equal(f.calls.creates, 0);
  assert.equal(f.ticket.status, "failed");
  assert.match(f.ticket.lastError, /\/mock\/repo is not a git repository, but workerIsolation=worktree/);
  const report = f.state.triggers.find((trigger) => trigger.kind === "report");
  assert.match(report.text, /Launch failed: worker working directory \/mock\/repo is not a git repository/);
});

test("workspace creation errors name the base directory and isolation", async (t) => {
  const f = fixture(t, "pending");
  f.engine.paseo.workspaces.create = async () => { throw new Error("Create worktree requires a git repository"); };
  await f.engine.startTicket("ticket");
  assert.match(
    f.ticket.lastError,
    /worker workspace creation failed \(base \/mock\/repo, isolation worktree\): Create worktree requires a git repository/,
  );
});

test("the Router sees the worker base directory and any problem with it", async (t) => {
  const f = fixture(t);
  f.controls.isGit = false;
  pendingTrigger(f.state);
  await f.engine.runEval("thread");
  const prompt = f.calls.prompts.at(-1);
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /## Worker environment\nbase directory: \/mock\/repo\nisolation: worktree/);
  assert.match(prompt, /PROBLEM: worker working directory \/mock\/repo is not a git repository/);
  assert.match(f.engine.snapshot().workingDirIssue, /not a git repository/);
});

test("a usable base directory reports no problem to the Router or the snapshot", async (t) => {
  const f = fixture(t);
  pendingTrigger(f.state);
  await f.engine.runEval("thread");
  assert.doesNotMatch(f.calls.prompts.at(-1), /PROBLEM:/);
  assert.equal(f.engine.snapshot().workingDirIssue, null);
});

test("shared workers and the Router are pointed at the base directory's AGENTS.md filing rules", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerIsolation = "shared";
  f.controls.instructionFiles = ["AGENTS.md"];
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.branchName, null);
  const prompt = f.calls.workerCreates[0].prompt;
  assert.match(prompt, /own project instructions: \/mock\/repo\/AGENTS\.md/);
  assert.match(prompt, /Their rules on where outputs go take priority/);

  pendingTrigger(f.state);
  f.state.tickets[0].status = "completed";
  await f.engine.runEval("thread");
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /The base directory has its own project instructions \(AGENTS\.md\)/);
});

test("worktree workers are not told about base-directory instruction files", async (t) => {
  const f = fixture(t, "pending");
  f.controls.instructionFiles = ["AGENTS.md"];
  await f.engine.startTicket("ticket");
  assert.doesNotMatch(f.calls.workerCreates[0].prompt, /project instructions/);
});

const GLM = "zcode-acp/builtin:plan\\GLM";
const WORKER_PROFILES = [
  { name: "glm", provider: GLM, description: "Chinese reports and research" },
  { name: "flash", provider: "zcode-acp/builtin:plan\\GLM-Flash", description: "quick lookups" },
];

test("dispatches run each ticket on the provider of its chosen worker profile", async (t) => {
  const f = fixture(t, "completed");
  f.values.workerProfiles = WORKER_PROFILES;
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [
      { action: "dispatch", title: "Code", mandate: "fix the bug" },
      { action: "dispatch", title: "Report", mandate: "write the report", profile: "glm" },
    ],
  };
  await f.engine.runEval("thread");
  await until(() => f.calls.workerCreates.length === 2);
  await until(() => f.state.tickets.filter((ticket) => ticket.status === "running").length === 2);
  const providers = f.calls.workerCreates.map((options) => options.config.provider).sort();
  assert.deepEqual(providers, ["codex/test", GLM].sort());
  const [code, report] = ["Code", "Report"].map((title) => f.state.tickets.find((ticket) => ticket.title === title));
  assert.deepEqual([code.profile, code.provider], [null, "codex/test"]);
  assert.deepEqual([report.profile, report.provider], ["glm", GLM]);
  assert.equal(f.state.kv.workerProvider, "codex/test", "a named profile never overwrites the default worker");
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /## Worker profiles/);
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /- default \(codex\/test\): general work that fits no other profile/);
});

test("an unknown profile from the Router falls back to the default worker and is recorded", async (t) => {
  const f = fixture(t, "completed");
  f.values.workerProfiles = WORKER_PROFILES;
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "dispatch", title: "Any", mandate: "m", profile: "codex/gpt-9" }] };
  await f.engine.runEval("thread");
  await until(() => f.calls.workerCreates.length === 1);
  assert.equal(f.calls.workerCreates[0].config.provider, "codex/test");
  const ticket = f.state.tickets.find((candidate) => candidate.title === "Any");
  assert.equal(ticket.profile, null);
  assert.match(f.state.decisions[0].rationale, /unknown worker profile "codex\/gpt-9" \(configured: glm, flash\)/);
});

test("a ticket can start a Codex Worker from a named profile", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProvider = "claude/sonnet";
  f.values.workerProfiles = [{ name: "code", provider: "codex/test" }];
  f.ticket.profile = "code";
  await f.engine.startTicket("ticket");
  assert.equal(f.calls.workerCreates[0].config.provider, "codex/test");
  assert.equal(f.ticket.profile, "code");
  assert.equal(f.ticket.status, "running");
});

test("retry keeps the ticket's profile and picks up that profile's current model", async (t) => {
  const f = fixture(t, "failed");
  f.values.workerProfiles = WORKER_PROFILES;
  Object.assign(f.ticket, { profile: "glm", provider: GLM });
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], provider: "zcode-acp/builtin:plan\\GLM-Flash" }];
  await f.engine.retryTicket("ticket");
  assert.equal(f.ticket.status, "running");
  assert.equal(f.ticket.profile, "glm");
  assert.equal(f.calls.workerCreates[0].config.provider, "zcode-acp/builtin:plan\\GLM-Flash");
  assert.equal(f.ticket.provider, "zcode-acp/builtin:plan\\GLM-Flash");
});

test("default worker mode is applied before its initial prompt, while blank leaves Paseo in control", async (t) => {
  for (const modeId of ["", "full-access"]) {
    const f = fixture(t, "pending");
    f.values.workerModeId = modeId;
    await f.engine.startTicket("ticket");
    const options = f.calls.workerCreates[0];
    assert.ok(options.prompt, "mode and initial task are sent in the same create request");
    if (modeId) assert.equal(options.config.modeId, modeId);
    else assert.equal(Object.hasOwn(options.config, "modeId"), false);
  }
});

test("named profiles use only their own mode and retry picks up mode changes", async (t) => {
  const f = fixture(t, "pending");
  f.ticket.profile = "glm";
  f.values.workerModeId = "full-access";
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], modeId: "ask" }];
  await f.engine.startTicket("ticket");
  assert.equal(f.calls.workerCreates[0].config.modeId, "ask");
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], modeId: "agent" }];
  f.ticket.status = "failed";
  await f.engine.retryTicket("ticket");
  assert.equal(f.calls.workerCreates[1].config.modeId, "agent");
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], modeId: "" }];
  f.ticket.status = "failed";
  await f.engine.retryTicket("ticket");
  assert.equal(Object.hasOwn(f.calls.workerCreates[2].config, "modeId"), false, "blank profile mode does not inherit the default worker mode");
  f.values.workerProfiles = [];
  f.ticket.status = "failed";
  await f.engine.retryTicket("ticket");
  assert.equal(f.calls.workerCreates[3].config.provider, "codex/test");
  assert.equal(f.calls.workerCreates[3].config.modeId, "full-access");
});

test("pi worker modes are passed as PI_PERMISSION_MODE instead of modeId", async (t) => {
  withPiAgentDir(t, (dir) => installPiPermissionModes(dir, {
    defaultMode: "build",
    cycleOrder: ["build", "yolo"],
    modes: { build: { label: "Build" }, yolo: { label: "YOLO" } },
  }));
  const f = fixture(t, "pending");
  f.values.workerProvider = "pi/sonnet";
  f.values.workerModeId = "yolo";
  await f.engine.startTicket("ticket");
  const options = f.calls.workerCreates[0];
  assert.equal(options.config.provider, "pi/sonnet");
  assert.equal(Object.hasOwn(options.config, "modeId"), false, "pi providers reject modeId");
  assert.deepEqual(options.env, { PI_PERMISSION_MODE: "yolo" });
});

test("pi workers fall back to Paseo defaults when pi-permission-modes is missing", async (t) => {
  withPiAgentDir(t, () => {});
  const f = fixture(t, "pending");
  f.values.workerProvider = "pi/sonnet";
  f.values.workerModeId = "yolo";
  await f.engine.startTicket("ticket");
  const options = f.calls.workerCreates[0];
  assert.equal(Object.hasOwn(options.config, "modeId"), false);
  assert.equal(Object.hasOwn(options, "env"), false);
});

test("a pi mode the extension no longer defines falls back to pi's default", async (t) => {
  withPiAgentDir(t, (dir) => installPiPermissionModes(dir, {
    defaultMode: "build",
    modes: { build: { label: "Build" } },
  }));
  const f = fixture(t, "pending");
  f.values.workerProvider = "pi/sonnet";
  f.values.workerModeId = "review-only-in-old-config";
  await f.engine.startTicket("ticket");
  assert.equal(Object.hasOwn(f.calls.workerCreates[0], "env"), false);
});

test("unsupported worker modes remain pending with a useful error and create no workspace", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], modeId: "full-access" }];
  f.ticket.profile = "glm";
  await assert.rejects(f.engine.startTicket("ticket"), /worker profile "glm" mode setting is invalid: mode "full-access" is not offered by provider "zcode-acp"/);
  assert.equal(f.ticket.status, "pending");
  assert.match(f.ticket.lastError, /available: ask, agent/);
  assert.equal(f.calls.creates, 0);
  assert.equal(f.calls.workerCreates.length, 0);
});

test("a profile removed from settings launches on the default worker", async (t) => {
  const f = fixture(t, "pending");
  f.ticket.profile = "gone";
  await f.engine.startTicket("ticket");
  assert.equal(f.calls.workerCreates[0].config.provider, "codex/test");
  assert.equal(f.ticket.profile, null);
  assert.equal(f.ticket.provider, "codex/test");
});

test("an invalid profile model keeps the ticket pending and names the profile", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], provider: "zcode-acp/nope" }];
  f.ticket.profile = "glm";
  await assert.rejects(f.engine.startTicket("ticket"), /worker profile "glm" provider setting "zcode-acp\/nope" is invalid/);
  assert.equal(f.ticket.status, "pending");
  assert.match(f.ticket.lastError, /worker profile "glm"/);
  assert.equal(f.calls.creates, 0);
});

test("the snapshot exposes the configured worker profiles", async (t) => {
  const f = fixture(t);
  await setImmediate(); // the fixture's settings are delivered asynchronously
  assert.deepEqual(f.engine.snapshot().workerProfiles, []);
  f.values.workerProfiles = WORKER_PROFILES;
  assert.deepEqual(f.engine.snapshot().workerProfiles.map((profile) => profile.name), ["glm", "flash"]);
});

test("shared workers join the default workspace and retiring them never archives it", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerIsolation = "shared";
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.workspaceId, "new-workspace");
  assert.equal(f.ticket.ownsWorkspace, false);
  assert.equal(f.daemonWorkspaces.get("new-workspace").name, "Default workspace");
  assert.equal(f.daemonWorkspaces.get("new-workspace").background, false);
  await f.engine.cancelTicket("ticket");
  assert.deepEqual(f.calls.archives, ["new-worker"]);
  assert.deepEqual(f.calls.workspaceArchives, [], "the shared workspace is not ticket-owned and survives");
  assert.ok(f.daemonWorkspaces.has("new-workspace"));
});

test("a worktree profile with its own working directory branches from that directory", async (t) => {
  const f = fixture(t, "pending");
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], workingDir: "/other/repo" }];
  Object.assign(f.ticket, { profile: "glm" });
  await f.engine.startTicket("ticket");
  assert.equal(f.ticket.ownsWorkspace, true);
  assert.deepEqual(
    f.calls.workspaceCreateOptions[0].source,
    { kind: "worktree", cwd: "/other/repo", action: "branch-off", branchName: "superagent/test-ticket" },
    "the worktree branches off the profile's own directory",
  );
  const prompt = f.calls.workerCreates[0].prompt;
  assert.match(prompt, /ISOLATED worktree workspace: a fresh copy of the repository at \/other\/repo/);
});

test("a shared profile directory gets one persistent workspace named after the profile", async (t) => {
  const f = fixture(t, "completed");
  f.values.workerIsolation = "shared";
  f.values.workerProfiles = [{ ...WORKER_PROFILES[0], workingDir: "/other/repo" }];
  pendingTrigger(f.state);
  f.controls.verdict = {
    actions: [
      { action: "dispatch", title: "One", mandate: "first", profile: "glm" },
      { action: "dispatch", title: "Two", mandate: "second", profile: "glm" },
    ],
  };
  await f.engine.runEval("thread");
  await until(() => f.state.tickets.filter((ticket) => ticket.status === "running").length === 2);
  assert.equal(f.calls.creates, 1, "both tickets share one persistent workspace for the profile directory");
  assert.equal(f.daemonWorkspaces.get("new-workspace").name, "glm");
  assert.equal(f.daemonWorkspaces.get("new-workspace").workspaceDirectory, "/other/repo");
  const launched = f.state.tickets.filter((ticket) => ticket.title !== "test");
  assert.deepEqual(launched.map((ticket) => ticket.workspaceId), ["new-workspace", "new-workspace"]);
  assert.deepEqual(launched.map((ticket) => ticket.ownsWorkspace), [false, false]);
});

// ---------------------------------------------------- 跨线程指挥 / 回读 / Worker 工具

test("cross-thread targets are found through search instead of copied into evaluation prompts", async (t) => {
  const f = fixture(t, "waiting");
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thread-b", key: "manual:b", title: "plan B" });
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt-b", threadId: "thread-b", title: "Other work",
    status: "running", workerAgentId: "worker-b",
  });
  const prompt = await evaluateRouter(f, "plan A 在 IM 里,但 B 线程的工单要先改");
  assert.doesNotMatch(prompt, /## Other active threads|plan B|Other work/);
  const found = await f.engine.searchRecords("plan B", "watchdog");
  assert.match(found, /thread-b thread active/);

});

test("a Router can steer a ticket from another day of the same IM chat", async (t) => {
  const f = fixture(t, "waiting");
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thread-b", key: "manual:b", title: "plan B" });
  markSameChatDays(...f.state.threads);
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt-b", threadId: "thread-b", title: "Other work",
    status: "running", workerAgentId: "worker-b", workspaceId: "workspace-b",
  });
  pendingTrigger(f.state);
  f.controls.verdict = { actions: [{ action: "steer", ticketId: "tkt-b", text: "switch to plan B", mode: "interrupt" }] };
  await f.engine.runEval("thread");
  assert.equal(f.calls.sends.length, 1);
  assert.equal(f.calls.sends[0].id, "worker-b");
  assert.ok(f.calls.sends[0].text.includes("switch to plan B"));
  assert.equal(f.calls.sends[0].options.activeTurnBehavior, "interrupt");
  assert.equal(f.state.tickets.find((ticket) => ticket.id === "tkt-b").status, "running");
  // 裁决记录挂在本线程,票据指向跨线程目标。
  assert.equal(f.state.decisions[0].threadId, "thread");
  assert.equal(f.state.decisions[0].ticketId, "tkt-b");
  assert.equal(f.state.triggers[0].status, "evaluated");
});

test("a persisted steer within the same IM chat survives a restart", async (t) => {
  const f = fixture(t, "waiting");
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thread-b", key: "manual:b", title: "plan B" });
  markSameChatDays(...f.state.threads);
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt-b", threadId: "thread-b", title: "Other work",
    status: "running", workerAgentId: "worker-b", startedAt: new Date().toISOString(),
  });
  f.state.pendingActions.push({
    id: "act_cross", threadId: "thread", decisionId: "dec_cross", kind: "steer",
    ticketId: "tkt-b", text: "focus on tests", mode: "steer", attempts: 0, createdAt: oldTime,
  });
  await f.engine.recover();
  await until(() => f.state.pendingActions.length === 0);
  assert.equal(f.calls.sends[0].id, "worker-b");
  assert.ok(f.calls.sends[0].text.includes("focus on tests"));
});

test("Worker configs keep session tool settings and parent identity out of creation", async (t) => {
  // daemon 侧两条硬校验决定了角色工具只能走 session_open 注入:保存配置里同名
  // mcpServer 与插件注入冲突会拒绝建会话;toolPolicy 预授权引用的 server 必须出现在
  // 同一个 agent 请求里(插件注入在合并之前,不满足)。这里回归护栏:创建配置两样都不带。
  const f = fixture(t, "pending");
  await f.engine.startTicket("ticket");
  const workerConfig = f.calls.workerCreates[0].config;
  assert.equal(workerConfig.mcpServers, undefined, "no MCP server is saved into the agent config");
  assert.equal(workerConfig.toolPolicy, undefined, "no MCP preapproval is saved either");

  assert.equal(f.calls.workerCreates[0].parent, undefined);
});

test("worker unsubscribe stops direct delivery and completes a waiting ticket", async (t) => {
  const f = fixture(t, "waiting");
  const outcome = await f.engine.workerUnsubscribe("ticket");
  assert.equal(outcome.ok, true);
  assert.match(outcome.note, /unsubscribed; the ticket is completed/);
  assert.equal(f.ticket.subscribed, false);
  assert.equal(f.ticket.status, "completed");
  const repeated = await f.engine.workerUnsubscribe("ticket");
  assert.equal(repeated.ok, false);
  assert.match(repeated.error, /only running\/waiting workers can unsubscribe/);
  const missing = await f.engine.workerUnsubscribe("tkt_missing");
  assert.equal(missing.ok, false);
  assert.match(missing.error, /does not exist/);
});

test("worker handback re-queues a misdelivered message with reply routing intact", async (t) => {
  const f = fixture(t, "waiting");
  f.state.triggers.push({
    id: "im-1", threadId: "thread", threadKey: "manual:test", kind: "feishu", sender: "alice",
    text: "原消息", status: "evaluated", context: false, receivedAt: "2021-01-01T00:00:00.000Z",
    origin: { channel: "feishu", chatId: "oc_1", senderId: "u_1" }, note: null, replyToAgentId: null,
  });
  markImThread(f.state.threads[0], f.state.triggers[0].origin);
  const outcome = await f.engine.workerHandback("ticket", "这条消息与我的工单无关:帮忙订机票", { unsubscribe: true });
  assert.equal(outcome.ok, true);
  const handback = f.state.triggers.find((trigger) => trigger.kind === "engine");
  assert.equal(handback.status, "pending");
  assert.equal(handback.sender, "worker:ticket");
  assert.match(handback.text, /^\[handback\] /);
  assert.equal(handback.origin?.chatId, "oc_1");
  assert.equal(f.ticket.subscribed, false);
  assert.equal(f.ticket.status, "completed");
  assert.deepEqual(f.calls.evals, ["thread"]);
  // 空文本与关闭线程的转回被拒绝。
  assert.equal((await f.engine.workerHandback("ticket", "  ")).ok, false);
  await f.engine.closeThread("thread");
  const closed = await f.engine.workerHandback("ticket", "again");
  assert.equal(closed.ok, false);
  assert.match(closed.error, /thread of this ticket is closed/);
});

test("readRecord recalls full untruncated records by id prefix", async (t) => {
  const f = fixture(t, "running");
  const now = new Date().toISOString();
  f.state.triggers.push({
    id: "trg_full", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "x".repeat(5000), status: "pending", context: false, receivedAt: now, note: null,
  });
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt_full", threadId: "thr_full", mandate: "完整任务书", report: "R".repeat(25_000),
  });
  f.state.decisions.push({
    id: "dec_full", threadId: "thread", triggerIds: ["trg_full"], outcome: "reply",
    reply: "答复全文", rationale: null, ticketId: null, raw: null, createdAt: now,
  });
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thr_full", title: "带前缀的线程" });
  const trigger = await f.engine.readRecord("trg_full", "watchdog");
  assert.ok(trigger.includes("x".repeat(5000)), "trigger text comes back untruncated");
  const ticket = await f.engine.readRecord("tkt_full", "watchdog");
  assert.match(ticket, /## mandate\n完整任务书/);
  assert.ok(ticket.includes("R".repeat(19_999)), "reports come back at the recall cap");
  assert.ok(!ticket.includes("R".repeat(20_000)), "oversized reports are still bounded");
  const thread = await f.engine.readRecord("thr_full", "watchdog");
  assert.match(thread, /# thread thr_full/);
  assert.match(thread, /title: 带前缀的线程/);
  assert.match(thread, /- \[tkt_full\] "test" status=running/);
  assert.equal(await f.engine.readRecord("thread", "watchdog"), null, "ids without a known prefix are not recalled");
  const decision = await f.engine.readRecord("dec_full", "watchdog");
  assert.match(decision, /outcome: reply/);
  assert.match(decision, /reply: 答复全文/);
  assert.equal(await f.engine.readRecord("trg_nope", "watchdog"), null);
});

test("listThreads shows every active thread with its unfinished tickets", async (t) => {
  const f = fixture(t, "running");
  f.state.threads.push({ ...f.state.threads[0], router: null, id: "thread-b", key: "manual:b", title: "plan B" });
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt_done", threadId: "thread-b", status: "completed", subscribed: false,
  });
  f.state.triggers.push({
    id: "trg_wait", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "pending 事件", status: "pending", context: false, receivedAt: new Date().toISOString(),
  });
  const listing = await f.engine.listThreads("watchdog");
  assert.match(listing, /- thread thread "test" pendingTriggers=1/);
  assert.match(listing, /- thread thread-b "plan B"/);
  assert.match(listing, /  - \[ticket\] "test" status=running subscribed=true/);
  assert.doesNotMatch(listing, /tkt_done/, "terminal tickets are omitted");
  assert.match(listing, /Find records by keyword with superagent_search/);
  assert.match(listing, /superagent_read <id>/);
  assert.doesNotMatch(listing, /more active threads not shown/, "no overflow note below the cap");
});

test("listThreads annotates truncation beyond its 10-thread and 8-ticket caps", async (t) => {
  const f = fixture(t, "running");
  // fixture 的 "thread"(updatedAt=oldTime)保持最新,11 个更旧的线程挤掉最末两个。
  for (let index = 0; index < 11; index++) {
    f.state.threads.push({
      ...f.state.threads[0], router: null, id: `thread-${index}`, key: `manual:${index}`, title: `topic ${index}`,
      updatedAt: new Date(Date.parse(oldTime) - (index + 1) * 1000).toISOString(),
    });
  }
  // 连 fixture 的 1 张共 10 张未完结票:8 张列出,+2 标注。
  for (let index = 1; index <= 9; index++) {
    f.state.tickets.push({ ...f.state.tickets[0], id: `tkt_x${index}`, title: `extra ${index}` });
  }
  const listing = await f.engine.listThreads("watchdog");
  assert.match(listing, /\(\+2 more unfinished tickets not shown\)/);
  assert.match(listing, /\(2 more active threads not shown — find them by a topic keyword with superagent_search\)/);
  assert.doesNotMatch(listing, /thread-10\b/, "the oldest overflow thread is not listed");
  assert.doesNotMatch(listing, /thread-9\b/, "the second-oldest overflow thread is not listed");
  assert.match(listing, /- thread thread-0 "topic 0"/, "the boundary thread is still listed");
});

test("searchRecords matches keywords across record types, newest first, with bounded excerpts", async (t) => {
  const f = fixture(t, "running");
  const now = new Date().toISOString();
  f.state.triggers.push({
    id: "trg_hit", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "检查 210 本机 caddy 是否在运行", status: "evaluated", context: false, receivedAt: now, note: null,
  });
  f.state.tickets.push({
    ...f.state.tickets[0], id: "tkt_reported", title: "caddy 核查",
    mandate: "只读核查 caddy", report: "结论:210 上没有安装 caddy,端口 80/443 空闲。", updatedAt: now,
  });
  f.state.decisions.push({
    id: "dec_hit", threadId: "thread", triggerIds: [], outcome: "reply",
    reply: "查完了:没有装 caddy。", rationale: null, ticketId: null, raw: null, createdAt: oldTime,
  });
  // AND 语义:两个词都出现才命中;分词命中跨字段(标题 + 报告)同样算。
  const both = await f.engine.searchRecords("caddy 210", "watchdog");
  assert.match(both, /# Search results for \[caddy 210\] — 2 match/);
  assert.match(both, /- \[trg_hit trigger manual evaluated\] thread=thread user: /);
  assert.match(both, /- \[tkt_reported ticket running\] thread=thread "caddy 核查": /);
  assert.match(both, /Read any record in full with superagent_read <id>/);
  // 单词命中线程标题与更早的裁决,按时间新→旧排序。
  const single = await f.engine.searchRecords("caddy", "watchdog");
  const order = [
    single.indexOf("[trg_hit"),
    single.indexOf("[tkt_reported"),
    single.indexOf("[dec_hit"),
  ];
  assert.ok(order[0] > 0 && order[1] > order[0] && order[2] > order[1], "newest matches come first");
  // 无命中、空白查询给出可读答复;大小写不敏感。
  assert.match(await f.engine.searchRecords("不存在的关键词", "watchdog"), /No records match all of: 不存在的关键词 in the available records.*retry at most once/);
  assert.match(await f.engine.searchRecords("   ", "watchdog"), /No usable keywords/);
  assert.match(await f.engine.searchRecords("CADDY", "watchdog"), /# Search results for \[caddy\]/);
  // 摘录有界:长文本命中时摘录不超 160 字符窗口。
  f.state.triggers.push({
    id: "trg_long", threadId: "thread", threadKey: "manual:test", kind: "manual", sender: "user",
    text: `${"前".repeat(500)}caddy${"后".repeat(500)}`, status: "evaluated", context: false,
    receivedAt: new Date(Date.now() + 1000).toISOString(), note: null,
  });
  const longHit = await f.engine.searchRecords("caddy", "watchdog");
  const excerpt = longHit.split("\n").find((line) => line.includes("trg_long"));
  assert.ok(excerpt.length < 260, `excerpt stays bounded, got ${excerpt.length} chars`);
  assert.ok(excerpt.startsWith("…") || excerpt.includes("…"), "mid-text hits carry an ellipsis");
});

test("searchRecords hides the calling Router's own pending triggers and thread, which the prompt already shows", async (t) => {
  const f = fixture(t, "running");
  const now = new Date().toISOString();
  f.state.threads[0].title = "caddy 现在的状态";
  f.state.threads.push({ id: "other", key: "manual:other", title: "caddy 旧调研", state: "active", summary: null, createdAt: now, updatedAt: now });
  const trigger = (id, threadId, status) => ({ id, threadId, threadKey: `manual:${threadId}`, kind: "manual", sender: "user",
    text: `caddy ${id}`, status, context: false, receivedAt: now, note: null });
  f.state.triggers.push(trigger("trg_own_pending", "thread", "pending"), trigger("trg_own_done", "thread", "evaluated"),
    trigger("trg_other_pending", "other", "pending"));
  const scoped = await f.engine.searchRecords("caddy", { threadId: "thread" });
  assert.doesNotMatch(scoped, /trg_own_pending|\[thread thread active\]/);
  assert.match(scoped, /trg_own_done/);
  assert.doesNotMatch(scoped, /trg_other_pending|\[other thread active\]/);
  const unscoped = await f.engine.searchRecords("caddy", "watchdog");
  for (const id of ["trg_own_pending", "[thread thread active]"]) assert.ok(unscoped.includes(id), id);
  assert.match(await f.engine.searchRecords("caddy", { threadId: "unknown" }), /^No records match/);
});

test("Router inference scopes all recall tools to the IM chat, including reports from earlier days", async (t) => {
  const f = fixture(t, "completed");
  const origin = { channel: "weixin", accountId: "bot-a", chatId: "room-a", senderId: "someone" };
  const current = markImThread(f.state.threads[0], origin, "2026-11-13");
  const earlier = markImThread(otherThread("thr_earlier", "earlier same chat"), origin, "2026-11-12");
  const foreign = [
    markImThread(otherThread("thr_room", "private other room"), { ...origin, chatId: "room-b" }),
    markImThread(otherThread("thr_bot", "private other bot"), { ...origin, accountId: "bot-b" }),
    markImThread(otherThread("thr_platform", "private other platform"), { ...origin, channel: "feishu" }),
    otherThread("thr_local", "private Paseo thread"),
  ];
  f.state.threads.push(earlier, ...foreign);
  f.state.tickets.push({ ...f.ticket, id: "tkt_earlier", threadId: earlier.id, report: "statusword same chat report",
    follows: [foreign[0].id], workerAgentId: null });
  for (const thread of foreign) {
    const suffix = thread.id.slice(4);
    f.state.tickets.push({ ...f.ticket, id: `tkt_${suffix}`, threadId: thread.id, title: thread.title,
      report: "statusword private report", follows: [current.id], status: "running", pendingRequests: [questionRequest] });
    f.state.triggers.push({ id: `trg_${suffix}`, threadId: thread.id, kind: "manual", sender: "user",
      text: "statusword private message", status: "evaluated", receivedAt: oldTime });
    f.state.decisions.push({ id: `dec_${suffix}`, threadId: thread.id, reply: "statusword private decision",
      outcome: "reply", triggerIds: [], createdAt: oldTime });
  }
  const calls = [
    ["superagent_list", {}],
    ["superagent_search", { query: "statusword" }],
    ["superagent_read", { id: "tkt_earlier" }],
    ["superagent_read", { id: "thr_room" }],
    ["superagent_read", { id: "tkt_room" }],
    ["superagent_read", { id: "trg_room" }],
    ["superagent_read", { id: "dec_room" }],
    ["superagent_read", { id: "tkt_missing" }],
  ];
  f.controls.runRouter = async (_prompt, { body }) => body.messages.some((message) => message.role === "tool")
    ? { lastMessage: JSON.stringify({ actions: [{ action: "reply", reply: "Scoped reply" }] }) }
    : Response.json({ choices: [{ message: { tool_calls: calls.map(([name, args], i) => ({
      id: `scope-${i}`, type: "function", function: { name, arguments: JSON.stringify(args) },
    })) }, finish_reason: "tool_calls" }] });
  f.state.triggers.push({ id: "trg_current", threadId: current.id, threadKey: current.key, origin,
    kind: "weixin", sender: "user", text: "Recap today's status", status: "pending", receivedAt: oldTime });
  const sent = [];
  f.engine.setReplySink({ send: async (recipient, reply) => { sent.push({ recipient, reply }); } });
  await f.engine.runEval(current.id);

  const messages = f.calls.requests.at(-1).body.messages;
  const results = messages.filter((message) => message.role === "tool").map((message) => message.content.split("\n[Recall:")[0]);
  assert.match(results[0], /thr_earlier/);
  assert.match(results[1], /1 match\(es\).*\n.*statusword same chat report/);
  assert.match(results[2], /## report.*\nstatusword same chat report/);
  assert.match(results[7], /No retained record with that ID/);
  assert.deepEqual(results.slice(3, 7), Array(4).fill(results[7]));
  assert.doesNotMatch(JSON.stringify(messages), /private other|private Paseo|private report|private message|private decision/);
  assert.deepEqual(sent, [{ recipient: origin, reply: "Scoped reply" }]);
});

test("foreign ticket actions and pre-existing subscriptions cannot relay messages or reports", async (t) => {
  const f = fixture(t, "running");
  const first = markImThread(f.state.threads[0]);
  const second = markImThread(otherThread("thread-b"), { channel: "feishu", accountId: "bot", chatId: "another-chat" });
  f.state.threads.push(second);
  f.ticket.follows = [second.id];
  const event = await f.engine.dispatch({ task: "Update the ticket", threadId: second.id });
  assert.equal(event.directDelivered, false);

  f.controls.verdict = { actions: [
    { action: "subscribe", ticketId: f.ticket.id },
    { action: "steer", ticketId: f.ticket.id, text: "foreign follow-up" },
    { action: "respond", ticketId: f.ticket.id, requestId: "question", response: { behavior: "deny" } },
    { action: "cancel", ticketId: f.ticket.id },
    { action: "retry", ticketId: f.ticket.id },
  ] };
  await f.engine.runEval(second.id);
  assert.equal(f.state.decisions.length, 5);
  assert.ok(f.state.decisions.every((decision) => decision.outcome === "ignore"));
  f.state.pendingActions.push({ id: "act_old_link", threadId: second.id, decisionId: "dec_old_link", kind: "steer",
    ticketId: f.ticket.id, text: "queued foreign follow-up", attempts: 0, createdAt: oldTime });
  await f.engine.runPendingAction("act_old_link");
  assert.deepEqual(f.state.pendingActions, []);
  assert.deepEqual(f.calls.sends, []);
  assert.equal(f.ticket.status, "running");

  await f.engine.settleTicketRun(f.ticket.id, null);
  assert.deepEqual(f.state.triggers.filter((trigger) => trigger.kind === "report").map((trigger) => trigger.threadId), [first.id]);
});

test("worker reports truncated in the trigger text keep a recall pointer to the ticket", async (t) => {
  const f = fixture(t, "running");
  f.ticket.startedAt = new Date().toISOString();
  await f.engine.enqueueReport("thread", f.ticket, "A".repeat(3000));
  const report = f.state.triggers.find((trigger) => trigger.kind === "report");
  assert.ok(report.text.includes("A".repeat(1_999)));
  assert.match(report.text, /\[report truncated — full report: superagent_read ticket\]/);
  assert.equal(f.state.threads[0].latestResult.text.length, 3000, "thread result keeps the full report");
  await f.engine.enqueueReport("thread", f.ticket, "short one");
  const short = f.state.triggers.filter((trigger) => trigger.kind === "report").at(-1);
  assert.doesNotMatch(short.text, /report truncated/);
});

test("the eval batch window is armed once and not reset by later triggers", async (t) => {
  const f = fixture(t, "waiting");
  // 窗口留足余量:并行跑其他测试文件时,30ms 的间隔可能被负载拖过窄窗口造成假失败。
  f.values.evalBatchMs = 500;
  // fixture 把实例的 scheduleEval 换成了记录桩,这里测真实实现。
  const schedule = SuperagentEngine.prototype.scheduleEval;
  schedule.call(f.engine, "thread");
  const armed = f.engine.batchTimers.get("thread");
  assert.ok(armed, "window armed");
  await new Promise((resolve) => setTimeout(resolve, 30));
  schedule.call(f.engine, "thread");
  assert.equal(f.engine.batchTimers.get("thread"), armed, "later triggers do not reset the armed window");
  // 显式延时(0 = 立即)仍然替换定时器:handback/forceEval 需要插队。
  schedule.call(f.engine, "thread", 0);
  assert.notEqual(f.engine.batchTimers.get("thread"), armed);
  // 触发后定时器清空(线程无 pending 触发,runEval 立即返回)。按真实时间轮询:
  // 0ms 定时器在并行负载下可能晚于 50 轮 setImmediate 才触发。
  for (let waited = 0; f.engine.batchTimers.has("thread") && waited < 2000; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(f.engine.batchTimers.has("thread"), false);
});

test("filtered drops are recorded with a reason without eval, direct delivery, or reopening", async (t) => {
  const f = fixture(t, "running");  // running+subscribed:普通消息会直通,filtered 不允许
  const origin = { channel: "feishu", chatId: "oc_g", senderId: "ou_1" };
  Object.assign(f.state.threads[0], { imDay: imDay(new Date()), imConversationKey: imConversationKey(origin),
    key: dailyImThreadKey(imConversationKey(origin), imDay(new Date())) });
  await f.engine.dispatchFiltered(
    { title: "飞书群 闲聊", task: "群里闲聊,没有 @ 机器人", sender: "feishu:ou_1", origin, threadKey: "feishu:chat:oc_g" },
    "群消息未 @ 机器人",
  );
  const trigger = f.state.triggers.find((entry) => entry.status === "filtered");
  assert.ok(trigger, "filtered trigger stored");
  assert.equal(trigger.kind, "feishu");
  assert.equal(trigger.note, "群消息未 @ 机器人");
  assert.deepEqual(f.calls.evals, [], "no Router evaluation");
  assert.deepEqual(f.calls.sends, [], "no direct delivery to the subscribed worker");
  assert.ok(f.state.threads.some((thread) => thread.key === dailyImThreadKey(imConversationKey(origin), imDay(new Date()))), "thread attributed for the record");

  // 关闭的线程不被 filtered 重开;留痕有上限。
  await f.engine.dispatchFiltered(
    { title: "t", task: `overflow ${trigger.id}`, sender: "u", threadId: "thread" },
    "群消息未 @ 机器人",
  );
  const onThread = f.state.triggers.filter((entry) => entry.threadId === "thread" && entry.status === "filtered");
  assert.equal(onThread.length, 2);
  f.state.threads.find((thread) => thread.id === "thread").state = "closed";
  await f.engine.dispatchFiltered({ title: "t", task: "after close", sender: "u", threadId: "thread" }, "群消息未 @ 机器人");
  assert.equal(
    f.state.triggers.find((thread2) => thread2.id === "thread")?.state ?? f.state.threads.find((thread3) => thread3.id === "thread").state,
    "closed",
    "a filtered message does not reopen a closed thread",
  );
  for (let index = 0; index < 40; index++) {
    await f.engine.dispatchFiltered({ title: "t", task: `chatter ${index}`, sender: "u", threadId: "thread" }, "群消息未 @ 机器人");
  }
  const capped = f.state.triggers.filter((entry) => entry.threadId === "thread" && entry.status === "filtered").length;
  assert.equal(capped, 30, "filtered records are capped per thread");
});

test("transient eval errors keep requeueing well past the unparsed circuit breaker", async (t) => {
  const f = fixture(t, "waiting");
  // API errors count toward infrastructure backoff.
  f.values.inferenceBaseUrl = "";
  pendingTrigger(f.state);
  f.engine.evalQueued.add("thread");
  await f.engine.drainEvalQueue();
  assert.equal(f.engine.evalErrors.get("thread"), 1);
  assert.equal(f.engine.evalFailures.get("thread"), undefined);
  assert.equal(f.state.decisions.at(-1).outcome, "error");
  assert.equal(f.state.triggers[0].status, "pending", "触发保留待重试");

  // 看门狗重排门控:异常未达上限继续重排;unparsed 3 次与异常达上限都停。
  f.values.inferenceBaseUrl = "https://inference.example/v1";
  f.engine.evalErrors.set("thread", 3);
  f.state.threads[0].evalRetry.nextAt = oldTime;
  f.calls.evals.length = 0;
  await f.engine.reconcile();
  assert.deepEqual(f.calls.evals, ["thread"], "transient errors below the cap keep requeueing");
  f.engine.evalErrors.set("thread", 20);
  f.calls.evals.length = 0;
  await f.engine.reconcile();
  assert.deepEqual(f.calls.evals, [], "errors at the cap stop auto-requeueing");
  f.engine.evalErrors.delete("thread");
  f.engine.evalFailures.set("thread", 3);
  await f.engine.reconcile();
  assert.deepEqual(f.calls.evals, [], "unparsed circuit breaker still stops requeueing");
  // 成功评估与手动重评估都清两类计数。
  f.engine.evalFailures.set("thread", 1);
  f.engine.evalErrors.set("thread", 1);
  await f.engine.forceEval("thread");
  assert.equal(f.engine.evalFailures.get("thread"), undefined);
  assert.equal(f.engine.evalErrors.get("thread"), undefined);
});

// ---------------------------------------------------------------------------
// 《Super-agent》各模块的补齐:语义慢路径、引用归线程、相邻消息内联、多对多订阅、
// 投机执行、链式召回、LLM 看门狗、引擎启动前排队。

const otherThread = (id, title = "B 讨论") => ({
  id, key: `manual:${id}`, title, state: "active", summary: null, createdAt: oldTime, updatedAt: oldTime,
});

test("context-only messages on a subscribed thread go to the Router instead of the workers", async (t) => {
  const f = fixture(t, "waiting");
  const result = await f.engine.dispatch({ task: "群里闲聊一句", threadId: "thread", context: true });
  assert.equal(result.directDelivered, false);
  assert.equal(f.calls.sends.length, 0, "overheard chatter never steers a worker");
  assert.deepEqual(f.calls.evals, ["thread"]);
  const addressed = await f.engine.dispatch({ task: "正式的追问", threadId: "thread" });
  assert.equal(addressed.directDelivered, true, "addressed follow-ups still take the fast path");
});

test("an IM reply quoting a known message joins that message's thread and the Router sees the quote", async (t) => {
  const f = fixture(t, "completed");
  const chat = (messageId, senderId) => ({ channel: "feishu", chatId: "oc_g", messageId, senderId });
  f.state.triggers.push({
    id: "trg_m1", threadId: "thread", threadKey: "manual:test", kind: "feishu", sender: "feishu:ou_a",
    text: "登录页报 500", status: "evaluated", context: false, receivedAt: oldTime, origin: chat("m1", "ou_a"),
  });
  markImThread(f.state.threads[0], chat("m1", "ou_a"));
  const result = await f.engine.dispatch({
    task: "还是不行", sender: "feishu:ou_b", origin: chat("m2", "ou_b"),
    threadKey: "feishu:chat:oc_g:root:m1", replyTo: ["m1"],
  });
  assert.equal(result.threadId, "thread", "the reply continues the quoted message's thread");
  const trigger = f.state.triggers.find((item) => item.id === result.triggerId);
  assert.equal(trigger.quote.triggerId, "trg_m1");
  await f.engine.runEval("thread");
  assert.match(f.calls.prompts.at(-1), /quoting: trg_m1 \(feishu:ou_a\): "登录页报 500"/);
});

test("quoting a Router reply finds its thread through the sent message id the channel returned", async (t) => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  f.state.triggers[0].origin = { channel: "qq", chatId: "g:1", messageId: "5", senderId: "u" };
  markImThread(f.state.threads[0], f.state.triggers[0].origin);
  f.controls.verdict = { actions: [{ action: "reply", reply: "已修复,请重试" }] };
  f.engine.setReplySink({ send: async () => "901" });
  await f.engine.runEval("thread");
  assert.deepEqual(f.state.imDeliveries[0].sentMessageIds, ["901"]);
  f.state.threads[0].imDay = imDay(new Date());
  const result = await f.engine.dispatch({
    task: "确认可以了", sender: "qq:u", origin: { channel: "qq", chatId: "g:1", messageId: "6", senderId: "u" },
    threadKey: "qq:group:elsewhere", replyTo: ["901"],
  });
  assert.equal(result.threadId, "thread");
  const trigger = f.state.triggers.find((item) => item.id === result.triggerId);
  assert.equal(trigger.quote.sender, "router");
  assert.equal(trigger.quote.text, "已修复,请重试");
});

test("filtered chatter rolls over and the latest unaddressed messages are inlined for the Router", async (t) => {
  const f = fixture(t, "completed");
  const origin = (messageId, senderId = "ou_x") => ({ channel: "feishu", chatId: "oc_g", messageId, senderId });
  Object.assign(f.state.threads[0], { imDay: imDay(new Date()), imConversationKey: imConversationKey(origin("")),
    key: dailyImThreadKey(imConversationKey(origin("")), imDay(new Date())) });
  for (let i = 0; i < 32; i++) {
    await f.engine.dispatchFiltered({ task: `闲聊 ${i}`, sender: "feishu:ou_x", origin: origin(`c${i}`), threadId: "thread" }, "群消息未 @ 机器人");
  }
  const filtered = f.state.triggers.filter((item) => item.status === "filtered");
  assert.equal(filtered.length, 30, "the record keeps a rolling window instead of freezing at the cap");
  assert.ok(!filtered.some((item) => item.text === "闲聊 0" || item.text === "闲聊 1"));
  await f.engine.dispatch({ task: "刚才说的问题帮看下", sender: "feishu:ou_y", origin: origin("q1", "ou_y"), threadId: "thread" });
  await f.engine.runEval("thread");
  const prompt = f.calls.prompts.at(-1);
  const section = prompt.split("## Recent unaddressed chat in this conversation (filtered at admission; context only)\n")[1]?.split("\n\n")[0];
  assert.ok(section, "the neighbouring chatter is inlined");
  assert.deepEqual(section.split("\n").map((line) => line.replace(/^- \[[^\]]+\] /, "")),
    [27, 28, 29, 30, 31].map((i) => `feishu:ou_x: 闲聊 ${i}`), "only the latest few neighbours, oldest first");
  assert.equal(prompt.split("闲聊 31").length - 1, 1, "inlined chatter is not repeated in the history stubs");
});

test("subscribe connects daily threads of the same chat for follow-ups and reports", async (t) => {
  const f = fixture(t, "running");
  f.state.threads.push(otherThread("thread-b"));
  markSameChatDays(...f.state.threads);
  f.state.triggers.push({
    id: "trg_b", threadId: "thread-b", threadKey: "manual:thread-b", kind: "manual", sender: "user",
    text: "这和 A 那边的修复是一回事", status: "pending", context: false, receivedAt: new Date().toISOString(),
  });
  f.controls.verdict = { actions: [{ action: "subscribe", ticketId: "ticket" }, { action: "steer", ticketId: "ticket", text: "B 线程也在等这个修复" }] };
  await f.engine.runEval("thread-b");
  assert.deepEqual(f.ticket.follows, ["thread-b"]);
  const subscribed = f.state.decisions.find((decision) => decision.outcome === "subscribe");
  assert.equal(subscribed.ticketId, "ticket");
  assert.match(subscribed.rationale, /also follows this thread \(home thread thread\)/);

  const follow = await f.engine.dispatch({ task: "B 这边补充了日志", threadId: "thread-b" });
  assert.equal(follow.directDelivered, true);
  assert.equal(f.calls.sends.at(-1).text, '[thread thread-b "B 讨论"] B 这边补充了日志');

  await f.engine.settleTicketRun("ticket", null);
  assert.equal(f.ticket.status, "waiting");
  const reports = f.state.triggers.filter((item) => item.kind === "report");
  assert.deepEqual(reports.map((item) => item.threadId).sort(), ["thread", "thread-b"]);

  f.controls.verdict = { actions: [{ action: "ignore" }] };
  await f.engine.runEval("thread-b");
  assert.match(f.calls.prompts.at(-1), /also follow this thread[^\n]*\n- \[ticket\] "test" status=waiting home-thread=thread/);
});

test("a subscribe for a finished or unknown ticket is recorded without changing anything", async (t) => {
  const f = fixture(t, "failed");
  f.state.threads.push(otherThread("thread-b"));
  markSameChatDays(...f.state.threads);
  f.state.triggers.push({
    id: "trg_b", threadId: "thread-b", threadKey: "manual:thread-b", kind: "manual", sender: "user",
    text: "接上", status: "pending", context: false, receivedAt: new Date().toISOString(),
  });
  f.controls.verdict = { actions: [{ action: "subscribe", ticketId: "ticket" }] };
  await f.engine.runEval("thread-b");
  assert.deepEqual(f.ticket.follows ?? [], []);
  assert.match(f.state.decisions.at(-1).rationale, /is failed; nothing subscribed/);
});

test("a worker can leave one followed thread, and closing a followed thread keeps the ticket", async (t) => {
  const f = fixture(t, "waiting");
  f.state.threads.push(otherThread("thread-b"), otherThread("thread-c", "C"));
  f.ticket.follows = ["thread-b", "thread-c"];
  const left = await f.engine.workerUnsubscribe("ticket", "thread-b");
  assert.equal(left.ok, true);
  assert.match(left.note, /from thread thread-b/);
  assert.deepEqual(f.ticket.follows, ["thread-c"]);
  assert.equal(f.ticket.subscribed, true);
  assert.equal(f.ticket.status, "waiting");
  const unknown = await f.engine.workerUnsubscribe("ticket", "thread-x");
  assert.equal(unknown.ok, false);
  await f.engine.closeThread("thread-c");
  assert.deepEqual(f.ticket.follows, []);
  assert.equal(f.ticket.status, "waiting");
  assert.equal(f.calls.archives.length, 0, "a followed thread closing does not retire the follower");
});

test("speculative dispatch is honored only when enabled, never subscribes, and is capped", async (t) => {
  const f = fixture(t, "completed");
  const spec = (title) => ({ action: "dispatch", title, mandate: `静默尝试:${title}`, speculative: true });
  f.controls.verdict = { actions: [spec("复现登录问题")] };
  await evaluateRouter(f, "群里有人说登录挂了");
  assert.equal(f.state.tickets.length, 1, "disabled speculative dispatch must not become an ordinary task");
  assert.equal(f.calls.workerCreates.length, 0);
  assert.equal(f.calls.creates, 0);
  assert.ok(f.state.decisions.some((d) => d.outcome === "ignore" && /speculative execution is disabled/.test(d.rationale ?? "")));

  f.controls.verdict = { actions: [spec("拒绝"), { action: "dispatch", title: "普通任务", mandate: "explicit task" }, { action: "reply", reply: "accepted ordinary task" }] };
  await evaluateRouter(f, "explicit task");
  assert.deepEqual(f.state.tickets.slice(1).map((k) => [k.title, k.speculative, k.subscribed]), [["普通任务", false, true]]);
  assert.ok(f.state.decisions.some((d) => d.reply === "accepted ordinary task"));

  f.values.speculativeEnabled = true;
  f.controls.verdict = { actions: [spec("一"), spec("二"), spec("三")] };
  await evaluateRouter(f, "又有人反馈");
  assert.match(f.calls.requests.at(-1).body.messages[0].content, /## Speculative execution \(enabled\)/);
  const speculative = f.state.tickets.filter((ticket) => ticket.speculative);
  assert.deepEqual(speculative.map((ticket) => ticket.title), ["一", "二"]);
  assert.ok(speculative.every((ticket) => ticket.subscribed === false));
  const dropped = f.state.decisions.filter((decision) => decision.outcome === "ignore" && /speculative dispatch "三" dropped/.test(decision.rationale ?? ""));
  assert.equal(dropped.length, 1);
  await until(() => f.calls.workerCreates.some((options) => options.title === "二"));
  assert.match(f.calls.workerCreates.find((options) => options.title === "二").prompt, /\[Speculative background attempt\][\s\S]*DISCARD:/);
});

test("a DISCARD speculative report is dropped silently with its worker retired; DELIVER reaches the Router", async (t) => {
  const discard = fixture(t, "running");
  Object.assign(discard.ticket, { speculative: true, subscribed: false });
  discard.controls.timeline = async () => ({ entries: [{ seqStart: 1, item: { type: "assistant_message", text: "DISCARD: 无法复现" } }] });
  await discard.engine.settleTicketRun("ticket", null);
  assert.equal(discard.ticket.status, "completed");
  const silent = discard.state.triggers.find((item) => item.kind === "report");
  assert.equal(silent.status, "evaluated");
  assert.equal(silent.note, "speculative attempt discarded");
  assert.ok(discard.calls.archives.includes("worker"));
  assert.equal(discard.calls.evals.length, 0, "nothing reaches the Router or the human");

  const deliver = fixture(t, "running");
  Object.assign(deliver.ticket, { speculative: true, subscribed: false });
  deliver.controls.timeline = async () => ({ entries: [{ seqStart: 1, item: { type: "assistant_message", text: "DELIVER: 已复现并修复,分支 superagent/fix" } }] });
  await deliver.engine.settleTicketRun("ticket", null);
  const report = deliver.state.triggers.find((item) => item.kind === "report");
  assert.equal(report.status, "pending");
  assert.match(report.text, /speculative background attempt[\s\S]*DELIVER: 已复现并修复/);
  assert.deepEqual(deliver.calls.evals, ["thread"]);
});

test("chain of recall: threads list their messages, decisions and followers; tickets their follows and session tail", async (t) => {
  const f = fixture(t, "running");
  f.state.threads[0].id = "thr_main";
  Object.assign(f.ticket, { id: "tkt_main", threadId: "thr_main", follows: ["thr_b"] });
  f.state.threads.push({ ...otherThread("thr_b"), title: "B 讨论" });
  f.state.triggers.push({
    id: "trg_1", threadId: "thr_main", threadKey: "manual:test", kind: "manual", sender: "user",
    text: "请修复登录", status: "evaluated", context: false, receivedAt: oldTime,
  });
  f.state.decisions.push({
    id: "dec_1", threadId: "thr_main", triggerIds: ["trg_1"], outcome: "dispatch", reply: null,
    rationale: null, ticketId: "tkt_main", raw: null, createdAt: oldTime,
  });
  const thread = await f.engine.readRecord("thr_main", "watchdog");
  assert.match(thread, /## recent messages \(1 of 1, oldest first\)\n- \[trg_1 manual evaluated\] user: 请修复登录/);
  assert.match(thread, /## recent router decisions \(1 of 1\)\n- \[dec_1 dispatch\] tkt_main/);
  const followed = await f.engine.readRecord("thr_b", "watchdog");
  assert.match(followed, /## tickets of other threads following this one \(1\)\n- \[tkt_main\] "test" status=running home-thread=thr_main/);
  const ticket = await f.engine.readRecord("tkt_main", "watchdog");
  assert.match(ticket, /also follows: thread thr_b "B 讨论" \(active\)/);
  assert.match(ticket, /## recent worker messages \(session tail, oldest first\)\n- work completed/);
});

test("the LLM watchdog patrols unfinished work, judges progress across patrols, and acts through its verdict", async (t) => {
  const f = fixture(t, "running");
  f.values.watchdogEnabled = true;
  f.controls.patrolVerdict = {
    summary: "ticket loops on the same failure",
    actions: [
      { action: "nudge", ticketId: "ticket", text: "先跑单测再改代码" },
      { action: "escalate", ticketId: "ticket", text: "需要人决定是否回滚" },
    ],
  };
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.requests.length, 1);
  assert.match(f.calls.requests[0].body.messages[0].content, /Superagent Watchdog instructions/);
  assert.match(f.calls.patrols[0], /### ticket "test" — status=running/);
  assert.match(f.calls.patrols[0], /activity: first patrol for this ticket/);
  assert.match(f.calls.patrols[0], /latest worker message \(excerpt\):\n```text\nwork completed/);
  assert.ok(f.calls.sends.some((send) => send.id === "worker" && send.text === "[watchdog] Review your mandate and recent progress before continuing."));
  const escalation = f.state.triggers.find((item) => item.sender === "watchdog");
  assert.equal(escalation.status, "pending");
  assert.match(escalation.text, /A task needs the host user.s attention/);
  assert.doesNotMatch(escalation.text, /需要人决定是否回滚/);
  assert.match(f.state.decisions.at(-1).rationale, /需要人决定是否回滚/);
  assert.ok(f.calls.evals.includes("thread"), "the Router tells the human");
  assert.equal(f.state.decisions.filter((decision) => decision.outcome === "watchdog").length, 2);
  assert.equal(f.state.kv.watchdog.lastSummary, "ticket loops on the same failure");

  f.controls.patrolVerdict = { summary: "steady", actions: [] };
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.requests.length, 2);
  assert.equal(f.state.kv.watchdog.agentId, undefined);
  assert.deepEqual(f.calls.requests.map(({ body }) => body.messages.length), [2, 2]);
  assert.match(f.calls.patrols[1], /Previous patrol/);
  assert.match(f.calls.patrols[1], /ticket loops on the same failure/);
  assert.match(f.calls.patrols[1], /nudge: 先跑单测再改代码/);
  assert.match(f.calls.patrols[1], /escalate: 需要人决定是否回滚/);
  assert.match(f.calls.patrols[1], /activity since last patrol: NONE/);
  assert.doesNotMatch(f.calls.patrols[1], /Superagent Watchdog instructions/, "rules remain in the system prompt");
  assert.equal(f.engine.snapshot().engine.patrol.lastSummary, "steady");
});

test("the LLM watchdog stays off by default and skips the model when there is nothing to patrol", async (t) => {
  const off = fixture(t, "running");
  await off.engine.maybePatrol(true);
  assert.equal(off.calls.patrols.length, 0);
  assert.equal(off.state.kv.watchdog, undefined);

  const idle = fixture(t, "completed");
  idle.values.watchdogEnabled = true;
  await idle.engine.maybePatrol(true);
  assert.equal(idle.calls.patrols.length, 0);
  assert.equal(idle.state.kv.watchdog.lastSummary, "nothing to patrol");

  // Router 被释放/归档后线程仍活跃:引擎下次评估自动重建,不是需要看门狗判断的异常。
  const released = fixture(t, "completed");
  released.values.watchdogEnabled = true;
  released.state.kv.routerAgentId = null;
  assert.ok(released.state.threads.some((thread) => thread.state === "active"));
  await released.engine.maybePatrol(true);
  assert.equal(released.calls.patrols.length, 0, "a released Router alone does not wake the model");
  assert.equal(released.state.kv.watchdog.lastSummary, "nothing to patrol");

  // 有未完结票据时照常巡检,Router 状态作为参考说明随附。
  const busy = fixture(t, "running");
  busy.values.watchdogEnabled = true;
  busy.state.kv.routerAgentId = null;
  busy.controls.patrolVerdict = { summary: "steady", actions: [] };
  await busy.engine.maybePatrol(true);
  assert.equal(busy.calls.patrols.length, 1);
  assert.match(busy.calls.patrols[0], /## Engine health\n- no problems detected/);
});

test("parked waiting tickets do not wake the watchdog model; new activity, a live worker or a permission does", async (t) => {
  const f = fixture(t, "waiting");
  f.values.watchdogEnabled = true;
  f.controls.sessionStatuses.set("worker", "idle");
  f.controls.patrolVerdict = { summary: "delivered, nothing to do", actions: [] };
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 1, "the first sighting sets a baseline");
  assert.match(f.calls.patrols[0], /status=waiting/);

  // 已交付、会话空闲、无新动静:对话不关就一直挂着,但不再每个间隔唤醒模型。
  await f.engine.maybePatrol(true);
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 1);
  assert.equal(f.state.kv.watchdog.lastSummary, "nothing to patrol: 1 parked waiting ticket(s)");

  // 会话有新动静:巡一次,之后又回到待命。
  f.controls.timeline = async () => ({ entries: [{ seqStart: 2, item: { type: "assistant_message", text: "follow-up done" } }] });
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 2);
  assert.match(f.calls.patrols[1], /activity since last patrol: \+1 timeline entries/);
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 2);

  // Worker 正在跑或有待决权限:照常巡检。
  f.controls.sessionStatuses.set("worker", "running");
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 3);
  f.controls.sessionStatuses.set("worker", "idle");
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 4);

  // 读不到时间线的待命票据看门狗也无从判断,不单独唤醒模型。
  f.controls.pendingPermissions.set("worker", []);
  f.controls.timeline = async () => { throw new Error("session gone"); };
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 4);

  // 待命票据与需要判断的票据并存时照常巡检,待命票据随摘要附带。
  f.state.tickets.push({ ...f.ticket, id: "busy", title: "busy", status: "running", workerAgentId: "worker-busy" });
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 5);
  assert.match(f.calls.patrols[4], /### ticket "test" — status=waiting/);
  assert.match(f.calls.patrols[4], /### busy "busy" — status=running/);

  // 累积的待命票据不能把新的执行中票据挤出摘要上限(12)。
  f.state.tickets = f.state.tickets.filter((ticket) => ticket.id !== "busy");
  for (let i = 0; i < 12; i += 1) {
    f.state.tickets.push({ ...f.ticket, id: `parked-${i}`, title: `parked ${i}`, workerAgentId: `worker-parked-${i}` });
    f.controls.sessionStatuses.set(`worker-parked-${i}`, "idle");
  }
  f.state.tickets.push({ ...f.ticket, id: "fresh", title: "fresh", status: "running", workerAgentId: "worker-fresh",
    createdAt: new Date().toISOString() });
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 6);
  assert.match(f.calls.patrols[5], /### fresh "fresh" — status=running/);
});

test("old failed IM deliveries stop waking the watchdog model; recent ones still do", async (t) => {
  const f = fixture(t, "completed");
  f.values.watchdogEnabled = true;
  const now = Date.now();
  const delivery = {
    id: "imd_old", threadId: "thread", origin: { channel: "qq", chatId: "g:1", senderId: "user" },
    parts: ["a", "b"], nextPart: 1, status: "failed", sentMessageIds: [], createdAt: oldTime, updatedAt: oldTime,
  };
  f.state.imDeliveries.push(delivery);
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 0, "a failure older than two intervals is left to the UI");
  assert.equal(f.state.kv.watchdog.lastSummary, "nothing to patrol");

  delivery.updatedAt = new Date(now - 10 * 60_000).toISOString();
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.patrols.length, 1);
  assert.match(f.calls.patrols[0], /IM reply imd_old \(qq\) failed 10 min ago at part 2\/2/);
});

test("an unparsable watchdog reply is recorded and the rules are resent next time", async (t) => {
  const f = fixture(t, "running");
  f.values.watchdogEnabled = true;
  f.values.watchdogModel = "test-watchdog";
  f.controls.patrolVerdict = "not json";
  await f.engine.maybePatrol(true);
  assert.match(f.calls.requests[0].body.messages[0].content, /Superagent Watchdog instructions/);
  assert.equal(f.calls.requests[0].body.model, "test-watchdog");
  assert.match(f.state.kv.watchdog.lastError, /^unparsed/);
  f.controls.patrolVerdict = { summary: "ok", actions: [] };
  await f.engine.maybePatrol(true);
  assert.equal(f.calls.requests[1].body.tools, undefined, "repair gets no tools");
  assert.match(f.calls.requests[2].body.messages[0].content, /Superagent Watchdog instructions/);
  assert.equal(f.state.kv.watchdog.lastError, null);
});

test("messages that arrive before the engine starts are kept and delivered once it starts", async (t) => {
  const f = fixture(t, "waiting");
  f.engine.paseo = null;
  const queued = await f.engine.dispatch({ task: "引擎启动前的消息", threadId: "thread" });
  assert.equal(queued.directDelivered, false);
  assert.equal(f.calls.sends.length, 0);
  assert.equal(f.calls.evals.length, 0);
  f.engine.paseo = f.paseo;
  await f.engine.flushQueuedBeforeStart();
  assert.equal(f.calls.sends[0].text, "引擎启动前的消息");
  const trigger = f.state.triggers.find((item) => item.id === queued.triggerId);
  assert.equal(trigger.status, "delivered");
  assert.equal(f.engine.orchestrationRole("worker"), "worker");
  assert.equal(f.engine.orchestrationRole("router"), null);
  assert.equal(f.engine.orchestrationRole("someone-else"), null);
});

test("IM intake isolates days, channels and accounts, even for an explicit old thread or a cross-day quote", async (t) => {
  const f = fixture(t, "completed");
  f.engine.now = () => new Date("2026-11-13T15:59:59Z");
  const origin = { channel: "feishu", chatId: "same-chat", senderId: "user", messageId: "message-1", accountId: "bot-a" };
  const first = await f.engine.dispatch({ origin, threadKey: "same-key", task: "day one" });
  const same = await f.engine.dispatch({ origin: { ...origin, messageId: "message-2" }, threadKey: "same-key", task: "same day" });
  assert.equal(first.threadId, same.threadId);
  const anotherRoot = await f.engine.dispatch({ origin: { ...origin, messageId: "another-root" }, threadKey: "same-key:root:new", task: "another root on same chat day" });
  assert.equal(anotherRoot.threadId, first.threadId);
  assert.equal(f.state.threads.find((t) => t.id === first.threadId).imDay, "2026-11-13");
  f.engine.now = () => new Date("2026-11-13T16:00:01Z");
  const next = await f.engine.dispatch({ origin: { ...origin, messageId: "message-3" }, threadKey: "same-key",
    threadId: first.threadId, replyTo: ["message-1"], task: "day two quoting yesterday" });
  assert.notEqual(next.threadId, first.threadId);
  const quoted = f.state.triggers.find((t) => t.id === next.triggerId);
  assert.equal(quoted.quote.triggerId, first.triggerId);
  assert.equal(f.state.threads.find((t) => t.id === next.threadId).imDay, "2026-11-14");
  const otherChannel = await f.engine.dispatch({ origin: { ...origin, channel: "qq" }, threadKey: "same-key", task: "another IM" });
  const otherBot = await f.engine.dispatch({ origin: { ...origin, accountId: "bot-b" }, threadKey: "same-key", task: "another bot" });
  assert.equal(new Set([first.threadId, next.threadId, otherChannel.threadId, otherBot.threadId]).size, 4);
});

test("day rollover preserves ongoing work and closes the old IM thread only after it settles", async (t) => {
  const f = fixture(t, "completed");
  f.engine.now = () => new Date("2026-11-13T15:59:59Z");
  const origin = { channel: "qq", chatId: "daily-chat", senderId: "u" };
  const dayOne = await f.engine.dispatch({ origin, task: "long job" });
  f.controls.verdict = { actions: [{ action: "ignore" }] };
  await f.engine.runEval(dayOne.threadId);
  f.state.tickets.push({ ...f.ticket, id: "daily-ticket", threadId: dayOne.threadId, status: "running",
    workerAgentId: "daily-worker", startedAt: new Date().toISOString() });
  f.engine.now = () => new Date("2026-11-14T00:00:00Z");
  const dayTwo = await f.engine.dispatch({ origin, task: "new day" });
  await f.engine.reconcile();
  assert.equal(f.state.threads.find((t) => t.id === dayOne.threadId).state, "active");
  const ticket = f.state.tickets.find((t) => t.id === "daily-ticket");
  ticket.status = "completed";
  ticket.workerAgentId = null;
  await f.engine.reconcile();
  assert.equal(f.state.threads.find((t) => t.id === dayOne.threadId).state, "closed");
  assert.equal(f.state.threads.find((t) => t.id === dayTwo.threadId).state, "active");
});


test("day cleanup checks the live Worker before retiring a parked ticket", async (t) => {
  const f = fixture(t, "waiting");
  f.controls.verdict = { actions: [{ action: "ignore" }] };
  await evaluateRouter(f);
  f.state.threads[0].imDay = "2026-11-12";
  f.engine.now = () => new Date("2026-11-13T00:00:00Z");
  f.controls.sessionStatuses.set("worker", "running");
  await f.engine.reconcile();
  assert.equal(f.state.threads[0].state, "active");
  assert.ok(!f.calls.archives.includes("worker"));
  f.controls.sessionStatuses.set("worker", "idle");
  await f.engine.reconcile();
  assert.equal(f.state.threads[0].state, "closed");
  assert.ok(f.calls.archives.includes("worker"));
});

test("thread search includes the date and IM channel of retained closed conversations", async (t) => {
  const f = fixture(t);
  f.state.threads.push({ ...f.state.threads[0], id: "thr_previous", router: null, title: "network incident", state: "closed",
    imDay: "2026-11-12", imConversationKey: '["feishu","bot","chat"]' });
  const found = await f.engine.searchRecords("2026-11-12 feishu", "watchdog");
  assert.match(found, /thr_previous thread closed.*day=2026-11-12/);
  assert.match(await f.engine.readRecord("thr_previous", "watchdog"), /IM day: 2026-11-12/);
});

// Router deadlines and idle leases.
test("a stuck preparation releases the global evaluation queue", async t => {
  const f = fixture(t, "completed");
  f.state.tickets = [];
  pendingTrigger(f.state);
  f.state.threads.push(otherThread("thread-b"));
  f.state.triggers.push({ ...f.state.triggers[0], id: "b", threadId: "thread-b", threadKey: "manual:thread-b" });
  let preparing = false;
  f.engine.refreshThreadRequests = async id => {
    if (id === "thread") { preparing = true; await new Promise(() => {}); }
  };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  f.engine.evalQueued.add("thread");
  f.engine.evalQueued.add("thread-b");
  const draining = f.engine.drainEvalQueue();
  await until(() => preparing);
  t.mock.timers.tick(60_001);
  await draining;
  await until(() => !f.engine.evalInFlight);
  assert.equal(f.state.triggers[0].status, "pending");
  assert.equal(f.state.triggers[1].status, "evaluated");
  assert.equal(f.state.threads[0].evalRetry.errors, 1);
  assert.equal(f.calls.prompts.length, 1);
});

test("a hard evaluation deadline discards a late dispatch even when the API ignores abort", async t => {
  const f = fixture(t, "completed");
  f.values.routerEvalTimeoutMin = 1;
  const late = deferred();
  let running = false;
  f.controls.runRouter = () => { running = true; return late.promise; };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const rejected = assert.rejects(evaluateRouter(f), /timed out/);
  await until(() => running);
  t.mock.timers.tick(60_001);
  await rejected;
  late.resolve({ lastMessage: JSON.stringify({ actions: [{ action: "dispatch", title: "late", mandate: "must never run" }] }) });
  await setImmediate();
  assert.equal(f.state.tickets.length, 1);
  assert.equal(f.state.triggers[0].status, "pending");
  assert.equal(f.state.decisions.length, 0);
  assert.equal(f.calls.requests[0].signal.aborted, true);
  f.controls.runRouter = undefined;
  await f.engine.runEval("thread");
  assert.equal(f.state.triggers[0].status, "evaluated");
});

test("a waiting Worker's idle lease expires across reloads and preserves shared workspaces and reports", async t => {
  const f = fixture(t, "waiting");
  f.ticket.ownsWorkspace = false;
  f.ticket.report = "retained result";
  f.controls.sessionStatuses.set("worker", "idle");
  f.ref("worker").archive = async () => { throw new Error("temporarily offline"); };
  await f.engine.expireIdleWorker("ticket");
  assert.equal(f.ticket.status, "completed");
  assert.equal(f.ticket.retireRequested, true);
  assert.equal(f.ticket.workerAgentId, "worker");
  f.ref("worker").archive = async () => { f.calls.archives.push("worker"); };
  f.engine.retiringTickets.clear();
  await f.engine.expireIdleWorker("ticket");
  assert.equal(f.ticket.workerAgentId, null);
  assert.equal(f.ticket.retireRequested, false);
  assert.equal(f.ticket.report, "retained result");
  assert.equal(f.ticket.subscribed, false);
  assert.deepEqual(f.calls.workspaceArchives, []);
  assert.deepEqual(f.calls.archives, ["worker"]);
});

test("waiting Worker retirement protects cross-thread messages, live runs and recent manual activity", async t => {
  for (const reason of ["follows", "running", "permission", "recent"]) {
    const f = fixture(t, "waiting");
    f.controls.sessionStatuses.set("worker", "idle");
    if (reason === "follows") {
      f.state.threads.push(otherThread("thread-b"));
      markSameChatDays(...f.state.threads);
      f.ticket.follows = ["thread-b"];
      f.state.triggers.push({ id: "other", threadId: "thread-b", status: "pending", receivedAt: oldTime });
    } else if (reason === "running") f.controls.sessionStatuses.set("worker", "running");
    else if (reason === "permission") f.controls.pendingPermissions.set("worker", [toolRequest]);
    else f.ref("worker").refresh = async () => ({ agent: { status: "idle", updatedAt: new Date().toISOString() } });
    await f.engine.expireIdleWorker("ticket");
    assert.equal(f.ticket.status, "waiting");
    assert.equal(f.calls.archives.length, 0);
  }
});

test("a waiting Worker that left background work running is not retired until the work stops", async t => {
  const f = fixture(t, "waiting");
  f.ticket.ownsWorkspace = false;
  let count = 2;
  f.ref("worker").refresh = async () => ({
    agent: { status: "idle", archivedAt: null, updatedAt: oldTime, pendingPermissions: [], backgroundWork: { count } },
  });
  await f.engine.expireIdleWorker("ticket");
  assert.equal(f.ticket.status, "waiting");
  assert.equal(f.ticket.workerAgentId, "worker");
  assert.deepEqual(f.calls.archives, []);

  count = 0;
  await f.engine.expireIdleWorker("ticket");
  assert.equal(f.ticket.status, "completed");
  assert.equal(f.ticket.workerAgentId, null);
  assert.deepEqual(f.calls.archives, ["worker"]);
});

test("state changes reach listeners once per burst, carrying the revision the snapshot reports", async t => {
  const f = fixture(t, "running");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = f.engine.snapshot().revision;
  const pushed = [];
  const off = f.engine.onStateChange((revision) => pushed.push(revision));
  f.engine.markChanged();
  f.engine.markChanged();
  assert.deepEqual(pushed, []);
  t.mock.timers.tick(150);
  assert.equal(pushed.length, 1);
  assert.notEqual(pushed[0], before);
  assert.equal(pushed[0], f.engine.snapshot().revision);

  off();
  f.engine.markChanged();
  t.mock.timers.tick(150);
  assert.equal(pushed.length, 1, "a removed listener is not called");
});

test("ordinary idle threads close automatically and new intake reactivates retained history", async t => {
  const f = fixture(t, "completed");
  f.ticket.workerAgentId = null;
  f.state.threads[0].summary = "keep this summary";
  await f.engine.reconcile();
  assert.equal(f.state.threads[0].state, "closed");
  await f.engine.dispatch({ threadId: "thread", task: "resume" });
  assert.equal(f.state.threads[0].state, "active");
  assert.equal(f.state.threads[0].summary, "keep this summary");
  assert.ok(f.state.threads[0].lastActivityAt);
});

test("thread expiry rechecks activity after refresh and respects following workers and pending delivery", async t => {
  for (const reason of ["new-input", "follower", "delivery", "request", "action"]) {
    const f = fixture(t, "completed");
    if (reason === "new-input") f.ref("worker").refresh = async () => {
      await f.engine.dispatch({ threadId: "thread", task: "arrived during sweep" });
      return { agent: { status: "idle" } };
    };
    if (reason === "follower") {
      f.state.threads.push(otherThread("thread-b"));
      markSameChatDays(...f.state.threads);
      f.state.tickets.push({ ...f.ticket, id: "other-ticket", threadId: "thread-b", status: "running", workerAgentId: null, follows: ["thread"] });
    }
    if (reason === "delivery") {
      const origin = { channel: "feishu", accountId: "bot", chatId: "shared-chat", senderId: "user" };
      markImThread(f.state.threads[0], origin);
      f.state.imDeliveries.push({ id: "unsent", threadId: "thread", origin, status: "failed", createdAt: oldTime });
    }
    if (reason === "request") f.ticket.pendingRequests = [toolRequest];
    if (reason === "action") f.state.pendingActions.push({ id: "action", threadId: "thread", kind: "steer", attempts: 0 });
    await f.engine.reconcile();
    assert.equal(f.state.threads[0].state, "active", reason);
  }
});

test("permission waits get one durable reminder and remain available for a formal answer", async t => {
  const f = fixture(t, "running");
  f.controls.pendingPermissions.set("worker", [questionRequest]);
  await f.engine.syncWorkerPermissions("worker");
  f.ticket.requestWaitSince = oldTime;
  await f.engine.remindRequestWait("ticket");
  await f.engine.remindRequestWait("ticket");
  assert.equal(f.state.decisions.filter(d => /over 24 hours/.test(d.rationale)).length, 1);
  assert.deepEqual(f.ticket.pendingRequests, [questionRequest]);
  assert.equal(f.state.threads[0].state, "active");
  const restored = SuperagentStateSchema.parse(f.state);
  assert.ok(restored.tickets[0].requestWaitNotifiedAt);
});

test("evaluation retry backoff and circuit breaker survive restoration and reset on manual retry", async t => {
  const f = fixture(t, "completed");
  pendingTrigger(f.state);
  f.values.inferenceBaseUrl = "";
  f.engine.evalQueued.add("thread");
  await f.engine.drainEvalQueue();
  assert.equal(f.state.threads[0].evalRetry.errors, 1);
  assert.ok(Date.parse(f.state.threads[0].evalRetry.nextAt) > Date.now());
  f.engine.evalErrors.clear();
  f.calls.evals.length = 0;
  await f.engine.reconcile();
  assert.deepEqual(f.calls.evals, []);
  f.state.threads[0].evalRetry = { errors: 20, unparsed: 0, nextAt: null };
  await f.engine.reconcile();
  assert.deepEqual(f.calls.evals, []);
  assert.equal(SuperagentStateSchema.parse(f.state).threads[0].evalRetry.errors, 20);
  await f.engine.forceEval("thread");
  assert.deepEqual(f.state.threads[0].evalRetry, { errors: 0, unparsed: 0, nextAt: null });
  assert.deepEqual(f.calls.evals, ["thread"]);
});

test("an uncertain timed-out action is held for review and a late permission lookup cannot send it", async t => {
  const f = fixture(t, "waiting");
  const late = deferred();
  f.engine.syncWorkerPermissions = () => late.promise;
  f.state.decisions.push({ id: "decision", threadId: "thread", outcome: "steer", createdAt: oldTime });
  f.state.pendingActions.push({ id: "action", threadId: "thread", decisionId: "decision", kind: "steer", ticketId: "ticket", text: "never send late", mode: "steer", attempts: 0, createdAt: oldTime });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const action = f.engine.runPendingAction("action");
  await until(() => f.state.pendingActions[0]?.attempts === 1);
  t.mock.timers.tick(30_001);
  await action;
  late.resolve(false);
  await setImmediate();
  assert.equal(f.state.pendingActions.length, 0);
  assert.equal(f.calls.sends.length, 0);
  assert.match(f.state.decisions[0].rationale, /delivery uncertain/);
  await f.engine.runPendingAction("action");
  assert.equal(f.calls.sends.length, 0);
});

test("a hung shared workspace lookup releases the creation chain and fences its late result", async t => {
  const f = fixture(t, "completed");
  f.state.kv.sharedWorkspaces = { "/mock/repo": "role-workspace" };
  const late = deferred();
  let calls = 0;
  f.paseo.workspaces.ref = id => ({ id, refresh: () => ++calls === 1 ? late.promise : Promise.resolve({ background: false, workspaceDirectory: "/mock/repo" }) });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const failed = assert.rejects(f.engine.sharedWorkspaceFor("/mock/repo", workspaceTitles(DEFAULT_WORKSPACE_TITLE)), /timed out/);
  await until(() => calls === 1);
  t.mock.timers.tick(30_001);
  await failed;
  const recovered = await f.engine.sharedWorkspaceFor("/mock/repo", workspaceTitles(DEFAULT_WORKSPACE_TITLE));
  assert.equal(recovered.id, "role-workspace");
  late.resolve({ background: false, workspaceDirectory: "/mock/repo" });
  await setImmediate();
  assert.equal(f.calls.creates, 0);
});

test("direct Router uses configured inference without an Agent or Worker directory and restores sourced memory", async t => {
  const f = fixture(t, "completed");
  f.values.workingDir = "";
  f.paseo.providers.snapshot = () => assert.fail("decision inference must not discover Paseo providers");
  f.controls.verdict = {
    actions: [{ action: "reply", reply: "Document only" }],
    memory: [{ text: "Documentation changes only", triggerId: "event-0" }],
  };
  const first = await evaluateRouter(f, "Only change documentation");
  assert.match(first, /Worker working directory is not configured/);
  const [request] = f.calls.requests;
  assert.equal(request.url, "https://inference.example/v1/chat/completions");
  assert.equal(request.body.model, "test-router");
  assert.equal(f.calls.creates, 0);
  assert.deepEqual(f.state.threads[0].routerMemory, f.controls.verdict.memory);
  assert.equal(f.state.decisions[0].inference.inputTokens, 12);

  Object.assign(f.state, SuperagentStateSchema.parse(JSON.parse(JSON.stringify(f.state))));
  const restored = new SuperagentEngine(f.engine.store, {
    subscribe() {}, read: async () => ({ status: "ready", values: f.values }),
  }, f.inferenceRequest);
  restored.paseo = f.paseo;
  t.after(() => restored.stop());
  f.controls.verdict = {
    actions: [{ action: "ignore" }],
    memory: [{ text: "Invalid source", triggerId: "fake-trigger" }],
  };
  const next = await evaluateRouter({ ...f, engine: restored }, "Continue");
  assert.match(next, /Saved thread memory/);
  assert.match(next, /Documentation changes only/);
  assert.match(next, /Recent thread history/);
  assert.deepEqual(f.state.threads[0].routerMemory, [{ text: "Documentation changes only", triggerId: "event-0" }]);
});

test("agent.turn.after settles running workers immediately and permission notices emit Paseo notifications", async t => {
  const f = fixture(t, "running");
  const notices = [];
  f.engine.setNotifications({ send: async (input) => { notices.push(input); return { status: "sent", notificationId: "n1" }; } });
  f.controls.pendingPermissions.set("worker", [toolRequest]);
  await f.engine.syncWorkerPermissions("worker");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].open, { type: "screen", screenId: "main", params: { threadId: "thread" } });
  f.controls.pendingPermissions.set("worker", []);
  await f.engine.workerPermissionResolved("worker");
  await f.engine.onWorkerTurnAfter("worker", { kind: "completed" });
  assert.equal(f.ticket.status, "waiting");
  assert.equal(f.ticket.report, "work completed");
});

test("watchdog skips an interrupt if the Worker finishes during inference", async t => {
  const f = fixture(t, "running");
  f.values.watchdogEnabled = true;
  const started = deferred();
  const model = deferred();
  f.controls.runWatchdog = () => { started.resolve(); return model.promise; };
  const patrol = f.engine.maybePatrol(true);
  await started.promise;
  f.ticket.status = "completed";
  model.resolve({ lastMessage: JSON.stringify({
    summary: "looks stuck", actions: [{ action: "interrupt", ticketId: "ticket", text: "redirect" }],
  }) });
  await patrol;
  assert.equal(f.calls.sends.length, 0);
  assert.equal(f.state.kv.watchdog.lastActions, 0);
});

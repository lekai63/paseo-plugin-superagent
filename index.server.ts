import type { PluginHandlerContext, PluginServerContext, PluginServerContribution } from "@getpaseo/plugin/server";
import { SuperagentStore } from "./server/store";
import { SuperagentEngine } from "./server/engine";
import { listInferenceModels } from "./server/inference";
import { createSessionOpenTransform, orchestrationPermission, resolveMcpProviders } from "./server/agent-mcp";
import { startDispatchMcpServer, type SuperagentMcpEndpoint } from "./server/mcp-server";
import { ImManager, resolveImInboxDir, type ImSource } from "./server/im";
import { FeishuSource } from "./server/feishu";
import { QqSource } from "./server/qq";
import { DingtalkSource } from "./server/dingtalk";
import { WecomSource } from "./server/wecom";
import { WeixinSource } from "./server/weixin";
import { WeixinLogin } from "./server/weixin-login";
import { clearWeixinAccount, loadWeixinAccount, saveWeixinAccount } from "./server/weixin-store";
import { readFilePreview, statPaths } from "./server/file-preview";
import { readPiPermissionModes } from "./server/pi-modes";
import {
  superagentCancelTicketRpc, superagentCloseThreadRpc, superagentDispatchRpc, superagentForceEvalRpc,
  superagentInferenceModelsRpc, superagentPiModesRpc, superagentReadFileRpc, superagentRespondToPermissionRpc,
  superagentResendTriggerRpc, superagentRetryImDeliveryRpc, superagentRetryTicketRpc, superagentSaveChatTabsRpc, superagentSetLocaleRpc,
  superagentStateEventsSubscription, superagentStateRpc, superagentStatFilesRpc, superagentUnsubscribeRpc,
  superagentWeixinAccountRpc, superagentWeixinStatusRpc,
} from "./shared/rpc";
import type { WeixinStatus } from "./shared/weixin";
import { resolveLanguage } from "./shared/i18n";
import { setServerLanguage } from "./server/i18n";
import { parseAllowlist, superagentSettings, type SuperagentSettingsValues } from "./shared/settings";

const okWrap = (fn: () => Promise<void>) =>
  fn().then(() => ({ ok: true, error: null }), (err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));

const contribute: PluginServerContribution = (server: PluginServerContext) => {
  const store = new SuperagentStore();
  let stopping = false;
  let cleanupPromise: Promise<void> | null = null;
  const activeHooks = new Set<Promise<unknown>>();
  const trackHook = <T>(run: () => Promise<T>): Promise<T> => {
    if (stopping) return Promise.resolve() as Promise<T>;
    const promise = run();
    activeHooks.add(promise);
    const release = () => activeHooks.delete(promise);
    void promise.then(release, release);
    return promise;
  };
  const settings = server.registerSettings(superagentSettings);
  const engine = new SuperagentEngine(store, settings);
  engine.setNotifications(server.notifications);
  void store.ready.then(() => { const saved = store.get().kv.language; if (saved) setServerLanguage(saved); });

  const withPrime = <I, O>(fn: (input: I, ctx: PluginHandlerContext) => O | Promise<O>) =>
    (input: I, ctx: PluginHandlerContext): O | Promise<O> => { engine.prime(ctx.paseo); return fn(input, ctx); };

  server.handle(superagentDispatchRpc, withPrime((i) => engine.dispatch(i)));
  server.handle(superagentResendTriggerRpc, withPrime(({ threadId, triggerId }) => engine.resendTrigger(threadId, triggerId)));
  server.handle(superagentStateRpc, withPrime((i) => engine.snapshot(i)));
  server.handle(superagentForceEvalRpc, withPrime(async ({ threadId }) => { await engine.forceEval(threadId); return { ok: true, error: null }; }));
  server.handle(superagentCancelTicketRpc, withPrime(({ ticketId }) => okWrap(() => engine.cancelTicket(ticketId))));
  server.handle(superagentRespondToPermissionRpc, withPrime((i) => okWrap(() => engine.respondToWorkerPermission(i))));
  server.handle(superagentRetryTicketRpc, withPrime(({ ticketId }) => okWrap(() => engine.retryTicket(ticketId))));
  server.handle(superagentRetryImDeliveryRpc, withPrime(({ deliveryId }) => okWrap(() => engine.retryImDelivery(deliveryId))));
  server.handle(superagentCloseThreadRpc, withPrime(({ threadId }) => okWrap(() => engine.closeThread(threadId))));
  server.handle(superagentUnsubscribeRpc, withPrime(({ threadId, ticketId }) => okWrap(() => engine.unsubscribe(threadId, ticketId))));
  server.handle(superagentSaveChatTabsRpc, withPrime((tabs) => okWrap(() => engine.saveChatTabs(tabs))));
  server.handle(superagentReadFileRpc, withPrime(({ path }) => readFilePreview(path)));
  server.handle(superagentStatFilesRpc, withPrime(async ({ paths }) => ({ kinds: await statPaths(paths) })));
  server.handle(superagentPiModesRpc, withPrime(() => readPiPermissionModes()));
  server.handle(superagentInferenceModelsRpc, async ({ baseUrl, apiKey }) => ({ models: await listInferenceModels(baseUrl, apiKey) }));
  server.handle(superagentSetLocaleRpc, withPrime(async ({ locale }) => {
    const language = resolveLanguage(locale);
    await store.ready;
    setServerLanguage(language);
    if (store.get().kv.language !== language) await store.update((next) => { next.kv = { ...next.kv, language }; });
    return { ok: true };
  }));
  server.handle(superagentStateEventsSubscription, (_input, { paseo, push, signal }) => {
    engine.prime(paseo);
    const send = (revision: string) => void push({ revision }).catch((e) => { if (!signal.aborted) console.error("[superagent] state event push failed", e); });
    signal.addEventListener("abort", engine.onStateChange(send), { once: true });
    send(engine.revision);
  });

  let dispatchEndpoint: SuperagentMcpEndpoint | null = null;
  const startingMcp = startDispatchMcpServer(engine).then((ep) => {
    if (!stopping) dispatchEndpoint = ep;
    return ep;
  }, (e) => { console.error("[superagent] dispatch mcp server failed to start", e); return null; });

  let current: SuperagentSettingsValues = superagentSettings.schema.parse({});
  const agentToolTransform = createSessionOpenTransform(() => dispatchEndpoint, () => current.agentToolEnabled, () => resolveMcpProviders(current.agentToolProviders));

  const im = new ImManager();
  engine.setReplySink(im);
  im.setHandler((m) => void engine.dispatch({ title: m.title, task: m.text, sender: m.sender, origin: m.origin, threadKey: m.threadKey, context: m.context, replyTo: m.replyTo, imCardSubmission: m.imCardSubmission }).catch((e) => console.error("[superagent] IM trigger dispatch failed", e)));
  im.setDropHandler((d) => void engine.dispatchFiltered({ title: d.title, task: d.text, sender: d.sender, origin: d.origin, threadKey: d.threadKey, replyTo: d.replyTo }, d.reason).catch((e) => console.error("[superagent] IM filtered-record failed", e)));

  const imInboxDir = () => resolveImInboxDir(current.imInboxDir);
  let weixinSource: WeixinSource | null = null;
  let imSyncChain: Promise<void> = Promise.resolve();
  const queueImSync = (task: () => Promise<void>) => (imSyncChain = imSyncChain.then(() => stopping ? undefined : task()).catch((e) => console.error("[superagent] IM source sync failed", e)));

  async function wantedWeixin(v: SuperagentSettingsValues): Promise<WeixinSource | null> {
    if (!v.weixinEnabled) return null;
    const account = await loadWeixinAccount();
    if (!account) { console.warn("[superagent] weixin source enabled but not logged in; scan the QR code in settings"); return null; }
    const allowUsers = [...new Set([...(account.userId ? [account.userId] : []), ...parseAllowlist(v.weixinAllowUsers)])];
    if (!allowUsers.length) { console.warn("[superagent] weixin source enabled but allowlist is empty; not starting (unsafe)"); return null; }
    return new WeixinSource({ account, allowUsers, inboxDir: imInboxDir });
  }

  const weixinLogin = new WeixinLogin({
    loadAccount: loadWeixinAccount,
    onConfirmed: async (account) => {
      await saveWeixinAccount(account);
      await queueImSync(async () => {
        const next = await wantedWeixin(current);
        if (!next) { await im.stopChannel("weixin"); weixinSource = null; return; }
        weixinSource = next;
        await im.register(next).catch((e) => console.error("[superagent] IM source failed to start", e));
      });
    },
  });

  async function weixinStatus(): Promise<WeixinStatus> {
    const a = await loadWeixinAccount();
    return { account: a ? { botId: a.botId, userId: a.userId ?? null, savedAt: a.savedAt } : null, login: weixinLogin.snapshot(), source: weixinSource && im.has("weixin") ? weixinSource.status() : null };
  }

  server.handle(superagentWeixinStatusRpc, withPrime(() => weixinStatus()));
  server.handle(superagentWeixinAccountRpc, withPrime(async ({ action, code }) => {
    if (action === "login") await weixinLogin.start();
    else if (action === "verify") weixinLogin.verify(code ?? "");
    else if (action === "cancel") weixinLogin.cancel();
    else if (action === "logout") { weixinLogin.cancel(); await queueImSync(async () => { await im.stopChannel("weixin"); weixinSource = null; await clearWeixinAccount(); }); }
    return weixinStatus();
  }));

  const imSig = (v: SuperagentSettingsValues) => JSON.stringify([
    v.feishuEnabled, v.feishuAppId, v.feishuAppSecret, v.feishuAllowUsers, v.feishuAllowChats, v.feishuObserve,
    v.qqEnabled, v.qqEndpoint, v.qqToken, v.qqAllowUsers, v.qqAllowGroups, v.qqObserve,
    v.dingtalkEnabled, v.dingtalkClientId, v.dingtalkClientSecret, v.dingtalkAllowUsers, v.dingtalkAllowChats,
    v.wecomEnabled, v.wecomBotId, v.wecomSecret, v.wecomAllowUsers, v.wecomAllowChats, v.weixinEnabled, v.weixinAllowUsers,
  ]);

  async function syncImSources(): Promise<void> {
    const v = current, al = parseAllowlist;
    const specs: [ImSource["channel"], boolean, boolean, string, string[], string[], () => ImSource][] = [
      ["feishu", v.feishuEnabled, Boolean(v.feishuAppId && v.feishuAppSecret), "appId/appSecret missing", al(v.feishuAllowUsers), al(v.feishuAllowChats), () => new FeishuSource({ appId: v.feishuAppId, appSecret: v.feishuAppSecret, allowUsers: al(v.feishuAllowUsers), allowChats: al(v.feishuAllowChats), observeGroups: v.feishuObserve, inboxDir: imInboxDir })],
      ["qq", v.qqEnabled, Boolean(v.qqEndpoint), "endpoint missing", al(v.qqAllowUsers), al(v.qqAllowGroups), () => new QqSource({ endpoint: v.qqEndpoint, token: v.qqToken, allowUsers: al(v.qqAllowUsers), allowGroups: al(v.qqAllowGroups), observeGroups: v.qqObserve })],
      ["dingtalk", v.dingtalkEnabled, Boolean(v.dingtalkClientId && v.dingtalkClientSecret), "clientId/clientSecret missing", al(v.dingtalkAllowUsers), al(v.dingtalkAllowChats), () => new DingtalkSource({ clientId: v.dingtalkClientId, clientSecret: v.dingtalkClientSecret, allowUsers: al(v.dingtalkAllowUsers), allowChats: al(v.dingtalkAllowChats), inboxDir: imInboxDir })],
      ["wecom", v.wecomEnabled, Boolean(v.wecomBotId && v.wecomSecret), "botId/secret missing", al(v.wecomAllowUsers), al(v.wecomAllowChats), () => new WecomSource({ botId: v.wecomBotId, secret: v.wecomSecret, allowUsers: al(v.wecomAllowUsers), allowChats: al(v.wecomAllowChats), inboxDir: imInboxDir })],
    ];
    const wanted = new Map<string, Promise<void>>();
    for (const [ch, enabled, credsOk, msg, u, c, make] of specs) {
      if (!enabled) continue;
      if (!credsOk) { console.warn(`[superagent] ${ch} source enabled but ${msg}; not starting`); continue; }
      if (!u.length && !c.length) { console.warn(`[superagent] ${ch} source enabled but allowlists are empty; not starting (unsafe)`); continue; }
      wanted.set(ch, im.register(make()));
    }
    const wx = await wantedWeixin(v);
    if (wx) { weixinSource = wx; wanted.set("weixin", im.register(wx)); }
    for (const ch of ["feishu", "qq", "dingtalk", "wecom", "weixin"] as const) {
      if (!wanted.has(ch)) { await im.stopChannel(ch); if (ch === "weixin") weixinSource = null; }
    }
    for (const start of wanted.values()) await start.catch((e) => console.error("[superagent] IM source failed to start", e));
  }

  let lastSig = imSig(current);
  const onSettings = (state: { status: string; values?: SuperagentSettingsValues }) => {
    if (stopping || state.status !== "ready" || !state.values) return;
    current = state.values;
    const sig = imSig(current);
    if (sig !== lastSig) { lastSig = sig; void queueImSync(syncImSources); }
  };
  void settings.read().then(onSettings);
  const unsubSettings = settings.subscribe(onSettings);

  const hooks = [
    server.addHook("agent.open.before", ({ request }, ctx) => trackHook(async () => { engine.prime(ctx.paseo); return agentToolTransform(request); })),
    server.addHook("agent.permission.before", ({ agent, request }, ctx) => trackHook(async () => {
      engine.prime(ctx.paseo);
      await store.ready;
      const role = engine.orchestrationRole(agent.id), decision = orchestrationPermission(role, request);
      if (!decision) { if (role === "worker") await engine.syncWorkerPermissions(agent.id); return; }
      await ctx.paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: decision }).catch((e) => console.error("[superagent] permission response failed", e));
    })),
    server.addHook("agent.permission.after", ({ agent, requestId, resolution }, ctx) => trackHook(async () => { engine.prime(ctx.paseo); await store.ready; await engine.workerPermissionResolved(agent.id, { requestId, resolution }); })),
    server.addHook("agent.turn.after", ({ agent, outcome }, ctx) => trackHook(async () => { engine.prime(ctx.paseo); await engine.onWorkerTurnAfter(agent.id, outcome); })),
    server.addHook("agent.create.after", (_p, ctx) => trackHook(async () => { engine.prime(ctx.paseo); })),
    server.addHook("workspace.create.after", (_p, ctx) => trackHook(async () => { engine.prime(ctx.paseo); })),
  ];

  return () => {
    if (cleanupPromise) return cleanupPromise;
    stopping = true;
    dispatchEndpoint = null;
    for (const remove of hooks) remove();
    unsubSettings();
    weixinLogin.cancel();
    im.setHandler(() => {});
    im.setDropHandler(() => {});
    cleanupPromise = (async () => {
      const hooksDone = Promise.all([...activeHooks]);
      const results = await Promise.allSettled([
        startingMcp.then((endpoint) => endpoint?.stop()),
        imSyncChain.then(() => im.stopAll()),
        engine.stop(),
      ]);
      await hooksDone;
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    return cleanupPromise;
  };
};

export default contribute;

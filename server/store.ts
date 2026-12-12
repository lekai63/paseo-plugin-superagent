import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { emptyState, SuperagentStateSchema, type SuperagentState } from "../shared/model";

const MAX_TRIGGERS = 300;
const MAX_DECISIONS = 200;
const MAX_CLOSED_THREADS = 40;
const MAX_IM_RECEIPTS = 2000;

export function resolvePaseoHome(): string {
  const cfg = process.env.PASEO_HOME?.trim();
  const expanded = cfg
    ? cfg.startsWith("~/") ? path.join(homedir(), cfg.slice(2)) : cfg === "~" ? homedir() : cfg
    : null;
  return path.resolve(expanded ?? path.join(homedir(), ".paseo"));
}

export const stateFilePath = (): string => path.join(resolvePaseoHome(), "plugin-data", "superagent", "state.json");

export class SuperagentStore {
  private state: SuperagentState = emptyState();
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private listeners = new Set<() => void>();
  readonly ready: Promise<void>;

  constructor() {
    this.load();
    this.ready = Promise.resolve();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.error("[superagent] state change listener failed", error); }
    }
  }

  load(): void {
    if (this.loaded) return;
    try {
      const raw = readFileSync(stateFilePath(), "utf-8");
      this.state = SuperagentStateSchema.parse(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        const code = (error as NodeJS.ErrnoException)?.code;
        const category = typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : "INVALID_STATE";
        throw new Error(`Superagent state load failed (${category}); preserve and repair state.json before reloading`);
      }
      this.state = emptyState();
    }
    this.loaded = true;
  }

  get(): SuperagentState {
    return this.state;
  }

  async update(mutator: (state: SuperagentState) => void): Promise<SuperagentState> {
    return this.enqueueUpdate(mutator, false);
  }

  async durableUpdate(mutator: (state: SuperagentState) => void): Promise<SuperagentState> {
    return this.enqueueUpdate(mutator, true);
  }

  private async enqueueUpdate(mutator: (state: SuperagentState) => void, publishAfterPersist: boolean): Promise<SuperagentState> {
    await this.ready;
    const write = this.writeChain.then(async () => {
      const next = publishAfterPersist ? structuredClone(this.state) : { ...this.state };
      mutator(next);
      trim(next);
      if (publishAfterPersist) {
        await persist(next);
        this.state = next;
        this.changed();
        return;
      }
      this.state = next;
      this.changed();
      await persist(next);
    });
    this.writeChain = write.catch((error) => { console.error("[superagent] state persist failed", error); });
    return write.then(() => this.state);
  }

  patchInMemory(mutator: (state: SuperagentState) => void): void {
    if (!this.loaded) throw new Error("Superagent state is not loaded");
    const next = { ...this.state };
    mutator(next);
    this.state = next;
    this.changed();
  }

  async flush(): Promise<void> {
    await this.ready;
    await this.writeChain;
  }
}

async function persist(state: SuperagentState): Promise<void> {
  const file = stateFilePath();
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf-8");
  await rename(tmp, file);
}

function trim(state: SuperagentState): void {
  state.imReceipts = state.imReceipts.slice(-MAX_IM_RECEIPTS);
  const liveReqs = new Set(state.tickets.flatMap((k) => (k.pendingRequests ?? [])
    .map((r) => JSON.stringify([k.id, k.workerAgentId, r.id]))));
  const keepDelivery = (d: SuperagentState["imDeliveries"][number]) =>
    d.status !== "sent" || (d.workerRequest && liveReqs.has(JSON.stringify([d.workerRequest.ticketId, d.workerRequest.agentId, d.workerRequest.requestId])));
  state.imDeliveries = [
    ...state.imDeliveries.filter(keepDelivery),
    ...state.imDeliveries.filter((d) => !keepDelivery(d)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 40),
  ];
  if (state.triggers.length > MAX_TRIGGERS) {
    const keep = state.triggers.filter((t) => t.status === "pending");
    const done = state.triggers.filter((t) => t.status !== "pending")
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, MAX_TRIGGERS - keep.length);
    state.triggers = [...keep, ...done];
  }
  if (state.decisions.length > MAX_DECISIONS) {
    state.decisions = state.decisions.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_DECISIONS);
  }
  const closed = state.threads
    .filter((t) => t.state === "closed" && !state.imDeliveries.some((d) => d.threadId === t.id && d.status !== "sent"))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (closed.length > MAX_CLOSED_THREADS) {
    const drop = new Set(closed.slice(MAX_CLOSED_THREADS).map((t) => t.id));
    state.threads = state.threads.filter((t) => !drop.has(t.id));
    state.tickets = state.tickets.filter((k) => !drop.has(k.threadId));
    state.triggers = state.triggers.filter((tr) => !tr.threadId || !drop.has(tr.threadId));
    state.decisions = state.decisions.filter((d) => !drop.has(d.threadId));
    state.pendingActions = state.pendingActions.filter((a) => !drop.has(a.threadId));
  }
}

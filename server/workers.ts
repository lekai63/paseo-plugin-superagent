import { join } from "node:path";
import type { PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import { beijingDate, slugify, TICKET_LABEL, type Ticket } from "../shared/model";
import { isPiProviderSelection, PI_PERMISSION_MODE_ENV } from "../shared/pi-modes";
import { bounded } from "./deadline";

const WORKER_ROLE = [
  "You are a Worker agent executing one ticket of a super-agent orchestration layer.",
  "Do the work described in the mandate.",
  "When the work is done, your final message is the REPORT for the orchestrator:",
  "state what was done, key changes, verification (tests/commands run), and remaining risks.",
  "The report's FIRST LINE must be one self-contained conclusion sentence: the verdict plus its",
  "key entities (paths, ids, commands) — only the beginning of the report reaches the Router as",
  "a stub, and that first line is what its keyword recall matches on.",
  "Keep the report under 300 words. If you are blocked, say precisely what you need.",
  "Permission requests and structured questions are forwarded to the Router, which can answer",
  "from existing authorization/context or relay them to the human. Wait for the response; do not",
  "repeat the request or treat an unrelated follow-up as approval.",
  "Follow-up messages may arrive while you work. One prefixed \"[thread thr_…]\" comes from another",
  "conversation the Router asked you to follow as well; your report reaches that conversation too.",
  "Your session may provide two orchestration tools (skip them if they are absent; with the pi",
  "provider they are MCP tools reached through a codemode script, listed under the mcp_servers",
  "section of your system prompt):",
  "- superagent_unsubscribe — stop routing future follow-up messages directly to you; the Router",
  "  evaluates them instead. Call it when later messages are no longer yours to answer (for",
  "  example a one-shot task once its report is delivered). Pass `threadId` to leave only one",
  "  followed conversation.",
  "- superagent_handback — return a message you received to the Router because it belongs",
  "  elsewhere (off-topic for your ticket, another worker's domain, or needs a human-facing",
  "  reply); quote or summarize it in `text` and set `unsubscribe` to also stop future",
  "  direct deliveries. After a handback, continue with your own ticket.",
];

const WORKER_SYSTEM_PROMPT = [
  ...WORKER_ROLE,
  "You execute inside your OWN isolated workspace; your current working directory is the authoritative copy of the repository for this ticket.",
  "When the mandate names an absolute path from the base repository, that file means the SAME file inside YOUR working directory — never edit the original checkout outside it.",
].join("\n");

const SPECULATIVE_NOTICE = [
  "[Speculative background attempt]",
  "Nobody asked for this ticket: the orchestrator started it on its own initiative to save the humans time. Work silently — do not message, mention, or notify anyone, and do not push, open pull requests, or change shared systems unless the mandate explicitly allows it; keep changes inside your workspace. Your report's FIRST LINE must start with exactly one of:",
  "  DELIVER: <conclusion> — you confirmed the problem/opportunity and have a simple, verified result worth a human's attention (say where the fix or output is);",
  "  DISCARD: <reason> — you could not confirm it, found no simple result, or it is not worth interrupting anyone. Discarded results are dropped silently.",
  "When in doubt, DISCARD.",
].join("\n");

export function taskDirectory(workingDir: string, ticket: Pick<Ticket, "id" | "title" | "createdAt">): string {
  const date = beijingDate(new Date(ticket.createdAt || Date.now())).replace(/-/g, "");
  return join(workingDir, "tasks", `${date}-${slugify(ticket.title, 24)}-${ticket.id.slice(-6)}`);
}

export function composeWorkerPrompt(
  ticket: Pick<Ticket, "id" | "title" | "mandate" | "createdAt"> & { speculative?: boolean | null },
  workingDir: string,
  isolation: "worktree" | "shared",
  instructionFiles: string[] = [],
): string {
  let environment: string;
  if (isolation === "worktree") {
    environment = [
      `[Execution environment] You are in an ISOLATED worktree workspace: a fresh copy of the repository at ${workingDir}, on its own branch.`,
      `Your current working directory IS that copy. Absolute paths into ${workingDir} in the mandate refer to the same file INSIDE your working directory.`,
      `Do not edit the original checkout at ${workingDir}.`,
    ].join("\n");
  } else {
    const taskDir = taskDirectory(workingDir, ticket);
    const lines = [`[Execution environment] You are working in the shared directory ${workingDir}; other workers use it concurrently.`];
    if (instructionFiles.length > 0) {
      lines.push(
        `This directory has its own project instructions: ${instructionFiles.map((n) => join(workingDir, n)).join(", ")}. Read them if they are not already in your context.`,
        "Their rules on where outputs go take priority: file everything you create, download or generate the way they prescribe, and make any index or registry updates they require.",
        `Only if they do not say where this ticket's outputs belong, use ${taskDir} (create it if it does not exist).`,
        "Do not modify unrelated existing files.",
      );
    } else {
      lines.push(
        `Your task directory is ${taskDir} — create it if it does not exist and put every file you create, download or generate for this ticket inside it.`,
        "You may read anything you need elsewhere, but only modify files outside your task directory when the mandate explicitly names them.",
      );
    }
    lines.push("In your final report, state where you put the outputs.");
    environment = lines.join("\n");
  }
  const speculative = ticket.speculative ? `\n\n${SPECULATIVE_NOTICE}` : "";
  return `[Worker instructions]\n${WORKER_ROLE.join("\n")}\n\n${environment}${speculative}\n\n# Ticket: ${ticket.title}\n\n${ticket.mandate}`;
}

export interface WorkerLaunch {
  agentId: string;
  workspaceId: string | null;
  branchName: string | null;
  ownsWorkspace: boolean;
}

export interface WorkerLaunchEnv {
  modeId?: string;
  thinkingOptionId?: string;
  workingDir: string;
  isolation: "worktree" | "shared";
  instructionFiles: string[];
  sharedWorkspace: PaseoWorkspaceHandle | null;
  background: boolean;
  attempt?: number;
}

type WorkspaceHandle = Awaited<ReturnType<PaseoApi["workspaces"]["create"]>>;

async function resolveActualBranch(workspace: WorkspaceHandle, requested: string): Promise<string> {
  const read = (d: Awaited<ReturnType<WorkspaceHandle["refresh"]>>) => d?.gitRuntime?.currentBranch?.trim() || null;
  try { return read(workspace.current()) ?? read(await workspace.refresh()) ?? requested; } catch { return requested; }
}

export async function launchWorker(paseo: PaseoApi, provider: string, ticket: Ticket, env: WorkerLaunchEnv): Promise<WorkerLaunch> {
  if (!provider) throw new Error("worker provider is not configured");
  if (!env.workingDir) throw new Error("working directory is not configured");
  const suffix = env.attempt && env.attempt > 1 ? `-a${env.attempt}` : "";
  const branchName = env.isolation === "worktree" ? `superagent/${slugify(ticket.title, 24)}-${ticket.id.slice(-6)}${suffix}` : null;
  let workspace: WorkspaceHandle;
  let ownsWorkspace: boolean;
  try {
    if (env.isolation === "worktree" && branchName) {
      workspace = await paseo.workspaces.create({
        title: ticket.title,
        background: env.background,
        source: { kind: "worktree", cwd: env.workingDir, action: "branch-off", branchName },
      });
      ownsWorkspace = true;
    } else if (env.sharedWorkspace) {
      workspace = env.sharedWorkspace;
      ownsWorkspace = false;
    } else {
      throw new Error("shared isolation requires a shared workspace");
    }
  } catch (error) {
    throw new Error(`worker workspace creation failed (base ${env.workingDir}, isolation ${env.isolation}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  try {
    const piMode = isPiProviderSelection(provider) ? env.modeId : undefined;
    const agent = await workspace.agents.create({
      config: {
        provider,
        ...(env.modeId && !piMode ? { modeId: env.modeId } : {}),
        ...(env.thinkingOptionId ? { thinkingOptionId: env.thinkingOptionId } : {}),
        systemPrompt: WORKER_SYSTEM_PROMPT,
      },
      ...(piMode ? { env: { [PI_PERMISSION_MODE_ENV]: piMode } } : {}),
      title: ticket.title,
      prompt: composeWorkerPrompt(ticket, env.workingDir, env.isolation, env.instructionFiles),
      labels: { [TICKET_LABEL]: ticket.id },
      metadata: { "superagent.ticketId": ticket.id, "superagent.threadId": ticket.threadId },
      background: env.background,
    });
    const actualBranch = branchName ? await resolveActualBranch(workspace, branchName) : null;
    return { agentId: agent.id, workspaceId: workspace.id, branchName: actualBranch, ownsWorkspace };
  } catch (error) {
    if (ownsWorkspace) await workspace.archive().catch((e) => console.error("[superagent] failed launch workspace archive failed", e));
    throw new Error(`worker agent creation failed (provider "${provider}"): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function harvestReport(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const payload = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 60 });
    for (const entry of payload.entries.filter((e) => e.item.type === "assistant_message").sort((a, b) => b.seqStart - a.seqStart)) {
      if (entry.item.type === "assistant_message" && entry.item.text?.trim()) return entry.item.text.trim();
    }
    return null;
  } catch (error) {
    console.error("[superagent] harvest report failed", error);
    return null;
  }
}

export async function retireWorker(paseo: PaseoApi, ticket: Ticket, includeWorkspace: boolean): Promise<void> {
  if (ticket.workerAgentId) {
    const id = ticket.workerAgentId;
    await bounded(() => paseo.agents.ref(id).archive(), "Worker archive")
      .catch((e) => console.error("[superagent] worker archive failed", e));
  }
  if (includeWorkspace && ticket.workspaceId && ticket.ownsWorkspace) {
    const id = ticket.workspaceId;
    await bounded(() => paseo.workspaces.ref(id).archive(), "Worker workspace archive")
      .catch((e) => console.error("[superagent] workspace archive failed", e));
  }
}

export const isOrchestrationAgent = (labels: Record<string, string> | undefined): boolean => Boolean(labels?.[TICKET_LABEL]);

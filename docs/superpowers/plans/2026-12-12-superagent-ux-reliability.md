# Superagent UX and Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Superagent safer to reload and more usable by adding persistent tab names, message resend, and terminal Worker retries that preserve attempt history.

**Architecture:** Keep the existing synchronous Paseo contribution entry and JSON state store. Cleanup remains synchronous at entry but returns an idempotent Promise; durable user actions use existing RPCs and state updates. Chat tabs store a small title map, resend creates a new manual trigger in the same thread, and a terminal ticket archives its current Worker snapshot before starting a fresh Worker attempt.

**Tech Stack:** TypeScript, Zod, React Native UI, Paseo RPCs, Node.js test runner.

---

## Scope and files

- Lifecycle: `index.server.ts`, `tests/state-events.test.mjs`.
- Tab names: `shared/chat-tabs.ts`, `shared/rpc.ts`, `client/chat-tabs-store.ts`, `client/chat-tab-bar.tsx`, `client/chat-screen.tsx`, locale files, chat-tab tests.
- Resend: `shared/rpc.ts`, `server/engine.ts`, `client/chat-screen.tsx`, `client/chat-messages.tsx`, `shared/chat.ts`, lifecycle tests.
- Worker attempts: `shared/model.ts`, `server/engine.ts`, `client/chat-sidebar.tsx`, locales, store/lifecycle tests.
- Documentation: `docs/plan/superagent-reliability.md`, `docs/architecture.md`, `docs/architecture-EN.md`, `README-CN.md` only where behavior is user-visible.

## Task 1: Fix async plugin cleanup race

- [x] Add a test proving cleanup returns a Promise and is idempotent; add a test harness for an endpoint that resolves after cleanup starts.
- [x] Run the focused test and confirm it fails because current cleanup returns `undefined` and does not await startup.
- [x] Track the MCP start Promise, set a stopping flag, close an endpoint that resolves after stopping, and return one cleanup Promise that awaits MCP, IM, and engine shutdown.
- [x] Run `tests/state-events.test.mjs` and `npm run typecheck`.

## Task 2: Persistent tab titles

- [x] Add shared tests for default titles, custom title save, trim/limit behavior, and deletion on close/prune.
- [x] Run the shared test and confirm the current `ChatTabs` shape cannot store titles.
- [x] Extend `ChatTabs` with `titles: Record<string,string>.default({})`; update helpers and `sameChatTabs`.
- [x] Update the tab store, bar, and screen with an accessible edit/save/cancel control; use existing TextInput/Button patterns and debounce persistence.
- [x] Run tab/model tests and typecheck.

## Task 3: Resend a user message

- [x] Add a failing RPC/engine test for resending only a manual UI trigger into the same thread with a new trigger ID and current routing behavior.
- [x] Reject missing, non-user, non-manual, IM, or cross-thread triggers.
- [x] Implement `superagent.resend_trigger`, server handler, and a message-row resend action with pending/error feedback.
- [x] Run focused lifecycle tests and typecheck.

## Task 4: Fresh Worker attempt with history

- [x] Add a failing test showing terminal retry preserves the old Worker snapshot, clears the current Worker, starts a new Worker, and rejects active/waiting retry.
- [x] Add a defaulted `attemptHistory` schema with the minimum Worker/workspace/status/error/report fields.
- [x] Archive the current snapshot before resetting the ticket and launching; keep old IDs and logs, and ensure a new Worker is created.
- [x] Display attempt count/history in the ticket UI without changing existing cancel/cleanup behavior.
- [x] Run lifecycle/store tests and typecheck.

## Task 5: Final review, docs, commit, push, install

- [x] Run `npm test`, `npm run typecheck`, `npm run pack:check`, `git diff --check`, and document counts/log paths.
- [x] Run an independent read-only review and fix P1 cleanup hook race; retain the required old workspace behavior and fix the P2 dirty-state loss.
- [x] Verify no secrets, placeholders, skipped tests, or unrelated changes.
- [x] Commit the implementation on `fix/superagent-reliability`.
- [x] Push the branch to its configured remote after confirming the exact branch and remote.
- [ ] Install the current local plugin into Paseo using the repository's documented command; blocked by daemon `0.20.2` versus plugin requirement `>=0.20.3`.
- [x] Verify the existing plugin is running and clean up any test-only processes/resources; existing installed commit remains `479d2f13`.

审查修复（2026-12-12）：`index.server.ts` 追踪已进入的异步生命周期 hook，cleanup 与 MCP/IM/engine 停止并行启动且等待 hook 完成；cleanup 开始后新 hook 不再执行。`client/chat-tabs-store.ts` 在连续保存失败后保留 dirty，避免服务端旧快照覆盖本地标题。新增回归测试后 `npm test` 为 434/434，`npm run typecheck`、`npm run pack:check`、`git diff --check` 通过。独立审查剩余 P2（旧 workspace 保留）与需求一致，不修复。

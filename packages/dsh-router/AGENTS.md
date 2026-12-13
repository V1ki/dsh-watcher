# `@local/dsh-router` (`packages/dsh-router/AGENTS.md`)

Follow the repository-root [`AGENTS.md`](../../AGENTS.md) plus these package-level technical contracts.

## Documentation Split Rule

- **Implementation contracts stay here**: Any change to router tables, triage guardrails, `OwnerSessionBridge`, `RouterApprovals`, `tools/pre-execute`, attention policy, worker dispatch, tools, or `/local-router/*` routes MUST update this `AGENTS.md`.
- **Human-facing docs stay plain**: Only when user-visible behavior, WeChat command UX, or safety boundaries change, sync [`../../docs/03-微信上怎么指挥它.md`](../../docs/03-微信上怎么指挥它.md) (and [`../../docs/06-安全护栏怎么兜底.md`](../../docs/06-安全护栏怎么兜底.md) for safety changes) per root `AGENTS.md` §3.

## Ownership & Storage (`src/db.ts`, `src/index.ts`)

- Layer-3 Super-agent brain (`id: router`, `inject: ['hub']`), sidebar **「Router」** (order `10`, 4 tabs: 待处理与分诊 / 提醒队列 / 注意力与作息 / 效果统计与快车道); `src/client.ts` compiles via `tsconfig.client.json` as classic IIFE `lib/client.js`.
- Dedicated SQLite database: `~/.dsh/storages/router/state.sqlite` (WAL, `STRICT` tables, `0600`).
- **5 tables**: `router_meta`, `router_decisions`, `router_notifications`, `router_approvals`, `router_task_uses` (first boot read-only migrates legacy `wxarc` `wechat_approvals`, marking orphaned `pending` rows `cancelled`).
- Subscribes ONLY to `hub.onUnclaimedEvent(...)`, `hub.onThreadLifecycle(...)`, `hub.registerAdminWechatHandler(...)`, `hub.onAdminMediaPending(...)`, and Worker `router_report_result`; already-subscribed threads bypass Router via Hub Fast Path.

## `AgentPreset` Compositions & Legacy Session Migration (`cordis.patch.yml`, `src/worker-dispatcher.ts`, `src/owner-session.ts`, `src/service.ts`)

- Declares 3 `@deepseek-ai/dsh-agent-preset` entries in `cordis.patch.yml`:
  - `router-owner` (`preset-router-owner`): slim owner assistant composition (`persona` with empty `prefix: ""` so `router-owner-session` serves as the single unified Chinese persona, `includeRuntimeContext: false`, `time-context`, `tool-bash`, `tool-fs`, `tool-fs-search`, `tool-web`, `compaction`; excludes `goal`, `schedule`, `workflow`, `present`, `ask-user`).
  - `router-worker-readonly` (`preset-router-worker-readonly`): read-only investigation Worker (`tool-bash` constrained by OS `read-only` sandbox + `isReadOnlyBash`, `tool-fs` with `read: true`, `readImage: true`, `write: false`, `edit: false`, plus `tool-fs-search`, `tool-web`, `compaction`).
  - `router-worker-act` (`preset-router-worker-act`): workspace-write execution Worker (enables `write`/`edit`, `tool-bash`, `tool-jobs`, `tool-fs-search`, `tool-web`, `compaction`).
- **In-place legacy migration & host prompt shadowing (`ensureSessionAgentPreset`, `shadowDesktopDeliverablePrompt`)**: for both newly created and pre-existing idle sessions, reconciles live scope via `agentPresets.recompose(agent.ctx, presetId)`, appends `agent-preset/selected` to JSONL so cold reloads retain the preset, and shadows irrelevant Web-GUI host sections/contexts (`ui:deliverable-file-references`, `harness:source`, `app:web-surface`, plus `harness:identity` and `file-reference` on `router-owner`). Runs automatically on boot (`warmupWorkerPrincipalsAsync` for persisted `owner_session` and active Workers) and on `ensureSession` / `dispatchWorker` / `sendWorkerFollowup` (upgrading `router-worker-readonly` -> `router-worker-act` + `workspace-write` when the owner replies via `#编号`).

## `OwnerSessionBridge` (`src/owner-session.ts`)

- Persists unique `router_meta['owner_session_id']` in isolated empty workspace `~/.dsh/workspaces/router-owner` with `router-owner` agent preset and `workspace-write` permission preset; startup pre-warms `owner_session` (`tier: 3`) and all historical Worker principals.
- **One-time history seeding**: keyed by `router_meta['owner_session_history_seeded']`; on initial session creation/recovery silently injects up to **~25** recent chronological owner DM messages (filtering out `DSH 有一项操作需要你确认：` approval noise) and immediately clears `turnPrivateRead`.
- Uses `unwrapResolvedAgent` for DSH agent compatibility, `AbortSignal` combining lifecycle abort + **30s** prompt timeout (`OWNER_PROMPT_TIMEOUT_MS = 30_000`), **1500ms** text burst-merge debounce (`DEFAULT_OWNER_DEBOUNCE_MS = 1500`), and **12s** adaptive media-only caption grace (`DEFAULT_OWNER_MEDIA_CAPTION_DEBOUNCE_MS = 12_000`, snapping back to `debounceMs` once follow-up text arrives so photo + caption merge into 1 turn).
- **Pending media hold & chronological merge**: subscribes to `hub.onAdminMediaPending(id, pending)` -> `holdPendingMedia(id)` / `releasePendingMedia(id)` with per-hold `.unref()` safety auto-release timer (`pendingMediaHoldMaxMs`, default `130_000` ms). Active holds defer ordinary `OwnerSessionBridge` text flushes without blocking urgent 0-LLM commands (`approvals.consume`, `LIST_COMMANDS`, `#编号`, quoted task card); releasing the last hold re-schedules the debounce timer, and `flushPendingMessages` stably sorts merged messages by ascending finite numeric `seq`. When `imageThumbnailOnly === true`, `formatOwnerMessage` appends a low-res thumbnail degradation notice.
- When a media-only turn completes, `finalizeTurn` checks the next owner message batch before calling the transport. A same-chat plain caption suppresses the still-unsent output and carries a one-turn notice into the same session. Do not resubmit the media, replay tool effects, reorder reminders, attach the notice to a memo or retract an in-flight send.
- Owner memo prompts use the subject, optional bounded background and matched source without serializing recentMessages. Owner memo turns enter the same FIFO as debounced inbound batches and observe pending media holds. The receiver validates the controller DM, rejects conflicting room/session bindings, denies tool calls during the memo turn, sends plain text with `memo-nudge:<memoId>`, and consumes `ignore` without a send. `router_meta[owner_memo:<memoId>]` retains confirmed and deliberately suppressed outcomes so ingestion retries cannot duplicate a prompt, and `router_meta[owner_memo_reply:<memoId>]` caches generated reminder text prior to GUI send so transient send failures or restarts resend without re-prompting the LLM (cleared on confirmed send or `ignore`). Confirmed direct sends inject silent receipts with bounded key deduplication; approval notices redact the code.
- Every pushed notification or batch summary silently calls `agent.inject()` with a 1-line receipt (`[已推送给主人] [#<shortId>] ...`); turn completion replies via idempotent `router-owner-reply:<turnId>` and clears `turnPrivateRead`.

## 4-Level Triage & Hard Guardrails (`src/triage.ts`)

- Levels: `ignore` | `inform` | `prepare` | `act`. LLM default `maxTokens: 2400`; on invalid JSON retries once with strict JSON-only instruction; persistent failure logs bounded (`≤ 200` chars) warning and enters **fail-open** (open non-bot `github.issue.updated`/`github.pr.updated` escalates to `prepare`; closed/merged stays `inform`).
- **Programmatic guardrails always override LLM**:
  - `actor.isBot === true` -> `ignore` (restorable via 1-click 「仍然通知」 `POST /local-router/decisions/:id/restore`).
  - Urgent events are NEVER ignored.
  - `untrusted` trust level is capped at `prepare`.

## `RouterApprovals` & `tools/pre-execute` Guardrails (`src/approvals.ts`, `src/task-permissions.ts`, `src/service.ts`)

- **8-hex-char confirmation code**, default **15-minute TTL** (`15 * 60_000`): supports `确认 <8位码>` (single use), `批准本轮任务 <8位码>` (scoped task reuse), and `拒绝 <8位码>`. When `outcome === 'allowed-once'`, `RouterApprovals.request()` mints a single-use, args-bound `hub.grantToolCallApproval({ sessionId, callId, toolName, args })` for confirmed calls.
- **High-risk-only confirmation principle for `owner_session`**:
  - **`OWNER_SAFE_READ_TOOLS` (34 tools, pass without confirmation)**: `read`, `read_file`, `read_image`, `grep`, `glob`, `find`, `ls`, `list_dir`, `vault_search`, `vault_context`, `router_tasks`, `router_send_to_task`, `watch_list`, `watch_update`, `watch_cancel`, `watch_stage_draft`, `github_stage_reply`, `github_stage_review`, `wxarc_status`, `wxarc_messages`, `wxarc_targets`, `wxarc_nas_search`, `wxarc_read_media`, `wxarc_sticker_search`, `wxarc_sticker_library`, `watcher_memo_add`, `watcher_memo_list`, `watcher_memo_cancel`, `web_search`, `ask_user_question`, `job_output`, `todoread`, `todowrite`, `skill` (`taskReusable` admits `wxarc_sticker_library` only for read actions `list`/`search`/`stats`).
  - **`isReadOnlyBash`**: allows `SAFE_COMMANDS` and read-only `git` subcommands (`status`, `log`, `diff`, `show`, `branch`, `rev-parse`, `ls-files`, `describe`, `tag`, rejecting write flags and `--ext-diff`/`--output`).
  - **Direct owner WeChat send**: `wxarc_proactive_send` is handled before the role early-return (after the `ownerSession.isMemoTurn()` deny check) and returns `{ kind: 'allow' }` without confirmation for verified top-level `owner_session` or `interactive` sessions (`tier === 3`, `delegationDepth === 0`, `!isSubagent`) across all WeChat targets (owner DM, contacts, and groups), while returning `{ kind: 'deny' }` for `external_chat`, `worker`, `unknown`, downgraded `tier !== 3`, and all subagents.
  - **3 mandatory confirmation triggers**: (1) destructive/install/privilege/system-changing `bash` (`needsOperationConfirmation` or `require_escalated`); (2) file write/edit outside `~/.dsh/workspaces/router-owner`; (3) `web_fetch` while `hub.isTurnPrivateRead(sessionId)` is true.
- **Tainted Worker exfiltration block**: `tools/pre-execute` hard-denies `web_fetch`, `web_search`, and `sandbox_permissions === 'require_escalated'` for any tainted Worker (and its subagents).

## Attention Policy, 0-LLM Dispatch & Lifecycle (`src/policy.ts`, `src/worker-dispatcher.ts`, `src/service.ts`)

- **Focus-lock-free schedule routing**: daily periods `work` / `off_hours` / `quiet` (no weekend restriction; default night quiet hours `23:00`–`06:30` with `quietHoursEnabled: true`, `quietDest: 'defer'`, `computeNextQuietEndIso`), presence `auto` (`WEB_ACTIVE_TTL_MS = 2min`) / `present` / `away`, urgent override, 「情境预演」 (`POST /local-router/preview`). Default/empty `wechatTarget` (`filehelper`) auto-aligns to wxarc `controllerId`. Boot migration re-persists normalized `router_meta['attention_policy']` (stripping legacy `workdays`/`weekendDest`) and deletes legacy `focused_decision_id`/`focused_decision_at`.
- **60s idempotent deferred queue (`tickDeferred`)**: never flushes during `'defer'` slots (e.g. night quiet hours); when destination flips to `'wechat'`, policy-deferred rows (`channel === 'defer'`) flush immediately while transport retries (`channel === 'wechat'`) obey backoff (`2min` initial on `routeNotification` failure, `5min` on `tickDeferred` failure). Before delivering, checks `hub.getThreadTerminalState?.(source, threadKey)` (also exposed via `reconcileTerminalDecisions()`) to auto-resolve closed threads & remove subscriptions, and expires `memo.time_nudge.due` items older than 2h. `routeNotification('web')` (non-suppressed) and `answerDecision()` clear prior `deferred` rows. When `≥ 3` WeChat reminders are queued (`BATCH_SUMMARY_THRESHOLD = 3`), merges them into 1 lock-free summary card; public tainted drafts prepend `PUBLIC_TAINT_WARNING_TEXT`.
- **0-LLM owner DM triage order**: (1) 8-char approval command -> `RouterApprovals`; (2) list command (`列表`/`还有啥`/`在忙啥`/`任务`/`list`); (3) `#编号` prefix (exact `shortId` first, then UUID prefix; view-only `#编号` never reopens `resolved`/`filtered`, reply-forwarding only reopens `resolved` when `workerSessionId` exists) or quoted `[#编号]` -> direct to target Worker with optional single-turn `setSessionTurnOverride(tier=3, 15min)` cleared on turn end; (4) 1500ms merged prompt -> `owner_session`.
- **Worker sandboxing & terminal cleanup**: Workers register `SessionPrincipal` by source tier (1 stranger / 2 work-private / 3 owner, parsing `github:owner/repo#N` into `boundRepo`), attach network-isolated sandboxes (`prepare -> read-only`, `act -> workspace-write`), and register `thread_subscriptions`. On `hub.onThreadLifecycle` (`closed`/`merged`/`ended`), automatically resolves open decisions, marks deferred notifications `read`, and clears `sessionTurnOverride`. Router UI fetches `/local-router/subscriptions?status=active`.

## Tools & `/local-router/*` Routes (`src/worker-dispatcher.ts`, `src/http-routes.ts`)

- **Tools (all require `delegationDepth === 0` and enforce step-time `when` predicates)**:
  - `router_report_result`: `when` admits only top-level `role === 'worker'` sessions (`conclusion ≤ 200` chars, never appends `changes`, optional `imagePath` PNG/JPEG ≤ 8MB, `draftText`, `blindspot`, `mode`; unique suffix `report:<ts>:<rand>`).
  - `router_tasks`, `router_send_to_task`: `when` admits only top-level `owner_session` / `interactive` sessions.
- **Routes**: `GET /local-router`, `GET /local-router/status`, `GET /local-router/decisions`, `POST /local-router/decisions/:id/(restore|dispatch|answer)`, `GET /local-router/notifications`, `POST /local-router/notifications/:id/read`, `GET|PUT /local-router/policy`, `POST /local-router/preview`, `GET /local-router/stats`, `GET|DELETE /local-router/subscriptions`, `POST /local-router/simulate-event`.

## Standards & Commands

- 100% strict TypeScript, strictly zero comments (`pnpm run check:comments`), zero external runtime npm dependencies.

```bash
pnpm --filter @local/dsh-router run build
pnpm --filter @local/dsh-router run test
node ../../scripts/check-no-comments.ts .
```

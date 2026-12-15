# `@local/dsh-trigger-memo` (`packages/dsh-trigger-memo/AGENTS.md`)

Follow the repository-root [`AGENTS.md`](../../AGENTS.md) plus these package-level technical contracts.

## Documentation Split Rule

- **Implementation contracts stay here**: Any change to memo modes, scheduling budgets, `idempotencyKey` rules, `SessionPrincipal`/`TargetDirectory` authorization, `VaultProvider('memo')`, or room tools MUST update this `AGENTS.md`.
- **Human-facing docs stay plain**: Only when user-visible behavior, memo scheduling expectations, or safety boundaries change, sync [`../../docs/05-待惦记便签怎么主动开口.md`](../../docs/05-待惦记便签怎么主动开口.md) per root `AGENTS.md` §3.

## Ownership & 3 Proactive Modes (`src/scheduler.ts`, `src/web-scout.ts`, `src/store.ts`)

- Cordis plugin (`id: trigger-memo`) implementing proactive memo triggers on Hub (`WatchSource` + trigger descriptor + read-only `VaultProvider('memo')`). Zero external runtime npm dependencies (`@local/dsh-hub`, Cordis, Schemastery, `dsh-scope` stay in `peerDependencies`).
- **3 trigger modes**:
  - `time_nudge` schedules one check inside the requested window. `news_followup` checks at 6–12 h intervals for up to 3 days. `long_watch` checks official releases every 3–7 days until confirmed or expired.
  - All WeChat modes resolve the primary `targetChatId` or canonical room key, read the chat atmosphere and call `triggerMemoNudge` with the subject and memo background and optional matched web source. An unavailable bridge defers the check. The Hub audit event carries `handledByWechatSession` only after queue confirmation.
  - `notifyWechatChatId` identifies a secondary owner DM for a cross-channel watch. Legacy copies of the primary ID are ignored when resolving the primary destination. Each secondary send re-verifies the current transport controller and submits a receipt to Router. Optional pings skip night hours and exhausted ambient budgets independently of the primary event.
  - Group quiet hours are 23:00–08:30 Asia/Shanghai. Checks resume at 08:30 plus 1–15 minutes. Only explicit owner DM schedules may run overnight. Pauses and busy chats defer by 2 minutes, bounded by expiry. Explicit group reminders can run on the final scheduler tick during a burst.
  - `watcher_memo_add.intent` is stored in `metadata_json.intent`. Missing intent defaults to ambient for news and explicit for scheduled reminders and long watches. Ambient checks serialize by room, check the calendar-day budget (one per Shanghai day, alternatively a rolling interval), and commit the budget, matched URL and memo status together after a confirmed queue or Hub ingestion. Web discovery never marks candidate URLs seen; when a matched `news_followup`/`long_watch` candidate is deferred (e.g. quiet hours or active chat), it is cached in `metadata.pendingCandidate`, reused on retry without re-scouting, and cleared on delivery or completion.

## Authorization & Cross-Room Owner Management (`src/tools.ts`)

- Authenticates via `hub.resolveSessionPrincipal(exec)`, hides `watcher_memo_*` from Workers and subagents at step assembly via `when` predicate (`!isSubagent && delegationDepth === 0 && role !== 'worker'`), and resolves target rooms uniquely via `hub.resolveTarget(...)` (`TargetDirectoryProvider`, keeping legacy `wxarcTargetDirectory` fallback). Missing or ambiguous targets are rejected (never silently falls back to DM). The legacy `currentRoomKey === null` bypass is permanently removed.
- **Strict role/tier locks**:
  - Subagents (`delegationDepth > 0`, `origin === 'subagent'`, `isSubagent`) and `unknown`/unauthenticated callers are always denied; unregistered top-level local DSH sessions resolve via Hub as `interactive (tier=3)`, so every external connector session MUST register its `SessionPrincipal` on Hub.
  - `external_chat` (group / non-owner DM) is hard-pinned to `boundRoomKey` (canonicalizing bare `@chatroom`/`wxid_` keys to `wechat:<chatId>`, healing legacy bare SQLite rows on boot, forcibly overriding `roomKey`/`targetChatId`, and denying `allRooms: true` and cross-room reads/writes).
  - Trusted `worker` may operate only on its own `boundThreadKey`, with `notifyWechatChatId` restricted to empty or verified owner `controllerId` (group IDs rejected); `untrusted` Workers cannot add or cancel memos.
  - Only top-level `tier === 3` (`owner_session` / local `interactive`) may manage memos across rooms via `TargetDirectoryProvider` or pass `allRooms: true`.
- `watcher_memo_cancel` validates `id + room_key` atomically inside a SQLite transaction, returning a uniform non-leaking error with zero mutations on mismatch.

## `idempotencyKey` & `VaultProvider('memo')` (`src/store.ts`, `src/vault-provider.ts`)

- **Idempotency**: `watcher_memo_add` accepts optional `idempotencyKey`, persisted and strictly bound to its initial `room_key` (cross-room reuse throws a conflict error). Scheduled firings emit deterministic `memo-nudge:<memo.id>` and `memo-ping:<memo.id>:<notifyChatId>` keys.
- **Read-only Vault**: registers `VaultProvider('memo')` exposing active/recent memo search (`snippet ≤ 220` chars) and same-room context expansion; visibility resolves via `personaWardrobe?.resolveVaultVisibility(roomKey)`, defaulting unlabeled or `session:` memos to `'owner_private'`.

## Tools & Role Matrix (`src/tools.ts`)

| Tool | Permitted Callers | Key Enforcement |
|---|---|---|
| `watcher_memo_add` | `owner_session`/`interactive` (`tier=3`), `external_chat` (own room), trusted `worker` (own `boundThreadKey`) | Optional `idempotencyKey` locked to initial `room_key`; cross-room requires `tier=3` + unique `TargetDirectory` match. |
| `watcher_memo_list` | `owner_session`/`interactive` (`tier=3`), `external_chat` (own room), `worker` (own room) | `allRooms: true` restricted strictly to top-level `tier === 3`; subagents and `unknown` denied. |
| `watcher_memo_cancel` | `owner_session`/`interactive` (`tier=3`), `external_chat` (own room), trusted `worker` (own room) | Atomic SQLite transaction validating `id + room_key`; returns uniform non-leaking error on mismatch. |

## Standards & Commands
- **Standards**: 100% strict TypeScript (`.ts`, `.js` relative ESM imports, 2-space indent); strictly zero comments in `src/` and `test/`.

```bash
pnpm --filter @local/dsh-trigger-memo run build
pnpm --filter @local/dsh-trigger-memo run test
pnpm run check:comments
```

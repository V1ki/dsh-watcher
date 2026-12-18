# `@local/dsh-hub-bundle` (`packages/dsh-hub-bundle/AGENTS.md`)

Follow the repository-root [`AGENTS.md`](../../AGENTS.md) plus these package-level technical contracts.

## Documentation Split Rule

- **Implementation contracts stay here**: Any change to `cordis.patch.yml`, plugin load order, package dependency topology, or cross-package E2E test suites MUST update this `AGENTS.md`.
- **Human-facing docs stay plain**: Only when user-visible installation, packaging, deployment, or maintenance procedures change, sync [`../../docs/08-安装部署与日常维护.md`](../../docs/08-安装部署与日常维护.md) per root `AGENTS.md` §3.

## Ownership & Plugin Load Order (`cordis.patch.yml`)

- Meta-bundle `@local/dsh-hub-bundle` (`dsh.bundle.patch: ./cordis.patch.yml`) wiring all **6 runtime plugins** in deterministic dependency order:
  1. `persona` (`@local/dsh-persona`) — initializes `personaWardrobe` first.
  2. `hub` (`@local/dsh-hub`) — initializes `hub`, `vault` (bridging `persona`), `SessionPrincipal`, and `DoorGuard`.
  3. `router` (`@local/dsh-router`) — attaches Layer-3 brain (`onUnclaimedEvent`, `onThreadLifecycle`, `owner_session`, `RouterApprovals`).
  4. `connector-github` (`@local/dsh-connector-github`) — GitHub `WatchSource` + `ActionSink` + `VaultProvider('github')`.
  5. `trigger-memo` (`@local/dsh-trigger-memo`) — 3-mode memo `WatchSource` + `VaultProvider('memo')`.
  6. `connector-wxarc` (`@local/dsh-connector-wxarc`, listed in `optionalDependencies`) — macOS-only WeChat `WatchSource` + `ActionSink` + `VaultProvider('wechat'/'nas')` + `TargetDirectoryProvider`; non-`darwin` hosts automatically skip it via `dsh.bundle.platforms: ["darwin"]`.
- Also declares the 4 role-scoped `@deepseek-ai/dsh-agent-preset` entries (`router-owner`, `router-worker-readonly`, `router-worker-act`, and `darwin`-only `wxarc-chat`) in `cordis.patch.yml` so bundle-based installations register identical presets to individual `.tgz` installations.
- Runtime packages are packed into 6 `.tgz` archives via `pnpm pack` (or repo-root `pnpm run deploy:macmini` using `.env.deploy`, zero hardcoded hosts).

## Cross-Package E2E Test Suite (`test/`)

| Test File | Coverage Scope |
|---|---|
| `test/approval-e2e.test.ts` | Multi-turn cross-package approval loop across Hub, Router, and WeChat transport: dangerous tool -> `ask` -> `RouterApprovals.request` WeChat notice -> owner `确认` -> unblock -> replay/impostor/staged-notice rejection -> clean follow-up turn in the same canonical owner session. |
| `test/e2e.test.ts` | End-to-end 6-plugin lifecycle: WeChat/GitHub/Memo event ingestion, Hub `thread_subscriptions` fast path, Router 4-level triage & Worker dispatch, draft approval & anti-loop outbound flow, cross-package Cordis wiring, ambient budget recovery and WeChat bridge failure deferral. |
| `test/owner-memo.test.ts` | Owner DM reminders and cross-channel ping receipts enter the Router session across a remote HTTP transport. Follow-up prompts observe the delivered text and the memo tool guard. |
| `test/owner-caption.test.ts` | Route two photos and a late caption through Hub and Router during an in-flight turn. The isolated wxarc transport sees one reply and the next question stays in the same owner session. |
| `test/recurring-memo-closed-loop.test.ts` | Real 4-package closed-loop E2E (`Hub` + `MemoEngine` + `Router`/`OwnerSessionBridge` + `wxarc` `Automation`/`AgentBridge`/`Store`/`DualModeWechatTransport`/`WxarcHostBridge`): recurring `interval`/`daily` plans, overnight rollover, unanswered streak backoff & reset, `watcher_memo_record_done` re-anchoring & same-day pre-LLM skip, temporary interval override auto-revert, exact-time grace tick, async `ignore` without budget consumption, one-shot `ignore`, multi-turn owner follow-up & concurrent collision, late-arriving `web` service for `long_watch`, pre-send cancel-in-flight abort, draft-mode `staged_draft` -> `sendDraft`, sync `memo_expired` no-deadlock, 12h owner recovery expiry guard, untouched expired draft settlement (`draft_expired_unconfirmed`), post-crash owner `tick()` reconciliation before outbox flush, A->B->A owner reply cache invalidation & dynamic-owner Router notification pinning, `WxarcHostBridge` same-key inherited protection / `protected_delivery_conflict`, and Suite z owner DM long-task UX (`state()`-backed liveness without timeout alerts, zero-pollution `owner_session_progress` with no 12h recovery & HostBridge guard, live `steer` + boundary turn promotion, busy exact recurring memo direct-send with deferred receipt flush & `"喝过了"` canonical follow-up + busy window memo defer, and lost `turn/end` recovery via `events()`). |
| `test/vault-e2e.test.ts` | Unified `HubVault` (`vault_search`/`vault_context`, 4-tier visibility isolation, empty-`query` filtered browsing), Sticky Taint + `DoorGuard` forced `stageOnly` & public warning, `onThreadLifecycle` (`lifecycleOnly`) terminal auto-resolution, focus-lock-free owner DM routing & `RouterApprovals` guardrails. |

## Packaging & Deployment Contract

| Target | Artifact / Behavior |
|---|---|
| 6 runtime `.tgz` archives | Packed via `pnpm pack --pack-destination dist-tgz` and installed via `dsh plugin --profile web add <6 .tgz>` (remove before re-adding same version to bypass pnpm local cache). |
| Platform filtering | `@local/dsh-connector-wxarc` declares `dsh.bundle.platforms: ["darwin"]` and stays in `optionalDependencies`; non-macOS hosts skip it automatically. |
| Automated deploy | Repo-root `pnpm run deploy:macmini` reads `.env.deploy` (zero hardcoded hosts), validates clean tree / comments / build / tests, deploys, restarts DSH, and writes `~/.dsh/dsh-watcher.deployed-rev`. |

## Strict Standards & Commands

- 100% strict TypeScript (`.ts`, `.js` relative ESM imports, 2-space indent); strictly zero comments in `src/` and `test/`.
- Keep Cordis/Schemastery/`@deepseek-ai/dsh-scope` in `peerDependencies` and `@local/dsh-connector-wxarc` in `optionalDependencies`.

```bash
pnpm --filter @local/dsh-hub-bundle run build
pnpm --filter @local/dsh-hub-bundle run test
pnpm run check:comments
```

Full workspace verification from repo root:

```bash
pnpm run check:comments && pnpm run build && pnpm test
```

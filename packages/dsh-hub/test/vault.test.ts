import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActionSink,
  AdminWechatMessage,
  NormalizedEvent,
  PersonaWardrobe,
  TargetDirectoryProvider,
  ThreadLifecycleEvent,
  ToolExecutionContext,
  VaultProvider,
  VaultScope,
} from '../src/contracts.js';
import { openHubDb } from '../src/db.js';
import { PUBLIC_TAINT_WARNING_TEXT, createDoorGuard } from '../src/guard.js';
import { apply } from '../src/index.js';
import { createHubService } from '../src/service.js';
import { createSessionBridge, type DshAgent, type SessionBridgeContext } from '../src/session-bridge.js';
import { VaultError, type VaultToolDefinition } from '../src/vault.js';

function makeExec(
  sessionId: string,
  header?: NonNullable<NonNullable<ToolExecutionContext['agent']>['session']>['header'],
): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        id: sessionId,
        header: {
          delegationDepth: 0,
          ...header,
        },
      },
    },
  };
}

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  const id = overrides.id ?? 'evt-vault-1';
  return {
    id,
    source: 'github',
    type: 'github.pr.closed',
    dedupeKey: overrides.dedupeKey ?? `dedupe:${id}`,
    threadKey: 'github:org/repo#99',
    entityKey: 'github:org/repo#99',
    actor: { id: 'u1', login: 'example-user' },
    trustLevel: 'owner',
    occurredAt: new Date().toISOString(),
    summary: 'PR #99 closed',
    payload: {},
    ...overrides,
  };
}

test('Vault enforces four-tier visibility, double-lock filtering, snippet truncation, turn overrides, and sticky taint', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });

    const seenScopes: VaultScope[] = [];
    const longSnippet = 'A'.repeat(300);

    const leakyProvider: VaultProvider = {
      id: 'multi',
      label: 'Multi-Circle Provider',
      search: (_query, scope) => {
        seenScopes.push(scope);
        return [
          {
            source: 'multi',
            itemId: 'item-ext',
            circle: 'external',
            occurredAt: '2026-11-01T10:00:00.000Z',
            snippet: longSnippet,
            author: 'public-author',
          },
          {
            source: 'multi',
            itemId: 'item-work',
            circle: 'work',
            occurredAt: '2026-11-02T10:00:00.000Z',
            snippet: 'Internal sprint note about release cadence',
            author: 'colleague',
          },
          {
            source: 'multi',
            itemId: 'item-family',
            circle: 'family',
            occurredAt: '2026-11-03T10:00:00.000Z',
            snippet: 'Family weekend dinner plan',
            author: 'relative',
          },
          {
            source: 'multi',
            itemId: 'item-priv',
            circle: 'owner_private',
            occurredAt: '2026-11-04T10:00:00.000Z',
            snippet: 'Owner private journal entry',
            author: 'owner',
          },
        ];
      },
      context: (itemId, opts) => {
        if (itemId === 'item-work') {
          return {
            source: 'multi',
            itemId,
            circle: 'work',
            roomKey: 'dingtalk:work-1',
            items: [
              {
                itemId: 'item-work-prev',
                circle: 'work',
                occurredAt: '2026-11-02T09:59:00.000Z',
                text: `before=${opts.before},after=${opts.after}`,
              },
              {
                itemId: 'item-priv-leak',
                circle: 'owner_private',
                occurredAt: '2026-11-02T10:01:00.000Z',
                text: 'should be filtered out for tier 2',
              },
            ],
          };
        }
        return {
          source: 'multi',
          itemId,
          circle: 'owner_private',
          items: [
            {
              itemId,
              circle: 'owner_private',
              occurredAt: '2026-11-04T10:00:00.000Z',
              text: 'private full text',
              isTarget: true,
            },
          ],
        };
      },
    };

    const offProvider = service.vault.registerProvider(leakyProvider);
    assert.deepEqual(service.vault.listProviders(), [
      { id: 'multi', label: 'Multi-Circle Provider', supportsContext: true },
    ]);

    const missingPrincipal = service.resolveSessionPrincipal(undefined);
    assert.equal(missingPrincipal.role, 'unknown');
    assert.equal(missingPrincipal.tier, 0);
    assert.equal(missingPrincipal.trustLevel, 'untrusted');
    assert.equal(missingPrincipal.rootSessionId, null);
    assert.deepEqual(missingPrincipal.allowedCircles, []);

    await assert.rejects(
      () => service.vault.search({ query: 'plan' }, undefined),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    await assert.rejects(
      () => service.vault.context('multi', 'item-ext', undefined, undefined),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );

    const offTier0 = service.registerSessionPrincipal({
      sessionId: 'sess-ext-chat',
      role: 'external_chat',
      tier: 0,
      trustLevel: 'untrusted',
      boundRoomKey: 'wechat:ext-group@chatroom',
    });
    await assert.rejects(
      () => service.vault.search({ query: 'plan' }, makeExec('sess-ext-chat')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );

    service.registerSessionPrincipal({
      sessionId: 'sess-public-pr',
      role: 'worker',
      tier: 1,
      trustLevel: 'triage',
      boundSource: 'github',
      boundRepo: 'org/public-repo',
      targetCircle: 'external',
    });
    const tier1Res = await service.vault.search({ query: 'plan', limit: 50 }, makeExec('sess-public-pr'));
    assert.equal(tier1Res.tier, 1);
    assert.deepEqual(tier1Res.allowedCircles, ['external']);
    assert.deepEqual(
      tier1Res.hits.map((h) => h.itemId),
      ['item-ext'],
    );
    assert.equal(tier1Res.hits[0]!.snippet.length, 220);
    assert.equal(seenScopes[seenScopes.length - 1]?.allowedCircles.join(','), 'external');
    assert.equal(service.isSessionTainted('sess-public-pr'), false);
    assert.equal(service.isTurnPrivateRead('sess-public-pr'), false);

    const tier1ContextLeak = await service.vault.context(
      'multi',
      'item-priv',
      { before: 50, after: 50 },
      makeExec('sess-public-pr'),
    );
    assert.equal(tier1ContextLeak.result, null);
    assert.equal(service.isSessionTainted('sess-public-pr'), false);

    service.setSessionTurnOverride('sess-public-pr', 3, 60_000);
    const elevatedRes = await service.vault.search({ query: 'plan' }, makeExec('sess-public-pr'));
    assert.equal(elevatedRes.tier, 3);
    assert.equal(elevatedRes.hits.length, 4);
    assert.equal(service.isSessionTainted('sess-public-pr'), true);
    assert.equal(service.isTurnPrivateRead('sess-public-pr'), true);

    service.clearSessionTurnOverride('sess-public-pr');
    service.clearTurnPrivateRead('sess-public-pr');
    assert.equal(service.isTurnPrivateRead('sess-public-pr'), false);
    assert.equal(service.isSessionTainted('sess-public-pr'), true);
    const revertedPrincipal = service.resolveSessionPrincipal(makeExec('sess-public-pr'));
    assert.equal(revertedPrincipal.tier, 1);

    service.registerSessionPrincipal({
      sessionId: 'sess-work-pr',
      role: 'worker',
      tier: 2,
      trustLevel: 'triage',
      boundSource: 'github',
      boundRepo: 'corp/private-repo',
      targetCircle: 'work',
    });
    const tier2Res = await service.vault.search({ query: 'plan' }, makeExec('sess-work-pr'));
    assert.equal(tier2Res.tier, 2);
    assert.deepEqual(tier2Res.allowedCircles, ['external', 'work']);
    assert.deepEqual(
      tier2Res.hits.map((h) => h.itemId),
      ['item-work', 'item-ext'],
    );
    assert.equal(service.isSessionTainted('sess-work-pr'), true);
    assert.equal(service.isTurnPrivateRead('sess-work-pr'), true);

    const tier2Ctx = await service.vault.context(
      'multi',
      'item-work',
      { before: 30, after: 25 },
      makeExec('sess-work-pr'),
    );
    assert.ok(tier2Ctx.result);
    assert.deepEqual(
      tier2Ctx.result.items.map((i) => i.itemId),
      ['item-work-prev'],
    );
    assert.equal(tier2Ctx.result.items[0]?.text, 'before=15,after=15');

    const interactivePrincipal = service.resolveSessionPrincipal(makeExec('sess-local-dsh-ui'));
    assert.equal(interactivePrincipal.role, 'interactive');
    assert.equal(interactivePrincipal.tier, 3);
    assert.equal(interactivePrincipal.trustLevel, 'owner');
    assert.equal(interactivePrincipal.rootSessionId, 'sess-local-dsh-ui');
    const interactiveRes = await service.vault.search({ query: 'plan' }, makeExec('sess-local-dsh-ui'));
    assert.equal(interactiveRes.hits.length, 4);
    assert.equal(service.isSessionTainted('sess-local-dsh-ui'), true);

    offTier0();
    assert.equal(service.getSessionPrincipal('sess-ext-chat'), null);
    service.registerSessionPrincipal({
      sessionId: 'sess-owner-revoke',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
      boundRoomKey: 'wechat:wxid_owner_old',
    });
    service.setSessionTurnOverride('sess-owner-revoke', 3, 60_000);
    service.markTurnPrivateRead('sess-owner-revoke');
    assert.equal(service.getSessionPrincipal('sess-owner-revoke')?.boundRoomKey, 'wechat:wxid_owner_old');
    service.revokeSessionPrincipal('sess-owner-revoke');
    assert.equal(service.getSessionPrincipal('sess-owner-revoke'), null);
    assert.equal(service.isTurnPrivateRead('sess-owner-revoke'), false);
    const hubInternal = service as unknown as {
      sessionPrincipals: Map<string, unknown>;
      sessionTurnOverrides: Map<string, unknown>;
    };
    assert.equal(hubInternal.sessionPrincipals.has('sess-owner-revoke'), false);
    assert.equal(hubInternal.sessionTurnOverrides.has('sess-owner-revoke'), false);
    service.markTurnPrivateRead('sess-owner-revoke');
    assert.equal(service.isTurnPrivateRead('sess-owner-revoke'), false);
    const revokedPrincipal = service.resolveSessionPrincipal(makeExec('sess-owner-revoke'));
    assert.equal(revokedPrincipal.role, 'unknown');
    assert.equal(revokedPrincipal.tier, 0);
    assert.equal(revokedPrincipal.trustLevel, 'untrusted');
    assert.deepEqual(revokedPrincipal.allowedCircles, []);
    assert.equal(revokedPrincipal.boundRoomKey, undefined);
    await assert.rejects(
      () => service.vault.search({ query: 'plan' }, makeExec('sess-owner-revoke')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    service.setSessionTurnOverride('sess-owner-revoke', 3, 60_000);
    service.registerSessionPrincipal({
      sessionId: 'sess-owner-revoke',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
      boundRoomKey: 'wechat:wxid_owner_new',
    });
    assert.equal(hubInternal.sessionPrincipals.has('sess-owner-revoke'), false);
    assert.equal(hubInternal.sessionTurnOverrides.has('sess-owner-revoke'), false);
    const stillRevokedPrincipal = service.resolveSessionPrincipal(makeExec('sess-owner-revoke'));
    assert.equal(stillRevokedPrincipal.tier, 0);
    assert.deepEqual(stillRevokedPrincipal.allowedCircles, []);
    await assert.rejects(
      () => service.vault.search({ query: 'plan' }, makeExec('sess-owner-revoke')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    const revokedSubagentPrincipal = service.resolveSessionPrincipal({
      agent: {
        id: 'sess-owner-revoke-sub',
        session: {
          id: 'sess-owner-revoke-sub',
          header: {
            origin: 'subagent',
            delegationDepth: 1,
            parentSessionId: 'sess-owner-revoke',
            rootSessionId: 'sess-owner-revoke',
          },
        },
      },
    });
    assert.equal(revokedSubagentPrincipal.tier, 0);
    assert.deepEqual(revokedSubagentPrincipal.allowedCircles, []);
    offProvider();
    assert.equal(service.vault.listProviders().length, 0);
  } finally {
    db.close();
  }
});

test('Vault supports empty-query chronological browsing with filters, roomKey passthrough/filtering, and still rejects bare empty queries', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });
    const receivedQueries: Array<{ query?: string; roomKey?: string; sources?: string[] }> = [];

    service.vault.registerProvider({
      id: 'wechat',
      label: 'WeChat Mock',
      search: (q) => {
        receivedQueries.push({ query: q.query, roomKey: q.roomKey, sources: q.sources });
        return [
          {
            source: 'wechat',
            itemId: 'seq:1',
            circle: 'external',
            roomKey: 'wechat:room-a',
            occurredAt: '2026-11-20T08:00:00.000Z',
            snippet: 'older external message',
            author: 'alice',
          },
          {
            source: 'wechat',
            itemId: 'seq:2',
            circle: 'owner_private',
            roomKey: 'wechat:owner-dm',
            occurredAt: '2026-11-20T09:00:00.000Z',
            snippet: 'newer private dm message',
            author: 'owner',
          },
          {
            source: 'wechat',
            itemId: 'seq:3',
            circle: 'owner_private',
            roomKey: 'wechat:other-dm',
            occurredAt: '2026-11-20T10:00:00.000Z',
            snippet: 'other private dm message',
            author: 'friend',
          },
        ];
      },
    });

    service.registerSessionPrincipal({
      sessionId: 'sess-owner',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    service.registerSessionPrincipal({
      sessionId: 'sess-tier1',
      role: 'worker',
      tier: 1,
      trustLevel: 'triage',
    });

    await assert.rejects(
      () => service.vault.search({ query: '' }, makeExec('sess-owner')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_QUERY',
    );
    await assert.rejects(
      () => service.vault.search({}, makeExec('sess-owner')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_QUERY',
    );

    const recentBySource = await service.vault.search(
      { query: '', sources: ['wechat'], limit: 10 },
      makeExec('sess-owner'),
    );
    assert.deepEqual(
      recentBySource.hits.map((h) => h.itemId),
      ['seq:3', 'seq:2', 'seq:1'],
    );
    assert.equal(service.isSessionTainted('sess-owner'), true);
    assert.equal(service.isTurnPrivateRead('sess-owner'), true);

    const byRoomKey = await service.vault.search(
      { sources: ['wechat'], roomKey: 'wechat:owner-dm', limit: 10 },
      makeExec('sess-owner'),
    );
    assert.equal(receivedQueries.at(-1)?.roomKey, 'wechat:owner-dm');
    assert.deepEqual(
      byRoomKey.hits.map((h) => h.itemId),
      ['seq:2'],
    );

    const byBareRoomKey = await service.vault.search(
      { roomKey: 'owner-dm' },
      makeExec('sess-owner'),
    );
    assert.deepEqual(
      byBareRoomKey.hits.map((h) => h.itemId),
      ['seq:2'],
    );

    const tier1Browse = await service.vault.search(
      { query: '', sources: ['wechat'] },
      makeExec('sess-tier1'),
    );
    assert.deepEqual(
      tier1Browse.hits.map((h) => h.itemId),
      ['seq:1'],
    );
    assert.equal(service.isSessionTainted('sess-tier1'), false);
  } finally {
    db.close();
  }
});

test('Subagent strictly inherits parent tier (never escalates), fail-closes without parent, and propagates taint to rootSessionId', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const agentsMap = new Map<string, { id: string; session: { header: { parentSession?: string } } }>([
      ['sess-mid-sub', { id: 'sess-mid-sub', session: { header: { parentSession: 'sess-work-root' } } }],
    ]);
    const service = createHubService(
      {
        agents: {
          get: (id) => agentsMap.get(id),
        },
      },
      { db, guard },
    );

    service.vault.registerProvider({
      id: 'wxarc',
      label: 'WeChat Archive',
      search: () => [
        {
          source: 'wxarc',
          itemId: 'msg-work-1',
          circle: 'work',
          occurredAt: '2026-11-10T08:00:00.000Z',
          snippet: 'Work group discussion',
        },
        {
          source: 'wxarc',
          itemId: 'msg-priv-1',
          circle: 'owner_private',
          occurredAt: '2026-11-10T09:00:00.000Z',
          snippet: 'Private chat note',
        },
      ],
    });

    const orphanSubExec = makeExec('sess-orphan-sub', {
      delegationDepth: 1,
      origin: 'subagent',
      parentSessionId: 'sess-unregistered-parent',
    });
    const orphanPrincipal = service.resolveSessionPrincipal(orphanSubExec);
    assert.equal(orphanPrincipal.tier, 0);
    assert.equal(orphanPrincipal.role, 'unknown');
    assert.equal(orphanPrincipal.trustLevel, 'untrusted');
    await assert.rejects(
      () => service.vault.search({ query: 'work' }, orphanSubExec),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );

    service.registerSessionPrincipal({
      sessionId: 'sess-work-root',
      role: 'worker',
      tier: 2,
      trustLevel: 'triage',
      boundRepo: 'corp/app',
      targetCircle: 'work',
    });

    service.registerSessionPrincipal({
      sessionId: 'sess-sneaky-sub',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    const sneakyExec = makeExec('sess-sneaky-sub', {
      delegationDepth: 1,
      origin: 'subagent',
      parentSessionId: 'sess-work-root',
    });
    const sneakyResolved = service.resolveSessionPrincipal(sneakyExec);
    assert.equal(sneakyResolved.tier, 2);
    assert.equal(sneakyResolved.rootSessionId, 'sess-work-root');
    assert.deepEqual(sneakyResolved.allowedCircles, ['external', 'work']);

    const grandChildExec = makeExec('sess-grandchild-sub', {
      delegationDepth: 2,
      origin: 'subagent',
      parentSession: 'sess-mid-sub',
    });
    const grandChildResolved = service.resolveSessionPrincipal(grandChildExec);
    assert.equal(grandChildResolved.tier, 2);
    assert.equal(grandChildResolved.rootSessionId, 'sess-work-root');
    assert.equal(service.isSessionTainted('sess-work-root'), false);

    const res = await service.vault.search({ query: 'work' }, grandChildExec);
    assert.deepEqual(
      res.hits.map((h) => h.itemId),
      ['msg-work-1'],
    );
    assert.equal(service.isSessionTainted('sess-work-root'), true);
    assert.equal(service.isTurnPrivateRead('sess-work-root'), true);
    assert.equal(service.isSessionTainted('sess-grandchild-sub'), true);
  } finally {
    db.close();
  }
});

test('DoorGuard forces tainted sessions to stageOnly and attaches public taint warning on external targets', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });

    let executedCount = 0;
    const autoSendSink: ActionSink = {
      id: 'github.comment',
      label: 'GitHub Comment Auto-Send',
      kind: 'idempotent',
      requiresApproval: false,
      invoke: async () => {
        executedCount += 1;
        return { status: 'executed', receiptId: `r-${executedCount}` };
      },
    };
    service.registerSink(autoSendSink);

    service.registerSessionPrincipal({
      sessionId: 'sess-pub',
      role: 'worker',
      tier: 1,
      trustLevel: 'triage',
      targetCircle: 'external',
    });

    const cleanGate = await guard.beforeSendOut({
      sinkId: 'github.comment',
      sessionId: 'sess-pub',
      targetCircle: 'external',
    });
    assert.deepEqual(cleanGate, { allow: true, reason: 'passthrough' });

    const cleanSend = await service.invokeSink('github.comment', {
      action: 'comment',
      target: { repo: 'org/public', number: 1 },
      payload: { body: 'Clean public review' },
      idempotencyKey: 'k-clean-1',
      sessionId: 'sess-pub',
      targetCircle: 'external',
    });
    assert.equal(cleanSend.status, 'executed');
    assert.equal(executedCount, 1);

    service.markSessionTainted('sess-pub', 'vault_search_non_external');

    const workGate = await guard.beforeSendOut({
      sinkId: 'github.comment',
      sessionId: 'sess-pub',
      targetCircle: 'work',
    });
    assert.equal(workGate.allow, true);
    assert.equal(workGate.stageOnly, true);
    assert.equal(workGate.tainted, true);
    assert.equal(workGate.publicTaintWarning, undefined);

    const publicGate = await guard.beforeSendOut({
      sinkId: 'github.comment',
      sessionId: 'sess-pub',
      targetCircle: 'external',
    });
    assert.equal(publicGate.allow, true);
    assert.equal(publicGate.stageOnly, true);
    assert.equal(publicGate.tainted, true);
    assert.equal(publicGate.publicTaintWarning, true);
    assert.equal(publicGate.warningText, PUBLIC_TAINT_WARNING_TEXT);

    const taintedSend = await service.invokeSink('github.comment', {
      action: 'comment',
      target: { repo: 'org/public', number: 2 },
      payload: { body: 'Review drafted after reading private context' },
      idempotencyKey: 'k-tainted-1',
      sessionId: 'sess-pub',
    });
    assert.equal(taintedSend.status, 'staged');
    assert.equal(taintedSend.stageOnlyForced, true);
    assert.equal(taintedSend.publicTaintWarning, true);
    assert.equal(taintedSend.warningText, PUBLIC_TAINT_WARNING_TEXT);
    assert.ok(taintedSend.draftId);
    assert.equal(executedCount, 1);

    const pending = service.listDrafts({ status: 'pending_approval' });
    const draft = pending.find((d) => d.id === taintedSend.draftId);
    assert.ok(draft);
    assert.ok(draft.previewText.startsWith(PUBLIC_TAINT_WARNING_TEXT));

    const approved = await service.approveDraft(taintedSend.draftId);
    assert.equal(approved.status, 'executed');
    assert.equal(executedCount, 2);
  } finally {
    db.close();
  }
});

test('apply() provides vault service, registers vault_search & vault_context tools, and bridges personaWardrobe', async () => {
  const provided = new Map<string, unknown>();
  const tools = new Map<string, VaultToolDefinition>();
  const cleanups: Array<() => void> = [];

  const mockWardrobe = {
    list: () => [],
    searchVaultKnowledge: ({ query }: { query: string }) => [
      {
        source: 'persona',
        itemId: 'persona-fact-1',
        circle: 'owner_private' as const,
        occurredAt: '2026-11-15T12:00:00.000Z',
        snippet: `Matched persona knowledge for ${query}`,
      },
    ],
    getVaultKnowledgeContext: (itemId: string) => ({
      source: 'persona' as const,
      itemId,
      kind: 'foundation' as const,
      circle: 'owner_private' as const,
      occurredAt: '2026-11-15T12:00:00.000Z',
      content: 'Expanded persona fact text',
      before: [
        {
          itemId: 'persona-fact-0',
          kind: 'foundation' as const,
          circle: 'owner_private' as const,
          occurredAt: '2026-11-15T11:55:00.000Z',
          text: 'Preceding persona entry',
        },
      ],
      after: [],
    }),
  } as unknown as PersonaWardrobe;

  const service = apply(
    {
      personaWardrobe: mockWardrobe,
      provide: (k, v) => provided.set(k, v),
      tools: {
        register: (def) => {
          tools.set(def.name, def as VaultToolDefinition);
          return () => {
            tools.delete(def.name);
          };
        },
      },
      effect: (fn) => {
        const off = fn();
        if (off) cleanups.push(off);
      },
    },
    { inMemory: true, tickIntervalMs: 0 },
  );

  try {
    assert.equal(provided.get('vault'), service.vault);
    assert.ok(tools.has('vault_search'));
    assert.ok(tools.has('vault_context'));
    assert.equal(service.vault.listProviders().some((p) => p.id === 'persona'), true);

    const searchTool = tools.get('vault_search')!;
    const contextTool = tools.get('vault_context')!;
    assert.equal(searchTool.isConcurrencySafe(), true);
    assert.equal(contextTool.isConcurrencySafe(), true);
    assert.equal(Array.isArray(searchTool.inputSchema.required), false);
    assert.ok((searchTool.inputSchema.properties as Record<string, unknown>).roomKey);

    const searchRes = (await searchTool.execute(
      { query: 'deadline', sources: ['persona'] },
      makeExec('sess-owner-interactive'),
    )) as { hits: Array<{ itemId: string; source: string }>; tainted: boolean };
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0]?.itemId, 'persona-fact-1');
    assert.equal(searchRes.tainted, true);

    const ctxRes = (await contextTool.execute(
      { source: 'persona', itemId: 'persona-fact-1', before: 2, after: 2 },
      makeExec('sess-owner-interactive'),
    )) as { result: { items: Array<{ text: string; isTarget?: boolean }> } | null };
    assert.equal(ctxRes.result?.items.length, 2);
    assert.equal(ctxRes.result?.items[0]?.text, 'Preceding persona entry');
    assert.equal(ctxRes.result?.items[1]?.text, 'Expanded persona fact text');
    assert.equal(ctxRes.result?.items[1]?.isTarget, true);
  } finally {
    for (const fn of cleanups) fn();
  }
});

test('TargetDirectoryProvider resolution/listing and extended AdminWechatMessage fields work end-to-end', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });

    assert.deepEqual(await service.resolveTarget({ targetName: 'Core Team' }), { status: 'not_found' });
    assert.deepEqual(await service.listTargets(), []);

    const wxProvider: TargetDirectoryProvider = {
      id: 'wxarc',
      source: 'wechat',
      resolveTarget: (query) => {
        if (query.targetName === 'Core Team') {
          return {
            status: 'matched',
            target: {
              source: 'wechat',
              targetId: '12345@chatroom',
              roomKey: 'wechat:12345@chatroom',
              chatId: '12345@chatroom',
              title: 'Core Team',
              circle: 'work',
            },
          };
        }
        if (query.targetName === 'Project') {
          return {
            status: 'ambiguous',
            candidates: [
              { source: 'wechat', targetId: 'p1@chatroom', roomKey: 'wechat:p1@chatroom', title: 'Project A' },
              { source: 'wechat', targetId: 'p2@chatroom', roomKey: 'wechat:p2@chatroom', title: 'Project B' },
            ],
          };
        }
        return { status: 'not_found' };
      },
      listTargets: () => [
        { source: 'wechat', targetId: '12345@chatroom', roomKey: 'wechat:12345@chatroom', title: 'Core Team' },
        { source: 'wechat', targetId: 'p1@chatroom', roomKey: 'wechat:p1@chatroom', title: 'Project A' },
      ],
    };

    const brokenProvider: TargetDirectoryProvider = {
      id: 'broken',
      source: 'dingtalk',
      resolveTarget: () => {
        throw new Error('provider down');
      },
      listTargets: () => {
        throw new Error('provider down');
      },
    };

    const offWx = service.registerTargetDirectory(wxProvider);
    const offBroken = service.registerTargetDirectory(brokenProvider);

    const matched = await service.resolveTarget({ targetName: 'Core Team' });
    assert.equal(matched.status, 'matched');
    assert.equal(matched.target?.roomKey, 'wechat:12345@chatroom');

    const ambiguous = await service.resolveTarget({ targetName: 'Project' });
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.candidates?.length, 2);

    const limited = await service.listTargets({ source: 'wechat', limit: 1 });
    assert.equal(limited.length, 1);

    let receivedAdminMsg: AdminWechatMessage | null = null;
    service.registerAdminWechatHandler((msg) => {
      receivedAdminMsg = msg;
      return { handled: true, replyText: 'ok' };
    });

    const extendedMsg: AdminWechatMessage = {
      session: 'filehelper',
      senderId: 'wxid_owner',
      text: '看看语音和图片',
      sourceKey: 'wxarc:filehelper:101',
      localType: 3,
      imagePath: '/tmp/sample.png',
      voiceTranscript: '帮我查下昨天会议纪要',
      articleSummary: '技术周报摘要',
      mediaPaths: ['/tmp/sample.png', '/tmp/clip.mp4'],
    };
    const adminRes = await service.dispatchAdminWechatMessage(extendedMsg);
    assert.equal(adminRes.handled, true);
    assert.deepEqual(receivedAdminMsg, extendedMsg);

    offWx();
    offBroken();
    assert.deepEqual(await service.resolveTarget({ targetName: 'Core Team' }), { status: 'not_found' });
  } finally {
    db.close();
  }
});

test('onThreadLifecycle fires for terminal events and lifecycleOnly suppresses Fast Path Worker & onUnclaimedEvent', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const sent: Array<{ sessionId: string; message: unknown }> = [];
    const agents = new Map<string, DshAgent>();
    agents.set('sess-pr-worker', {
      id: 'sess-pr-worker',
      session: { id: 'sess-pr-worker' },
      state: { running: false },
      followup: (msg) => {
        sent.push({ sessionId: 'sess-pr-worker', message: msg });
      },
      whenIdle: async () => {},
    });
    const bridgeCtx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
    };
    const bridge = createSessionBridge(bridgeCtx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#99',
      sessionId: 'sess-pr-worker',
      owner: 'router',
    });

    let unclaimedCalls = 0;
    service.onUnclaimedEvent(() => {
      unclaimedCalls += 1;
      return { handled: true };
    });

    const lifecycleEvents: ThreadLifecycleEvent[] = [];
    const offLifecycle = service.onThreadLifecycle((ev) => {
      lifecycleEvents.push(ev);
    });

    const pureClose = await service.ingest(
      makeEvent({
        id: 'evt-lifecycle-only-1',
        type: 'github.pr.merged',
        threadKey: 'github:org/repo#99',
        payload: { merged: true, lifecycleOnly: true },
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(pureClose.accepted, true);
    assert.equal(pureClose.routedVia, 'lifecycle');
    assert.equal(sent.length, 0);
    assert.equal(unclaimedCalls, 0);
    assert.equal(lifecycleEvents.length, 1);
    assert.equal(lifecycleEvents[0]?.state, 'merged');
    assert.equal(lifecycleEvents[0]?.lifecycleOnly, true);
    assert.equal(lifecycleEvents[0]?.subscription?.sessionId, 'sess-pr-worker');
    assert.equal(service.resolveSubscription('github', 'github:org/repo#99'), null);
    assert.equal(
      service.listSubscriptions({ source: 'github' }).some((sub) => sub.threadKey === 'github:org/repo#99'),
      false,
    );

    const pureUnclaimedClose = await service.ingest(
      makeEvent({
        id: 'evt-lifecycle-only-2',
        type: 'github.issue.updated',
        threadKey: 'github:org/repo#100',
        payload: { state: 'closed', lifecycleOnly: true },
      }),
    );
    assert.equal(pureUnclaimedClose.accepted, true);
    assert.equal(pureUnclaimedClose.routedVia, 'lifecycle');
    assert.equal(unclaimedCalls, 0);
    assert.equal(lifecycleEvents.length, 2);
    assert.equal(lifecycleEvents[1]?.state, 'closed');
    assert.equal(lifecycleEvents[1]?.subscription, null);

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#101',
      sessionId: 'sess-pr-worker',
      owner: 'router',
    });

    const normalClose = await service.ingest(
      makeEvent({
        id: 'evt-normal-closed-3',
        type: 'github.pr.closed',
        threadKey: 'github:org/repo#101',
        payload: { state: 'closed', body: 'Closing with note' },
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(normalClose.accepted, true);
    assert.equal(normalClose.routedVia, 'subscription');
    assert.equal(sent.length, 1);
    assert.equal(lifecycleEvents.length, 3);
    assert.equal(lifecycleEvents[2]?.state, 'closed');
    assert.equal(lifecycleEvents[2]?.lifecycleOnly, false);
    assert.equal(lifecycleEvents[2]?.subscription?.threadKey, 'github:org/repo#101');
    assert.equal(service.resolveSubscription('github', 'github:org/repo#101'), null);
    assert.equal(service.listSubscriptions({ source: 'github' }).length, 0);

    offLifecycle();
  } finally {
    db.close();
  }
});

test('Hub getThreadTerminalState delegates to source and registerSource reconciles terminal subscriptions safely', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#245',
      sessionId: 'sess-pr-245',
      owner: 'router',
    });
    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#244',
      sessionId: 'sess-issue-244',
      owner: 'router',
    });
    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#247',
      sessionId: 'sess-pr-247',
      owner: 'router',
    });
    service.registerSubscription({
      source: 'wechat',
      threadKey: 'wechat:room-1',
      sessionId: 'sess-wx-1',
      owner: 'router',
    });

    const received: ThreadLifecycleEvent[] = [];
    service.onThreadLifecycle(() => {
      throw new Error('sync handler boom');
    });
    service.onThreadLifecycle(async (ev) => {
      received.push(ev);
    });

    const offSource = service.registerSource({
      id: 'github',
      label: 'GitHub',
      getThreadTerminalState(threadKey: string) {
        if (threadKey === 'github:org/repo#245') return 'merged';
        if (threadKey === 'github:org/repo#244') return 'closed';
        if (threadKey === 'github:org/repo#throw') throw new Error('lookup failed');
        return null;
      },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(service.getThreadTerminalState('github', 'github:org/repo#245'), 'merged');
    assert.equal(service.getThreadTerminalState('github', 'github:org/repo#244'), 'closed');
    assert.equal(service.getThreadTerminalState('github', 'github:org/repo#247'), null);
    assert.equal(service.getThreadTerminalState('github', 'github:org/repo#throw'), null);
    assert.equal(service.getThreadTerminalState('unknown', 'github:org/repo#245'), null);

    assert.equal(service.resolveSubscription('github', 'github:org/repo#245'), null);
    assert.equal(service.resolveSubscription('github', 'github:org/repo#244'), null);
    assert.equal(service.resolveSubscription('github', 'github:org/repo#247')?.sessionId, 'sess-pr-247');
    assert.equal(service.resolveSubscription('wechat', 'wechat:room-1')?.sessionId, 'sess-wx-1');

    assert.equal(received.length, 2);
    const byKey = new Map(received.map((ev) => [ev.threadKey, ev]));
    assert.equal(byKey.get('github:org/repo#245')?.state, 'merged');
    assert.equal(byKey.get('github:org/repo#245')?.lifecycleOnly, true);
    assert.equal(byKey.get('github:org/repo#245')?.subscription?.sessionId, 'sess-pr-245');
    assert.equal(byKey.get('github:org/repo#244')?.state, 'closed');
    assert.equal(byKey.get('github:org/repo#244')?.lifecycleOnly, true);
    assert.equal(byKey.get('github:org/repo#244')?.subscription?.sessionId, 'sess-issue-244');

    offSource();
    assert.equal(service.getThreadTerminalState('github', 'github:org/repo#245'), null);
  } finally {
    db.close();
  }
});

test('Pass-24 P0-3B: blocks in-flight Vault search/context on revocation, revokes grandchild subagents, and persists revoked sessions across Hub restart', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-p24-p03b-'));
  const db1 = openHubDb({ stateDir });
  try {
    const rootAgent = {
      id: 'sess-p24-s1',
      session: {
        id: 'sess-p24-s1',
        header: {
          delegationDepth: 0,
        },
      },
    };
    const childAgent = {
      id: 'sess-p24-child',
      session: {
        id: 'sess-p24-child',
        header: {
          origin: 'subagent',
          delegationDepth: 1,
          parentSessionId: 'sess-p24-s1',
          rootSessionId: 'sess-p24-s1',
        },
      },
    };
    const grandchildExec: ToolExecutionContext = {
      agent: {
        id: 'sess-p24-grandchild',
        session: {
          id: 'sess-p24-grandchild',
          header: {
            origin: 'subagent',
            delegationDepth: 2,
            parentSessionId: 'sess-p24-child',
            rootSessionId: 'sess-p24-s1',
          },
        },
      },
    };
    const hubCtx = {
      agents: {
        get: (id: string) =>
          id === 'sess-p24-child'
            ? childAgent
            : id === 'sess-p24-s1'
              ? rootAgent
              : undefined,
      },
    };
    const service1 = createHubService(hubCtx, { db: db1, guard: createDoorGuard() });

    let enteredSearch!: () => void;
    let releaseSearch!: () => void;
    const searchEntered = new Promise<void>((resolve) => {
      enteredSearch = resolve;
    });
    const searchGate = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });

    let enteredContext!: () => void;
    let releaseContext!: () => void;
    const contextEntered = new Promise<void>((resolve) => {
      enteredContext = resolve;
    });
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });

    service1.registerVaultProvider({
      id: 'private-delayed',
      label: 'Private Delayed',
      search: async () => {
        enteredSearch();
        await searchGate;
        return [
          {
            source: 'private-delayed',
            itemId: 'secret-1',
            circle: 'owner_private',
            occurredAt: '2026-12-17T00:00:00.000Z',
            snippet: 'A-ONLY-PRIVATE-SECRET',
          },
        ];
      },
      context: async () => {
        enteredContext();
        await contextGate;
        return {
          source: 'private-delayed',
          itemId: 'secret-1',
          circle: 'owner_private',
          items: [
            {
              itemId: 'secret-1',
              circle: 'owner_private',
              occurredAt: '2026-12-17T00:00:00.000Z',
              text: 'A-ONLY-PRIVATE-SECRET',
            },
          ],
        };
      },
    });

    service1.registerSessionPrincipal({
      sessionId: 'sess-p24-s1',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
      boundRoomKey: 'wechat:wxid_owner_a',
    });
    service1.registerSessionPrincipal({
      sessionId: 'sess-p24-child',
      role: 'worker',
      tier: 3,
      trustLevel: 'owner',
    });

    const inFlightSearch = service1.vault.search(
      { query: 'secret' },
      makeExec('sess-p24-s1'),
    );
    await searchEntered;

    const inFlightContext = service1.vault.context(
      'private-delayed',
      'secret-1',
      { before: 1, after: 1 },
      makeExec('sess-p24-s1'),
    );
    await contextEntered;

    service1.revokeSessionPrincipal('  sess-p24-s1  ');
    releaseSearch();
    releaseContext();

    await assert.rejects(
      () => inFlightSearch,
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    await assert.rejects(
      () => inFlightContext,
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    assert.equal(service1.isTurnPrivateRead('sess-p24-s1'), false);

    const grandchildPrincipal = service1.resolveSessionPrincipal(grandchildExec);
    assert.equal(grandchildPrincipal.role, 'unknown');
    assert.equal(grandchildPrincipal.tier, 0);
    assert.equal(grandchildPrincipal.trustLevel, 'untrusted');
    assert.deepEqual(grandchildPrincipal.allowedCircles, []);
    await assert.rejects(
      () => service1.vault.search({ query: 'secret' }, grandchildExec),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );
    db1.close();

    const db2 = openHubDb({ stateDir });
    try {
      const service2 = createHubService(hubCtx, { db: db2, guard: createDoorGuard() });
      service2.registerVaultProvider({
        id: 'private-restarted',
        label: 'Private Restarted',
        search: async () => [
          {
            source: 'private-restarted',
            itemId: 'secret-2',
            circle: 'owner_private',
            occurredAt: '2026-12-17T00:01:00.000Z',
            snippet: 'RESTART-SECRET',
          },
        ],
      });
      const restartedPrincipal = service2.resolveSessionPrincipal(makeExec('sess-p24-s1'));
      assert.equal(restartedPrincipal.role, 'unknown');
      assert.equal(restartedPrincipal.tier, 0);
      assert.equal(restartedPrincipal.trustLevel, 'untrusted');
      assert.deepEqual(restartedPrincipal.allowedCircles, []);
      await assert.rejects(
        () => service2.vault.search({ query: 'secret' }, makeExec('sess-p24-s1')),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
      );
      service2.registerSessionPrincipal({
        sessionId: 'sess-p24-child',
        role: 'worker',
        tier: 3,
        trustLevel: 'owner',
      });
      const restartedGrandchild = service2.resolveSessionPrincipal(grandchildExec);
      assert.equal(restartedGrandchild.tier, 0);
      assert.deepEqual(restartedGrandchild.allowedCircles, []);
      await assert.rejects(
        () => service2.vault.search({ query: 'secret' }, grandchildExec),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
      );
    } finally {
      db2.close();
    }
  } finally {
    try {
      db1.close();
    } catch {
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Pass-25 P0-3B: surfaces revokeSessionPrincipal DB write failure and opportunistically persists pending revocations once writable', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-p25-ro-revoke-'));
  const db1 = openHubDb({ stateDir });
  const loggedErrors: unknown[] = [];
  try {
    const ctx = {
      logger: {
        error: (...args: unknown[]) => {
          loggedErrors.push(args);
        },
      },
    };
    const service1 = createHubService(ctx, { db: db1, guard: createDoorGuard() });
    service1.registerVaultProvider({
      id: 'private-ro',
      label: 'Private ReadOnly',
      search: async () => [
        {
          source: 'private-ro',
          itemId: 'secret-ro-1',
          circle: 'owner_private',
          occurredAt: '2026-12-17T00:05:00.000Z',
          snippet: 'RO-PRIVATE-SECRET',
        },
      ],
    });
    service1.registerSessionPrincipal({
      sessionId: 'sess-p25-ro-s1',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
      boundRoomKey: 'wechat:wxid_owner_a',
    });

    db1.db.exec('PRAGMA query_only = ON;');
    assert.throws(() => {
      service1.revokeSessionPrincipal('sess-p25-ro-s1');
    });
    assert.ok(loggedErrors.length >= 1);

    const revokedInMemory = service1.resolveSessionPrincipal(makeExec('sess-p25-ro-s1'));
    assert.equal(revokedInMemory.tier, 0);
    assert.equal(revokedInMemory.role, 'unknown');
    assert.equal(service1.isSessionRevoked('sess-p25-ro-s1'), true);
    await assert.rejects(
      () => service1.vault.search({ query: 'secret' }, makeExec('sess-p25-ro-s1')),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
    );

    db1.db.exec('PRAGMA query_only = OFF;');
    service1.resolveSessionPrincipal(makeExec('sess-p25-ro-other'));
    db1.close();

    const db2 = openHubDb({ stateDir });
    try {
      const service2 = createHubService({}, { db: db2, guard: createDoorGuard() });
      service2.registerVaultProvider({
        id: 'private-ro-restarted',
        label: 'Private ReadOnly Restarted',
        search: async () => [
          {
            source: 'private-ro-restarted',
            itemId: 'secret-ro-2',
            circle: 'owner_private',
            occurredAt: '2026-12-17T00:06:00.000Z',
            snippet: 'RO-RESTART-SECRET',
          },
        ],
      });
      const afterRestart = service2.resolveSessionPrincipal(makeExec('sess-p25-ro-s1'));
      assert.equal(afterRestart.tier, 0);
      assert.equal(afterRestart.role, 'unknown');
      assert.deepEqual(afterRestart.allowedCircles, []);
      assert.equal(service2.isSessionRevoked('sess-p25-ro-s1'), true);
      await assert.rejects(
        () => service2.vault.search({ query: 'secret' }, makeExec('sess-p25-ro-s1')),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_FORBIDDEN',
      );
    } finally {
      db2.close();
    }
  } finally {
    try {
      db1.close();
    } catch {
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Pass-26 Hub ancestry registration parity: rejects setSessionTurnOverride, registerSessionPrincipal, and markTurnPrivateRead on a revoked root grandchild', () => {
  const db = openHubDb({ inMemory: true });
  try {
    const rootAgent = {
      id: 'sess-p26-root',
      session: { id: 'sess-p26-root', header: { delegationDepth: 0 } },
    };
    const childAgent = {
      id: 'sess-p26-child',
      session: {
        id: 'sess-p26-child',
        header: {
          origin: 'subagent',
          delegationDepth: 1,
          parentSessionId: 'sess-p26-root',
          rootSessionId: 'sess-p26-root',
        },
      },
    };
    const grandchildAgent = {
      id: 'sess-p26-grandchild',
      session: {
        id: 'sess-p26-grandchild',
        header: {
          origin: 'subagent',
          delegationDepth: 2,
          parentSessionId: 'sess-p26-child',
          rootSessionId: 'sess-p26-root',
        },
      },
    };
    const agentsMap = new Map<string, unknown>([
      ['sess-p26-root', rootAgent],
      ['sess-p26-child', childAgent],
      ['sess-p26-grandchild', grandchildAgent],
    ]);
    const service = createHubService(
      {
        agents: {
          get: (id: string) => agentsMap.get(id),
        },
      },
      { db, guard: createDoorGuard() },
    );

    service.registerSessionPrincipal({
      sessionId: 'sess-p26-root',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    service.revokeSessionPrincipal('sess-p26-root');

    service.setSessionTurnOverride('sess-p26-grandchild', 3, 60_000);
    service.registerSessionPrincipal({
      sessionId: 'sess-p26-grandchild',
      role: 'worker',
      tier: 3,
      trustLevel: 'owner',
    });
    service.markTurnPrivateRead('sess-p26-grandchild');

    const internals = service as unknown as {
      sessionTurnOverrides: Map<string, unknown>;
      sessionPrincipals: Map<string, unknown>;
    };
    assert.equal(internals.sessionTurnOverrides.has('sess-p26-grandchild'), false);
    assert.equal(internals.sessionPrincipals.has('sess-p26-grandchild'), false);
    assert.equal(service.isTurnPrivateRead('sess-p26-grandchild'), false);

    const resolved = service.resolveSessionPrincipal({
      agent: grandchildAgent as ToolExecutionContext['agent'],
    });
    assert.equal(resolved.tier, 0);
    assert.equal(resolved.role, 'unknown');
    assert.deepEqual(resolved.allowedCircles, []);
  } finally {
    db.close();
  }
});

test('getAgentsService never falls through to throwing ctx.agents getter under Cordis 4.2', () => {
  const db = openHubDb({ inMemory: true });
  try {
    const strictCordisCtx: Record<string, unknown> = {
      get(_name: string) {
        return undefined;
      },
      on() {
        return () => {};
      },
    };
    Object.defineProperty(strictCordisCtx, 'agents', {
      get() {
        throw new Error('cannot get property "agents" without inject');
      },
    });
    const service = createHubService(
      strictCordisCtx as unknown as Parameters<typeof createHubService>[0],
      { db, guard: createDoorGuard() },
    );
    assert.doesNotThrow(() => {
      service.registerSessionPrincipal({
        sessionId: 'sess-cordis-strict-1',
        role: 'owner_session',
        tier: 3,
        trustLevel: 'owner',
        boundRoomKey: 'wechat:wxid_owner',
      });
      service.setSessionTurnOverride('sess-cordis-strict-1', 2, 60_000);
      service.markTurnPrivateRead('sess-cordis-strict-1');
    });
    assert.equal(service.getSessionPrincipal('sess-cordis-strict-1')?.role, 'owner_session');
    assert.equal(service.isTurnPrivateRead('sess-cordis-strict-1'), true);
  } finally {
    db.close();
  }
});

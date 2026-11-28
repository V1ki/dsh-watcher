import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import {
  MAX_NAS_SEARCH_LIMIT,
  UNTRUSTED_NAS_MATERIAL_WARNING,
  apply,
  formatNasSearchToolOutput,
  searchNasArchive,
  type NasSearchResult,
  type NasSearchToolOutput,
} from '../src/index.js';

interface MockNasMessage {
  id: number | string;
  session: string;
  session_name?: string;
  sender: string;
  sender_name?: string;
  text: string;
  ts: number;
}

function createMockNasServer(
  sessions: Array<{ session: string; name: string; count: number; last_ts: number }>,
  messagesBySession: Record<string, MockNasMessage[]>,
  serverMaxPageSize = 50,
  options: { throwAfterPage?: number; repeatCursorAtPage?: number } = {},
) {
  const requests: string[] = [];
  const fetcher = async (url: string) => {
    if (url.endsWith('/api/login')) {
      return {
        status: 200,
        ok: true,
        headers: { get: (k: string) => (k.toLowerCase() === 'set-cookie' ? 'sid=ok; Path=/' : null) },
        json: async () => ({ ok: true }),
      };
    }
    if (url.endsWith('/api/sessions')) {
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify(sessions),
        json: async () => sessions,
      };
    }
    if (url.includes('/api/messages')) {
      requests.push(url);
      const parsed = new URL(url);
      const session = parsed.searchParams.get('session') || '';
      const before = parsed.searchParams.get('before');
      const reqLimit = Number(parsed.searchParams.get('limit')) || 50;
      const pageSize = Math.min(serverMaxPageSize, reqLimit);
      const all = messagesBySession[session] || [];
      const pageIndex = before ? Number(before.replace(/^p/, '')) : 0;
      if (options.throwAfterPage !== undefined && pageIndex > options.throwAfterPage) {
        throw new Error(`Unexpected over-fetch at page ${pageIndex}`);
      }
      const start = pageIndex * pageSize;
      const slice = all.slice(start, start + pageSize);
      const hasNext = start + pageSize < all.length;
      const next =
        options.repeatCursorAtPage !== undefined && pageIndex === options.repeatCursorAtPage
          ? 'p0'
          : hasNext
            ? `p${pageIndex + 1}`
            : undefined;
      const body = next ? { messages: slice, next } : { messages: slice };
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify(body),
        json: async () => body,
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  return { fetcher, requests };
}

test('NAS search reaches morning window past >250 newer messages and stops promptly at since', async (t) => {
  const nasDir = mkdtempSync(join(tmpdir(), 'wxarc-nas-morning-'));
  t.after(() => rmSync(nasDir, { recursive: true, force: true }));
  writeFileSync(join(nasDir, '访问密码.txt'), '访问密码：morning-pass\n');

  const t10 = Math.floor(Date.parse('2026-11-27T10:00:00+08:00') / 1000);
  const t09 = Math.floor(Date.parse('2026-11-27T09:00:00+08:00') / 1000);
  const messages: MockNasMessage[] = [];
  for (let i = 0; i < 320; i += 1) {
    messages.push({
      id: 9000 - i,
      session: 'active@chatroom',
      sender: `wxid_u${i % 4}`,
      sender_name: `成员${i % 4}`,
      text: `十点后消息-${i}`,
      ts: t10 + 36000 - i * 100,
    });
  }
  for (let i = 0; i < 55; i += 1) {
    messages.push({
      id: 5000 - i,
      session: 'active@chatroom',
      sender: `wxid_m${i % 3}`,
      sender_name: `早班${i % 3}`,
      text: `早间九点讨论-${i}`,
      ts: t10 - 1 - i * 60,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    messages.push({
      id: 1000 - i,
      session: 'active@chatroom',
      sender: 'wxid_old',
      sender_name: '更早成员',
      text: `九点前消息-${i}`,
      ts: t09 - 60 - i * 60,
    });
  }

  const { fetcher, requests } = createMockNasServer(
    [{ session: 'active@chatroom', name: '高频测试群', count: messages.length, last_ts: t10 + 36000 }],
    { 'active@chatroom': messages },
    50,
    { throwAfterPage: 7 },
  );

  const res = await searchNasArchive(
    {
      session: '高频测试群',
      since: '2026-11-27T09:00:00+08:00',
      until: '2026-11-27T10:00:00+08:00',
      limit: 50,
    },
    { baseUrl: 'http://198.51.100.30:28787', archivePath: nasDir, fetcher },
  );

  assert.equal(new URL(requests[0]!).searchParams.get('before'), null);
  assert.equal(new URL(requests[0]!).searchParams.get('date'), '2026-11-27');
  assert.equal(new URL(requests[0]!).searchParams.get('limit'), '100');
  assert.equal(requests.length, 8);
  assert.equal(res.count, 50);
  assert.equal(res.totalMatched, 55);
  assert.equal(res.remaining, 5);
  assert.equal(res.hasMore, true);
  assert.equal(res.truncated, true);
  assert.match(res.nextCursor || '', /^nas1_/);
  assert.equal(res.items[0]!.text, '早间九点讨论-0');
  assert.equal(res.items[49]!.text, '早间九点讨论-49');
  assert.equal(res.items[0]!.session, 'active@chatroom');
  assert.equal(res.items[0]!.sessionName, '高频测试群');
  assert.equal(res.scannedRange?.pagesFetched, 8);
  assert.equal(res.scannedRange?.hitPageCap, undefined);
  assert.match(res.scannedRange?.oldest || '', /\+08:00$/);
  assert.match(res.scannedRange?.newest || '', /\+08:00$/);
});

test('NAS cursor pagination covers 100 matches (40->40->20) with same-timestamp boundary split and lookahead cap', async (t) => {
  const nasDir = mkdtempSync(join(tmpdir(), 'wxarc-nas-cursor-'));
  t.after(() => rmSync(nasDir, { recursive: true, force: true }));
  writeFileSync(join(nasDir, '访问密码.txt'), '访问密码：cursor-pass\n');

  const sameTsBoundary = 1795790525;
  const sameTsSecond = sameTsBoundary - 900;
  const windowSince = sameTsBoundary - 3600;
  const windowUntil = sameTsBoundary + 600;

  const messages: MockNasMessage[] = [];
  for (let i = 0; i < 100; i += 1) {
    const id = 1552842 - i;
    let ts = windowUntil - 10 - i * 20;
    if (i === 39 || i === 40) {
      ts = sameTsBoundary;
    } else if (i === 79 || i === 80) {
      ts = sameTsSecond;
    } else if (i < 39) {
      ts = sameTsBoundary + (39 - i) * 5;
    } else if (i < 79) {
      ts = sameTsSecond + (79 - i) * 5;
    } else {
      ts = sameTsSecond - (i - 80) * 5;
    }
    messages.push({
      id,
      session: 'cursor@chatroom',
      sender: `wxid_s${i % 2}`,
      sender_name: `发言人${i % 2}`,
      text: `窗口消息-${id}`,
      ts,
    });
  }
  assert.equal(messages[39]!.id, 1552803);
  assert.equal(messages[40]!.id, 1552802);
  assert.equal(messages[39]!.ts, sameTsBoundary);
  assert.equal(messages[40]!.ts, sameTsBoundary);

  messages.push({
    id: 1552000,
    session: 'cursor@chatroom',
    sender: 'wxid_old',
    sender_name: '旧发言人',
    text: '窗口外旧消息',
    ts: windowSince - 100,
  });

  const { fetcher } = createMockNasServer(
    [{ session: 'cursor@chatroom', name: '分页验证群', count: messages.length, last_ts: windowUntil }],
    { 'cursor@chatroom': messages },
    50,
  );

  const baseInput = {
    session: '分页验证群',
    since: windowSince,
    until: windowUntil,
    limit: 40,
  };
  const opts = { baseUrl: 'http://198.51.100.31:28787', archivePath: nasDir, fetcher };

  const p1 = await searchNasArchive(baseInput, opts);
  assert.equal(p1.count, 40);
  assert.equal(p1.totalMatched, 100);
  assert.equal(p1.remaining, 60);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.truncated, true);
  assert.ok(p1.nextCursor);
  assert.equal(p1.items[39]!.id, 1552803);

  const p2 = await searchNasArchive({ ...baseInput, cursor: p1.nextCursor }, opts);
  assert.equal(p2.count, 40);
  assert.equal(p2.totalMatched, undefined);
  assert.equal(p2.remaining, 20);
  assert.equal(p2.hasMore, true);
  assert.equal(p2.truncated, true);
  assert.ok(p2.nextCursor);
  assert.equal(p2.items[0]!.id, 1552802);

  const p3 = await searchNasArchive({ ...baseInput, cursor: p2.nextCursor }, opts);
  assert.equal(p3.count, 20);
  assert.equal(p3.remaining, 0);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.truncated, false);
  assert.equal(p3.nextCursor, undefined);

  const combinedIds = [...p1.items, ...p2.items, ...p3.items].map((item) => item.id);
  const expectedIds = messages.slice(0, 100).map((m) => m.id);
  assert.equal(combinedIds.length, 100);
  assert.equal(new Set(combinedIds).size, 100);
  assert.deepEqual(combinedIds, expectedIds);

  const hugeWindow: MockNasMessage[] = [];
  for (let i = 0; i < 350; i += 1) {
    hugeWindow.push({
      id: 3000 - i,
      session: 'huge@chatroom',
      sender: 'wxid_h',
      sender_name: '高频人',
      text: `海量窗口-${i}`,
      ts: windowUntil - i,
    });
  }
  const hugeMock = createMockNasServer(
    [{ session: 'huge@chatroom', name: '海量窗口群', count: hugeWindow.length, last_ts: windowUntil }],
    { 'huge@chatroom': hugeWindow },
    50,
  );
  const lookaheadCapped = await searchNasArchive(
    { session: '海量窗口群', since: windowSince, until: windowUntil, limit: 40 },
    { baseUrl: 'http://198.51.100.32:28787', archivePath: nasDir, fetcher: hugeMock.fetcher },
  );
  assert.equal(lookaheadCapped.count, 40);
  assert.equal(lookaheadCapped.hasMore, true);
  assert.equal(lookaheadCapped.truncated, true);
  assert.equal(lookaheadCapped.totalMatched, undefined);
  assert.equal(lookaheadCapped.remaining, undefined);
  assert.ok((lookaheadCapped.remainingAtLeast ?? 0) >= 210);
  assert.ok(lookaheadCapped.nextCursor);
});

test('NAS search avoids false-positive truncated, handles exact boundary, short-circuits since > until, and rejects malformed cursors', async (t) => {
  const nasDir = mkdtempSync(join(tmpdir(), 'wxarc-nas-edge-'));
  t.after(() => rmSync(nasDir, { recursive: true, force: true }));
  writeFileSync(join(nasDir, '访问密码.txt'), '访问密码：edge-pass\n');

  const tBase = Math.floor(Date.parse('2026-11-27T09:00:00+08:00') / 1000);
  const raw50Only10Match: MockNasMessage[] = [];
  for (let i = 0; i < 20; i += 1) {
    raw50Only10Match.push({
      id: 500 - i,
      session: 'edge@chatroom',
      sender: 'wxid_a',
      text: `晚于until-${i}`,
      ts: tBase + 7200 + (20 - i),
    });
  }
  for (let i = 0; i < 10; i += 1) {
    raw50Only10Match.push({
      id: 400 - i,
      session: 'edge@chatroom',
      sender: 'wxid_a',
      text: `命中窗口-${i}`,
      ts: tBase + 1000 - i * 10,
    });
  }
  for (let i = 0; i < 20; i += 1) {
    raw50Only10Match.push({
      id: 300 - i,
      session: 'edge@chatroom',
      sender: 'wxid_a',
      text: `早于since-${i}`,
      ts: tBase - 100 - i * 10,
    });
  }

  const mock10 = createMockNasServer(
    [{ session: 'edge@chatroom', name: '边界群', count: 50, last_ts: tBase + 7300 }],
    { 'edge@chatroom': raw50Only10Match },
    50,
  );
  const noFalseTrunc = await searchNasArchive(
    {
      session: '边界群',
      since: tBase,
      until: tBase + 3600,
      limit: 40,
    },
    { baseUrl: 'http://198.51.100.33:28787', archivePath: nasDir, fetcher: mock10.fetcher },
  );
  assert.equal(noFalseTrunc.count, 10);
  assert.equal(noFalseTrunc.hasMore, false);
  assert.equal(noFalseTrunc.truncated, false);
  assert.equal(noFalseTrunc.totalMatched, 10);
  assert.equal(noFalseTrunc.remaining, 0);
  assert.equal(noFalseTrunc.nextCursor, undefined);

  const exact40: MockNasMessage[] = Array.from({ length: 40 }, (_, i) => ({
    id: 800 - i,
    session: 'exact@chatroom',
    sender: 'wxid_b',
    text: `正好40条-${i}`,
    ts: tBase + 3000 - i * 10,
  }));
  const mockExact = createMockNasServer(
    [{ session: 'exact@chatroom', name: '精确边界群', count: 40, last_ts: tBase + 3000 }],
    { 'exact@chatroom': exact40 },
    50,
  );
  const exactRes = await searchNasArchive(
    {
      session: '精确边界群',
      since: tBase,
      until: tBase + 3600,
      limit: 40,
    },
    { baseUrl: 'http://198.51.100.34:28787', archivePath: nasDir, fetcher: mockExact.fetcher },
  );
  assert.equal(exactRes.count, 40);
  assert.equal(exactRes.hasMore, false);
  assert.equal(exactRes.truncated, false);
  assert.equal(exactRes.totalMatched, 40);
  assert.equal(exactRes.remaining, 0);
  assert.equal(exactRes.nextCursor, undefined);

  let calledOnInvalidRange = false;
  const invalidRange = await searchNasArchive(
    {
      session: '边界群',
      since: '2026-11-27T12:00:00+08:00',
      until: '2026-11-27T09:00:00+08:00',
      limit: 20,
    },
    {
      baseUrl: 'http://198.51.100.34:28787',
      archivePath: nasDir,
      fetcher: async () => {
        calledOnInvalidRange = true;
        throw new Error('Should not fetch on since > until');
      },
    },
  );
  assert.equal(calledOnInvalidRange, false);
  assert.equal(invalidRange.count, 0);
  assert.deepEqual(invalidRange.items, []);
  assert.equal(invalidRange.hasMore, false);
  assert.equal(invalidRange.truncated, false);
  assert.equal(invalidRange.totalMatched, 0);
  assert.equal(invalidRange.remaining, 0);
  assert.equal(invalidRange.nextCursor, undefined);

  const encodeRaw = (obj: unknown) => `nas1_${Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')}`;
  const malformedCursors = [
    'bad_prefix',
    'nas1_',
    'nas1_!!!invalid!!!',
    `nas1_${Buffer.from('not-json', 'utf8').toString('base64url')}`,
    encodeRaw({ v: 2, b: 'p1' }),
    encodeRaw({ v: 1 }),
    encodeRaw({ v: 1, b: '' }),
    encodeRaw({ v: 1, m: {} }),
    encodeRaw({ v: 1, m: { __proto__: 'p1' } }),
    encodeRaw({ v: 1, ct: -5 }),
    encodeRaw({ v: 1, o: -1 }),
    `nas1_${'a'.repeat(520)}`,
  ];
  for (const badCursor of malformedCursors) {
    await assert.rejects(
      () =>
        searchNasArchive(
          { query: '测试', cursor: badCursor },
          { baseUrl: 'http://198.51.100.34:28787', archivePath: nasDir, fetcher: mockExact.fetcher },
        ),
      TypeError,
    );
  }
  assert.equal(MAX_NAS_SEARCH_LIMIT, 50);
});

test('NAS search reports skip-cap and window-cap via scannedRange + nextCursor, resumes cleanly, and guards cursor cycles', async (t) => {
  const nasDir = mkdtempSync(join(tmpdir(), 'wxarc-nas-cap-'));
  t.after(() => rmSync(nasDir, { recursive: true, force: true }));
  writeFileSync(join(nasDir, '访问密码.txt'), '访问密码：cap-pass\n');

  const t10 = Math.floor(Date.parse('2026-11-27T10:00:00+08:00') / 1000);
  const t09 = Math.floor(Date.parse('2026-11-27T09:00:00+08:00') / 1000);

  const deepMessages: MockNasMessage[] = [];
  for (let i = 0; i < 4200; i += 1) {
    deepMessages.push({
      id: 90000 - i,
      session: 'deep@chatroom',
      sender: 'wxid_spam',
      sender_name: '刷屏王',
      text: `十点后刷屏-${i}`,
      ts: t10 + 45000 - i * 10,
    });
  }
  for (let i = 0; i < 12; i += 1) {
    deepMessages.push({
      id: 1000 - i,
      session: 'deep@chatroom',
      sender: 'wxid_m',
      sender_name: '早间人',
      text: `深层早间命中-${i}`,
      ts: t10 - 60 - i * 60,
    });
  }
  deepMessages.push({
    id: 500,
    session: 'deep@chatroom',
    sender: 'wxid_old',
    text: '九点前',
    ts: t09 - 120,
  });

  const deepMock = createMockNasServer(
    [{ session: 'deep@chatroom', name: '超深刷屏群', count: deepMessages.length, last_ts: t10 + 45000 }],
    { 'deep@chatroom': deepMessages },
    100,
  );
  const deepInput = {
    session: '超深刷屏群',
    since: '2026-11-27T09:00:00+08:00',
    until: '2026-11-27T10:00:00+08:00',
    limit: 30,
  };
  const deepOpts = { baseUrl: 'http://198.51.100.35:28787', archivePath: nasDir, fetcher: deepMock.fetcher };

  const capHit = await searchNasArchive(deepInput, deepOpts);
  assert.equal(capHit.count, 0);
  assert.deepEqual(capHit.items, []);
  assert.equal(capHit.hasMore, true);
  assert.equal(capHit.truncated, true);
  assert.equal(capHit.scannedRange?.pagesFetched, 40);
  assert.equal(capHit.scannedRange?.hitPageCap, true);
  assert.match(capHit.scannedRange?.oldest || '', /\+08:00$/);
  assert.ok(capHit.nextCursor);

  const resumed = await searchNasArchive({ ...deepInput, cursor: capHit.nextCursor }, deepOpts);
  assert.equal(resumed.count, 12);
  assert.equal(resumed.hasMore, false);
  assert.equal(resumed.truncated, false);
  assert.equal(resumed.remaining, 0);
  assert.equal(resumed.nextCursor, undefined);
  assert.equal(resumed.scannedRange?.hitPageCap, undefined);
  assert.equal(resumed.items[0]!.text, '深层早间命中-0');
  assert.equal(resumed.items[11]!.text, '深层早间命中-11');

  const sparseMessages: MockNasMessage[] = [];
  for (let p = 0; p < 10; p += 1) {
    for (let j = 0; j < 50; j += 1) {
      const idx = p * 50 + j;
      sparseMessages.push({
        id: 20000 - idx,
        session: 'sparse@chatroom',
        sender: j < 2 ? 'wxid_target' : 'wxid_other',
        sender_name: j < 2 ? '目标发言人' : '无关人',
        text: `窗口稀疏消息-${p}-${j}`,
        ts: t10 - 1 - idx * 5,
      });
    }
  }
  const sparseMock = createMockNasServer(
    [{ session: 'sparse@chatroom', name: '稀疏筛选群', count: sparseMessages.length, last_ts: t10 }],
    { 'sparse@chatroom': sparseMessages },
    50,
  );
  const sparseInput = {
    session: '稀疏筛选群',
    sender: '目标发言人',
    since: t09,
    until: t10,
    limit: 40,
  };
  const sparseOpts = { baseUrl: 'http://198.51.100.36:28787', archivePath: nasDir, fetcher: sparseMock.fetcher };

  const w1 = await searchNasArchive(sparseInput, sparseOpts);
  assert.equal(w1.count, 16);
  assert.equal(w1.hasMore, true);
  assert.equal(w1.truncated, true);
  assert.equal(w1.scannedRange?.pagesFetched, 8);
  assert.equal(w1.scannedRange?.hitPageCap, true);
  assert.ok(w1.nextCursor);

  const w2 = await searchNasArchive({ ...sparseInput, cursor: w1.nextCursor }, sparseOpts);
  assert.equal(w2.count, 4);
  assert.equal(w2.hasMore, false);
  assert.equal(w2.truncated, false);
  assert.equal(w2.remaining, 0);
  assert.equal(w2.nextCursor, undefined);
  assert.equal(w2.scannedRange?.hitPageCap, undefined);

  const loopMessages: MockNasMessage[] = Array.from({ length: 120 }, (_, i) => ({
    id: 3000 - i,
    session: 'loop@chatroom',
    sender: 'wxid_l',
    text: `循环测试-${i}`,
    ts: t10 + 5000 - i * 10,
  }));
  const loopMock = createMockNasServer(
    [{ session: 'loop@chatroom', name: '循环保护群', count: loopMessages.length, last_ts: t10 + 5000 }],
    { 'loop@chatroom': loopMessages },
    50,
    { repeatCursorAtPage: 1 },
  );
  const loopRes = await searchNasArchive(
    { session: '循环保护群', since: t09, until: t10, limit: 20 },
    { baseUrl: 'http://198.51.100.37:28787', archivePath: nasDir, fetcher: loopMock.fetcher },
  );
  assert.equal(loopRes.count, 0);
  assert.equal(loopRes.hasMore, false);
  assert.equal(loopRes.truncated, false);
  assert.equal(loopRes.scannedRange?.pagesFetched, 3);
});

test('formatNasSearchToolOutput and registered wxarc_nas_search tool compact single/multi sessions and colliding senders without losing security fields', async (t) => {
  const singleResult: NasSearchResult = {
    ok: true,
    readOnly: true,
    source: 'nas_wxarc_archive',
    untrustedReferenceMaterial: true,
    warning: UNTRUSTED_NAS_MATERIAL_WARNING,
    query: '',
    count: 3,
    limit: 20,
    truncated: true,
    hasMore: true,
    totalMatched: 10,
    remaining: 7,
    nextCursor: 'nas1_demo',
    scannedRange: {
      oldestTs: 1795780000,
      newestTs: 1795783600,
      oldest: '2026-11-27T09:00:00+08:00',
      newest: '2026-11-27T10:00:00+08:00',
      pagesFetched: 2,
    },
    items: [
      { id: 3, session: 'grp1@chatroom', sessionName: '核心群', sender: '张三', senderId: 'wxid_z1', text: '消息一', ts: 1795783600 },
      { id: 2, session: 'grp1@chatroom', sessionName: '核心群', sender: '张三', senderId: 'wxid_z2', text: '消息二', ts: 1795782000 },
      { id: 1, session: 'grp1@chatroom', sessionName: '核心群', sender: '李四', senderId: 'wxid_li', text: '消息三', ts: 1795780000 },
    ],
  };

  const singleCompact = formatNasSearchToolOutput(singleResult);
  assert.equal(singleCompact.ok, true);
  assert.equal(singleCompact.readOnly, true);
  assert.equal(singleCompact.untrustedReferenceMaterial, true);
  assert.equal(singleCompact.warning, UNTRUSTED_NAS_MATERIAL_WARNING);
  assert.equal(singleCompact.totalMatched, 10);
  assert.equal(singleCompact.remaining, 7);
  assert.equal(singleCompact.hasMore, true);
  assert.equal(singleCompact.truncated, true);
  assert.equal(singleCompact.nextCursor, 'nas1_demo');
  assert.deepEqual(singleCompact.scannedRange, singleResult.scannedRange);
  assert.equal(singleCompact.session, 'grp1@chatroom');
  assert.equal(singleCompact.sessionName, '核心群');
  assert.equal(singleCompact.sessions, undefined);
  assert.deepEqual(singleCompact.senders, {
    wxid_z1: '张三',
    wxid_z2: '张三',
    wxid_li: '李四',
  });
  assert.equal(singleCompact.items[0]!.session, undefined);
  assert.equal('sessionName' in singleCompact.items[0]!, false);
  assert.equal(singleCompact.items[0]!.sender, '张三');
  assert.equal(singleCompact.items[0]!.senderId, 'wxid_z1');
  assert.equal(singleCompact.items[1]!.sender, '张三');
  assert.equal(singleCompact.items[1]!.senderId, 'wxid_z2');
  assert.equal(singleCompact.items[2]!.sender, '李四');
  assert.equal(singleCompact.items[2]!.senderId, undefined);
  assert.equal(singleResult.items[0]!.session, 'grp1@chatroom');
  assert.equal(singleResult.items[0]!.sessionName, '核心群');
  assert.equal(singleResult.items[2]!.senderId, 'wxid_li');

  const multiResult: NasSearchResult = {
    ...singleResult,
    count: 2,
    truncated: false,
    hasMore: false,
    nextCursor: undefined,
    items: [
      { id: 10, session: 'grp1@chatroom', sessionName: '核心群', sender: '王五', senderId: 'wxid_w', text: 'A群消息', ts: 1795783600 },
      { id: 9, session: 'grp2@chatroom', sessionName: '外围群', sender: '赵六', senderId: 'wxid_z', text: 'B群消息', ts: 1795783500 },
    ],
  };
  const multiCompact = formatNasSearchToolOutput(multiResult);
  assert.equal(multiCompact.session, undefined);
  assert.equal(multiCompact.sessionName, undefined);
  assert.deepEqual(multiCompact.sessions, {
    'grp1@chatroom': '核心群',
    'grp2@chatroom': '外围群',
  });
  assert.equal(multiCompact.items[0]!.session, 'grp1@chatroom');
  assert.equal(multiCompact.items[1]!.session, 'grp2@chatroom');
  assert.equal('sessionName' in multiCompact.items[0]!, false);
  assert.equal(multiCompact.items[0]!.senderId, undefined);
  assert.equal(multiCompact.items[1]!.senderId, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'wxarc-nas-tool-'));
  const hubDb = openHubDb({ inMemory: true });
  const hub = createHubService({}, { db: hubDb, guard: createDoorGuard() });
  t.after(() => {
    hubDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const dbPath = join(dir, 'tool-nas.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE messages(id INTEGER PRIMARY KEY, session TEXT, session_name TEXT, sender TEXT, sender_id TEXT, text TEXT, ts INTEGER)',
  );
  const ins = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)');
  ins.run(103, 'proj@chatroom', '研发群', '小明', 'wxid_xm', '第三条记录', 1795790530);
  ins.run(102, 'proj@chatroom', '研发群', '小红', 'wxid_xh', '第二条记录', 1795790525);
  ins.run(101, 'proj@chatroom', '研发群', '小明', 'wxid_xm', '第一条记录', 1795790520);
  db.close();

  const tools = new Map<string, Record<string, any>>();
  const disposers: Array<() => unknown> = [];
  const ctx: any = {
    hub,
    watcher: hub,
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port: 19999, register: () => () => {} },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (keys: string[], fn: (child: any) => void) => {
      if (keys.includes('tools')) {
        fn({
          effect: (ef: () => () => unknown) => disposers.push(ef()),
          tools: {
            register: (def: Record<string, any>) => {
              tools.set(def.name, def);
              return () => tools.delete(def.name);
            },
          },
        });
      }
      if (keys.includes('hub')) {
        fn({
          hub,
          watcher: hub,
          effect: (ef: () => () => unknown) => disposers.push(ef()),
          tools: {
            register: (def: Record<string, any>) => {
              tools.set(def.name, def);
              return () => tools.delete(def.name);
            },
          },
        });
      }
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  t.after(async () => {
    for (const d of disposers.reverse()) {
      await d();
    }
  });

  apply(ctx, {
    stateDir: dir,
    url: 'http://127.0.0.1:1',
    pollMs: 3000,
    retain: 1000,
    nasArchivePath: dbPath,
    defaultNotifyTarget: 'filehelper',
    allowedTargets: ['filehelper'],
    requireApprovalByDefault: false,
  });

  hub.registerSessionPrincipal({ sessionId: 'owner-nas-tool', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  const nasTool = tools.get('wxarc_nas_search')!;
  assert.ok(nasTool);
  assert.ok(nasTool.parameters?.properties?.cursor);
  assert.equal(nasTool.parameters.properties.cursor.maxLength, 512);

  const ownerExec = { agent: { id: 'owner-nas-tool', session: { header: { delegationDepth: 0 } } } };
  const toolPage1 = (await nasTool.execute({ session: '研发群', limit: 2 }, ownerExec)) as NasSearchToolOutput;
  assert.equal(toolPage1.untrustedReferenceMaterial, true);
  assert.equal(toolPage1.session, 'proj@chatroom');
  assert.equal(toolPage1.sessionName, '研发群');
  assert.deepEqual(toolPage1.senders, { wxid_xm: '小明', wxid_xh: '小红' });
  assert.equal(toolPage1.count, 2);
  assert.equal(toolPage1.totalMatched, 3);
  assert.equal(toolPage1.remaining, 1);
  assert.equal(toolPage1.hasMore, true);
  assert.equal(toolPage1.items[0]!.session, undefined);
  assert.equal(toolPage1.items[0]!.senderId, undefined);
  assert.ok(toolPage1.nextCursor);

  const toolPage2 = (await nasTool.execute(
    { session: '研发群', limit: 2, cursor: toolPage1.nextCursor },
    ownerExec,
  )) as NasSearchToolOutput;
  assert.equal(toolPage2.count, 1);
  assert.equal(toolPage2.remaining, 0);
  assert.equal(toolPage2.hasMore, false);
  assert.equal(toolPage2.nextCursor, undefined);
  assert.equal(toolPage2.items[0]!.id, 101);
});

test('Local SQLite (messages, app.db+names, events) and JSONL maintain full cursor pagination, count, and scannedRange parity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-nas-local-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sameTs = 1795790525;
  const rows = Array.from({ length: 10 }, (_, i) => {
    const id = 1552806 - i;
    let ts = sameTs - (i - 4) * 30;
    if (i === 3 || i === 4) {
      ts = sameTs;
    } else if (i < 3) {
      ts = sameTs + (3 - i) * 30;
    }
    return {
      id,
      session: 'local@chatroom',
      sessionName: '本地归档群',
      sender: `成员${i % 2}`,
      senderId: `wxid_l${i % 2}`,
      text: `本地消息-${id}`,
      ts,
    };
  });
  assert.equal(rows[3]!.id, 1552803);
  assert.equal(rows[4]!.id, 1552802);

  const msgDbPath = join(dir, 'messages.sqlite');
  const msgDb = new DatabaseSync(msgDbPath);
  msgDb.exec(
    'CREATE TABLE messages(id INTEGER PRIMARY KEY, session TEXT, session_name TEXT, sender TEXT, sender_id TEXT, text TEXT, ts INTEGER)',
  );
  const msgIns = msgDb.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)');
  for (const r of rows) {
    msgIns.run(r.id, r.session, r.sessionName, r.sender, r.senderId, r.text, r.ts);
  }
  msgIns.run(1552001, 'local@chatroom', '本地归档群', '成员0', 'wxid_l0', '过旧消息', sameTs - 10000);
  msgDb.close();

  const appDbPath = join(dir, 'app.db');
  const appDb = new DatabaseSync(appDbPath);
  appDb.exec('CREATE TABLE names(username TEXT PRIMARY KEY, name TEXT)');
  appDb.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY, session TEXT, sender TEXT, text TEXT, ts INTEGER)');
  appDb.prepare('INSERT INTO names VALUES (?,?)').run('local@chatroom', '本地归档群');
  appDb.prepare('INSERT INTO names VALUES (?,?)').run('wxid_l0', '成员0');
  appDb.prepare('INSERT INTO names VALUES (?,?)').run('wxid_l1', '成员1');
  const appIns = appDb.prepare('INSERT INTO messages VALUES (?,?,?,?,?)');
  for (const r of rows) {
    appIns.run(r.id, r.session, r.senderId, r.text, r.ts);
  }
  appIns.run(1552001, 'local@chatroom', 'wxid_l0', '过旧消息', sameTs - 10000);
  appDb.close();

  const eventsDbPath = join(dir, 'events.sqlite');
  const eventsDb = new DatabaseSync(eventsDbPath);
  eventsDb.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER, kind TEXT, payload TEXT)');
  const evIns = eventsDb.prepare('INSERT INTO events(event_id, kind, payload) VALUES (?,?,?)');
  for (const r of rows) {
    evIns.run(
      r.id,
      'text',
      JSON.stringify({
        session: r.session,
        session_name: r.sessionName,
        sender: r.senderId,
        sender_name: r.sender,
        text: r.text,
        ts: r.ts,
      }),
    );
  }
  evIns.run(
    1552001,
    'text',
    JSON.stringify({
      session: 'local@chatroom',
      session_name: '本地归档群',
      sender: 'wxid_l0',
      sender_name: '成员0',
      text: '过旧消息',
      ts: sameTs - 10000,
    }),
  );
  eventsDb.close();

  const jsonlPath = join(dir, 'archive.jsonl');
  writeFileSync(
    jsonlPath,
    [
      ...rows.map((r) =>
        JSON.stringify({
          id: r.id,
          session: r.session,
          session_name: r.sessionName,
          sender: r.senderId,
          sender_name: r.sender,
          text: r.text,
          ts: r.ts,
        }),
      ),
      JSON.stringify({
        id: 1552001,
        session: 'local@chatroom',
        session_name: '本地归档群',
        sender: 'wxid_l0',
        sender_name: '成员0',
        text: '过旧消息',
        ts: sameTs - 10000,
      }),
    ].join('\n') + '\n',
  );

  const expectedIds = rows.map((r) => r.id);
  for (const archivePath of [msgDbPath, appDbPath, eventsDbPath, jsonlPath]) {
    const queryInput = {
      session: '本地归档群',
      since: sameTs - 1000,
      until: sameTs + 1000,
      limit: 4,
    };
    const p1 = await searchNasArchive(queryInput, { archivePath });
    assert.equal(p1.count, 4, archivePath);
    assert.equal(p1.totalMatched, 10, archivePath);
    assert.equal(p1.remaining, 6, archivePath);
    assert.equal(p1.hasMore, true, archivePath);
    assert.equal(p1.truncated, true, archivePath);
    assert.ok(p1.nextCursor, archivePath);
    assert.ok((p1.scannedRange?.pagesFetched ?? 0) >= 1, archivePath);
    assert.equal(p1.items[3]!.id, 1552803, archivePath);

    const p2 = await searchNasArchive({ ...queryInput, cursor: p1.nextCursor }, { archivePath });
    assert.equal(p2.count, 4, archivePath);
    assert.equal(p2.totalMatched, undefined, archivePath);
    assert.equal(p2.remaining, 2, archivePath);
    assert.equal(p2.hasMore, true, archivePath);
    assert.equal(p2.truncated, true, archivePath);
    assert.ok(p2.nextCursor, archivePath);
    assert.equal(p2.items[0]!.id, 1552802, archivePath);

    const p3 = await searchNasArchive({ ...queryInput, cursor: p2.nextCursor }, { archivePath });
    assert.equal(p3.count, 2, archivePath);
    assert.equal(p3.remaining, 0, archivePath);
    assert.equal(p3.hasMore, false, archivePath);
    assert.equal(p3.truncated, false, archivePath);
    assert.equal(p3.nextCursor, undefined, archivePath);

    const gotIds = [...p1.items, ...p2.items, ...p3.items].map((item) => item.id);
    assert.deepEqual(gotIds, expectedIds, archivePath);
  }
});

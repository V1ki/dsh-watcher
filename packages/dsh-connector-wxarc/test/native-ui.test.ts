import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Config,
  DEFAULT_NATIVE_UI_TIMEOUT_MS,
  NATIVE_UI_OUTER_GRACE_MS,
  OutgoingStickerSender,
  createNativeUiRunner,
  defaultNativeUiHelperPath,
  parseNativeUiOutput,
  type NativeUiFn,
  type NativeUiRequest,
  type NativeUiResult,
} from '../src/index.js';
import { SwiftCua, type CuaJob, type CuaRunner } from '../src/cua.js';
import { prepareImage } from '../src/outgoing-image.js';
import type { ClipboardFn } from '../src/clipboard.js';

function baseNativeState(overrides: Partial<NativeUiResult> = {}): NativeUiResult {
  return {
    ok: true,
    code: 'ok',
    windowBounds: { x: 520, y: 28, width: 880, height: 1024 },
    sessionWxid: 'wxid_yd9fuau9q9bm21',
    chatTitle: 'viki',
    chatCount: '',
    inputVisible: true,
    inputFocused: true,
    draftText: '',
    hasRefer: false,
    inputRect: { x: 840, y: 754, width: 540, height: 238 },
    sendButtonRect: { x: 1320, y: 999, width: 56, height: 34 },
    sendButtonEnabled: false,
    ...overrides,
  };
}

interface ChromeOnlyHarnessOptions {
  elements?: 0 | 4;
  initialSession?: string;
  initialDraft?: string;
  initialRefer?: boolean;
  targetDraftAfterSwitch?: string;
  targetReferAfterSwitch?: boolean;
  unsupportedBuild?: boolean;
  sessionMismatchOn?: 'open_chat' | 'read_input';
  sendButtonAlwaysDisabled?: boolean;
  disableSendBeforeCommit?: boolean;
  keepDraftAfterClick?: boolean;
  throwOnSendClick?: boolean;
  inlineEmoji?: boolean;
  nonMainFirst?: boolean;
  initialFrontmost?: string;
}

function createChromeOnlyHarness(opts: ChromeOnlyHarnessOptions = {}) {
  let activeSession = opts.initialSession ?? 'wxid_other';
  let draftText = opts.initialDraft ?? '';
  let hasRefer = opts.initialRefer ?? false;
  let inputFocused = false;
  let frontmostApp = opts.initialFrontmost ?? 'com.tencent.xinWeChat';
  let activeWindowId = opts.nonMainFirst ? 958 : 1225;
  let sendClickCount = 0;
  let readInputCount = 0;
  let clipCount = 1;
  let copiedText = '';

  const cuaCalls: Array<{ method: string; params: Record<string, unknown>; activate: boolean }> = [];
  const nativeUiCalls: NativeUiRequest[] = [];
  const nativeComposeCalls: unknown[] = [];

  const mainBounds = { x: 520, y: 28, width: 880, height: 1024 };
  const miniBounds = { x: 100, y: 120, width: 414, height: 780 };
  const inputRect = { x: 840, y: 754, width: 540, height: 238 };
  const sendButtonRect = { x: 1320, y: 999, width: 56, height: 34 };

  const runner: CuaRunner = async (file, args) => {
    if (file === '/usr/bin/osascript') {
      return {
        stdout: JSON.stringify({
          bounds: mainBounds,
          usable: [{ x: 0, y: 25, width: 1920, height: 1055 }],
          covers: activeWindowId === 958 ? [miniBounds] : [],
        }),
      };
    }
    const activate = args.includes('--activate');
    const method = args.at(-2) ?? '';
    const params = JSON.parse(args.at(-1) ?? '{}') as Record<string, unknown>;
    cuaCalls.push({ method, params, activate });
    if (activate) frontmostApp = 'com.tencent.xinWeChat';

    if (method === 'getAppState') {
      if (params.windowId === 1225 && activeWindowId !== 1225) {
        throw Object.assign(new Error('not exposed'), {
          code: 1,
          stderr: '[1006] Requested window is not exposed in the app accessibility tree',
        });
      }
      const onMain = activeWindowId === 1225;
      const chromeNodes =
        opts.elements === 0
          ? []
          : [
              {
                role: 'AXWindow',
                subrole: 'AXStandardWindow',
                title: '微信',
                index: 0,
                children: [
                  { role: 'AXButton', subrole: 'AXCloseButton', index: 1 },
                  { role: 'AXButton', subrole: 'AXFullScreenButton', index: 2 },
                  { role: 'AXButton', subrole: 'AXMinimizeButton', index: 3 },
                ],
              },
            ];
      return {
        stdout: JSON.stringify({
          state: {
            info: {
              frontmostApp,
              permissions: { accessibility: true },
              window: onMain
                ? { id: 1225, title: '微信', bounds: mainBounds }
                : { id: 958, title: '设置', bounds: miniBounds },
            },
            windows: [
              ...(opts.nonMainFirst
                ? [{ id: 958, title: '设置', isOnScreen: true, isFocused: !onMain, layer: 0, bounds: miniBounds }]
                : []),
              { id: 1225, title: '微信', isOnScreen: true, isFocused: onMain, layer: 0, bounds: mainBounds },
            ],
            accessibility: {
              nodes: onMain ? chromeNodes : [],
              tree: `Window: "${onMain ? '微信' : '设置'}"; elements=${onMain ? (opts.elements ?? 4) : 0}; truncated=false`,
            },
          },
        }),
      };
    }
    if (method === 'click') {
      if (params.windowId === 1225 && params.coordinateSpace === 'global') {
        activeWindowId = 1225;
      }
      const cx = Number(params.x);
      const cy = Number(params.y);
      if (
        cx >= inputRect.x &&
        cx <= inputRect.x + inputRect.width &&
        cy >= inputRect.y &&
        cy <= inputRect.y + inputRect.height
      ) {
        inputFocused = true;
      }
      if (
        cx >= sendButtonRect.x &&
        cx <= sendButtonRect.x + sendButtonRect.width &&
        cy >= sendButtonRect.y &&
        cy <= sendButtonRect.y + sendButtonRect.height
      ) {
        sendClickCount += 1;
        if (opts.throwOnSendClick) {
          throw new Error('click IPC interrupted');
        }
        if (!opts.keepDraftAfterClick) {
          draftText = '';
          hasRefer = false;
        }
      }
    }
    if (method === 'typeText') {
      const raw = String(params.text ?? '');
      copiedText = raw;
      draftText = opts.inlineEmoji ? raw.replace(/\[旺柴\]/g, '\uFFFC') : raw;
    }
    if (method === 'pressKey' && params.key === 'Cmd+c') {
      clipCount += 1;
    }
    if (method === 'pressKey' && params.key === 'Backspace') {
      draftText = '';
    }
    return { stdout: JSON.stringify({}) };
  };

  const nativeUi: NativeUiFn = async (req) => {
    nativeUiCalls.push(req);
    if (opts.unsupportedBuild) {
      return baseNativeState({
        ok: false,
        code: 'unsupported_build',
        detail: 'Unsupported WeChat Mach-O UUID',
        sessionWxid: '',
        inputVisible: false,
        inputFocused: false,
        inputRect: null,
        sendButtonRect: null,
      });
    }
    if (req.action === 'open_chat') {
      if (req.checkCurrentDraft !== false && (draftText.length > 0 || hasRefer)) {
        return baseNativeState({
          ok: false,
          code: 'unsent_draft',
          detail: '微信中已有未发送草稿或引用，暂停自动操作',
          sessionWxid: activeSession,
          draftText,
          hasRefer,
        });
      }
      if (opts.sessionMismatchOn === 'open_chat') {
        return baseNativeState({
          ok: false,
          code: 'session_mismatch',
          detail: 'SelectSession timed out',
          sessionWxid: activeSession,
        });
      }
      activeSession = req.session ?? activeSession;
      if (opts.targetDraftAfterSwitch !== undefined) {
        draftText = opts.targetDraftAfterSwitch;
      }
      if (opts.targetReferAfterSwitch !== undefined) {
        hasRefer = opts.targetReferAfterSwitch;
      }
      if (draftText.length > 0 || hasRefer) {
        return baseNativeState({
          ok: false,
          code: 'unsent_draft',
          detail: '微信中已有未发送草稿或引用，暂停自动操作',
          sessionWxid: activeSession,
          draftText,
          hasRefer,
        });
      }
      if (req.focus !== false) {
        inputFocused = true;
      }
      return baseNativeState({
        sessionWxid: activeSession,
        chatTitle: 'viki',
        inputFocused,
        draftText,
        hasRefer,
        inputRect,
        sendButtonRect,
        sendButtonEnabled: false,
      });
    }
    if (req.action === 'focus_input') {
      if (req.expectedSession && req.expectedSession !== activeSession) {
        return baseNativeState({
          ok: false,
          code: 'session_mismatch',
          sessionWxid: activeSession,
        });
      }
      inputFocused = true;
      return baseNativeState({
        sessionWxid: activeSession,
        inputFocused,
        draftText,
        hasRefer,
        inputRect,
        sendButtonRect,
        sendButtonEnabled: !opts.sendButtonAlwaysDisabled && draftText.length > 0,
      });
    }
    if (req.action === 'read_input') {
      readInputCount += 1;
      if (
        opts.sessionMismatchOn === 'read_input' &&
        (draftText.length > 0 || readInputCount >= 2)
      ) {
        return baseNativeState({
          ok: false,
          code: 'session_mismatch',
          sessionWxid: 'wxid_wrong',
        });
      }
      if (req.expectedSession && req.expectedSession !== activeSession) {
        return baseNativeState({
          ok: false,
          code: 'session_mismatch',
          sessionWxid: activeSession,
        });
      }
      const sendDisabled =
        Boolean(opts.sendButtonAlwaysDisabled) ||
        (Boolean(opts.disableSendBeforeCommit) && readInputCount >= 3);
      return baseNativeState({
        sessionWxid: activeSession,
        inputFocused,
        draftText,
        hasRefer,
        inputRect,
        sendButtonRect,
        sendButtonEnabled: !sendDisabled && draftText.length > 0,
      });
    }
    return baseNativeState({
      sessionWxid: activeSession,
      inputFocused,
      draftText,
      hasRefer,
      inputRect,
      sendButtonRect,
      sendButtonEnabled: !opts.sendButtonAlwaysDisabled && draftText.length > 0,
    });
  };

  const pasteboard: ClipboardFn = async (req) => {
    if (req.action === 'snapshot') return { count: clipCount, items: [{ plain: 'orig' }] };
    if (req.action === 'read') return { count: clipCount, text: copiedText };
    if (req.action === 'count') return { count: clipCount };
    return { restored: true };
  };

  const nativeCompose = async (req: unknown) => {
    nativeComposeCalls.push(req);
    return { ok: false, code: 'unsupported_build', quoteApplied: false, mentionsApplied: 0 };
  };

  const cua = new SwiftCua(
    '/test/cua',
    runner,
    async () => {},
    pasteboard,
    nativeCompose as any,
    nativeUi,
  );

  const job: CuaJob = {
    event: { kind: 'text', session: 'wxid_yd9fuau9q9bm21', local_type: 1, text: '在吗' },
    rule: { sourceId: 'wxid_yd9fuau9q9bm21', title: 'viki', search: 'viki', wechatId: 'viki' },
    decision: { action: 'reply', text: '在的，收到！' },
  };

  return {
    cua,
    job,
    cuaCalls,
    nativeUiCalls,
    nativeComposeCalls,
    signal: new AbortController().signal,
    getSendClickCount: () => sendClickCount,
    getDraftText: () => draftText,
    setDraftText: (next: string) => {
      draftText = next;
    },
    setActiveSession: (next: string) => {
      activeSession = next;
    },
  };
}

test('parseNativeUiOutput parses success, error fields, stderr classification, and invalid rects', () => {
  assert.equal(DEFAULT_NATIVE_UI_TIMEOUT_MS, 5000);
  assert.equal(NATIVE_UI_OUTER_GRACE_MS, 10000);
  assert.equal((Config({}) as { nativeUiEnabled?: boolean }).nativeUiEnabled, true);
  assert.equal(existsSync(defaultNativeUiHelperPath()), true);

  const ok = parseNativeUiOutput(
    JSON.stringify({
      ok: true,
      code: 'ok',
      windowBounds: { x: 520, y: 28, width: 880, height: 1024 },
      sessionWxid: 'wxid_yd9fuau9q9bm21',
      chatTitle: 'viki',
      chatCount: '',
      inputVisible: true,
      inputFocused: true,
      draftText: 'hello',
      hasRefer: false,
      inputRect: { x: 840, y: 754, width: 540, height: 238 },
      sendButtonRect: { x: 1320, y: 999, width: 56, height: 34 },
      sendButtonEnabled: true,
    }),
    '',
    0,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.sessionWxid, 'wxid_yd9fuau9q9bm21');
  assert.deepEqual(ok.sendButtonRect, { x: 1320, y: 999, width: 56, height: 34 });
  assert.equal(ok.sendButtonEnabled, true);

  const err = parseNativeUiOutput(
    JSON.stringify({
      ok: false,
      code: 'unsent_draft',
      error: '微信中已有未发送草稿或引用，暂停自动操作',
      inputRect: { x: 0, y: 0, width: 0, height: 10 },
    }),
    '',
    1,
  );
  assert.equal(err.ok, false);
  assert.equal(err.code, 'unsent_draft');
  assert.equal(err.detail, '微信中已有未发送草稿或引用，暂停自动操作');
  assert.equal(err.inputRect, null);

  assert.equal(
    parseNativeUiOutput('', 'sudo: a password is required', 1).code,
    'frida_unavailable',
  );
  assert.equal(
    parseNativeUiOutput('', 'No module named frida', 1).code,
    'frida_unavailable',
  );
  assert.equal(
    parseNativeUiOutput('', 'python: can not open file: No such file or directory', 2).code,
    'not_configured',
  );
  assert.equal(parseNativeUiOutput('not json', 'boom', 1).code, 'helper_error');
});

test('createNativeUiRunner honors WXARC_NATIVE_UI=0, validates inputs, and spawns helper JSON round-trip', async () => {
  const prevEnv = process.env.WXARC_NATIVE_UI;
  process.env.WXARC_NATIVE_UI = '0';
  try {
    const disabled = await createNativeUiRunner({
      pythonPath: process.execPath,
      helperPath: defaultNativeUiHelperPath(),
      useSudo: false,
    })({ action: 'inspect' });
    assert.equal(disabled.code, 'not_configured');
  } finally {
    if (prevEnv === undefined) delete process.env.WXARC_NATIVE_UI;
    else process.env.WXARC_NATIVE_UI = prevEnv;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'wxarc-native-ui-'));
  try {
    const fakeHelper = join(tmp, 'mock-helper.js');
    writeFileSync(
      fakeHelper,
      [
        'let data = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { data += c; });',
        'process.stdin.on("end", () => {',
        '  const req = JSON.parse(data || "{}");',
        '  if (req.action === "open_chat") {',
        '    process.stdout.write(JSON.stringify({ ok: true, code: "ok", sessionWxid: req.session, chatTitle: "viki", inputVisible: true, inputFocused: Boolean(req.focus), draftText: "", hasRefer: false, inputRect: { x: 10, y: 20, width: 300, height: 100 }, sendButtonRect: { x: 320, y: 120, width: 50, height: 30 }, sendButtonEnabled: false }) + "\\n");',
        '    return;',
        '  }',
        '  process.stdout.write(JSON.stringify({ ok: false, code: "session_mismatch", error: "mismatch" }) + "\\n");',
        '  process.exit(1);',
        '});',
      ].join('\n'),
    );
    const runner = createNativeUiRunner({
      enabled: true,
      pythonPath: process.execPath,
      helperPath: fakeHelper,
      useSudo: false,
      timeoutMs: 2000,
    });

    const invalid = await runner({ action: 'open_chat', session: 'bad session!' });
    assert.equal(invalid.code, 'invalid_input');

    const ok = await runner({ action: 'open_chat', session: 'filehelper', focus: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.sessionWxid, 'filehelper');
    assert.equal(ok.inputFocused, true);

    const err = await runner({ action: 'read_input', expectedSession: 'wxid_other' });
    assert.equal(err.ok, false);
    assert.equal(err.code, 'session_mismatch');
    assert.equal(err.detail, 'mismatch');

    const aborted = new AbortController();
    aborted.abort();
    const abortedRes = await runner({ action: 'inspect' }, aborted.signal);
    assert.equal(abortedRes.code, 'timeout');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('chrome-only AX (elements=4 and elements=0) executes full nativeUi prepare -> send flow and honors beforeClickSend', async () => {
  for (const elements of [4, 0] as const) {
    const h = createChromeOnlyHarness({ elements });
    const hookCalls: Array<{ nativeUi: boolean; buttonTitle?: string }> = [];
    const commit = await h.cua.prepare(h.job, h.signal, {
      beforeClickSend: async (ctx) => {
        hookCalls.push({ nativeUi: ctx.nativeUi, buttonTitle: ctx.button.title });
        return { allow: true };
      },
    });
    assert.equal(h.getSendClickCount(), 0);
    assert.equal(h.nativeUiCalls[0]?.action, 'open_chat');
    assert.equal(h.nativeUiCalls[0]?.session, 'wxid_yd9fuau9q9bm21');
    assert.equal(h.nativeUiCalls[0]?.checkCurrentDraft, true);
    assert.ok(h.nativeUiCalls.some((c) => c.action === 'focus_input'));
    assert.ok(h.nativeUiCalls.some((c) => c.action === 'read_input'));
    assert.ok(
      h.cuaCalls.some(
        (c) =>
          c.method === 'typeText' &&
          c.activate === true &&
          c.params.text === '在的，收到！',
      ),
    );

    const receipt = await commit(h.signal);
    assert.deepEqual(receipt, { confirmed: true });
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0].nativeUi, true);
    assert.equal(hookCalls[0].buttonTitle, '发送');
    assert.equal(h.getSendClickCount(), 1);
    const sendClick = h.cuaCalls.find(
      (c) =>
        c.method === 'click' &&
        c.params.x === 1348 &&
        c.params.y === 1016 &&
        c.params.coordinateSpace === 'global' &&
        c.params.strategy === 'coordinate' &&
        c.activate === true,
    );
    assert.ok(sendClick);
  }

  const blocked = createChromeOnlyHarness({ elements: 4 });
  const commitBlocked = await blocked.cua.prepare(blocked.job, blocked.signal, {
    beforeClickSend: () => ({ allow: false, reason: '人工取消发送' }),
  });
  await assert.rejects(commitBlocked(blocked.signal), /人工取消发送/);
  assert.equal(blocked.getSendClickCount(), 0);
});

test('nativeUi fallback recovers from non-main WeChat window and handles inline emoji verification', async () => {
  const h = createChromeOnlyHarness({
    elements: 4,
    nonMainFirst: true,
    initialFrontmost: 'com.google.Chrome',
    inlineEmoji: true,
  });
  h.job.decision.text = '收到啦[旺柴]';
  const commit = await h.cua.prepare(h.job, h.signal);
  const receipt = await commit(h.signal);
  assert.equal(receipt.confirmed, true);
  assert.equal(h.getSendClickCount(), 1);
});

test('draft safety: unsent_draft before switch and after switch abort with zero typing or clicking', async () => {
  const beforeSwitch = createChromeOnlyHarness({
    elements: 4,
    initialDraft: '用户正在写的草稿',
  });
  await assert.rejects(
    beforeSwitch.cua.prepare(beforeSwitch.job, beforeSwitch.signal),
    /微信中已有未发送草稿或引用，暂停自动操作/,
  );
  assert.ok(!beforeSwitch.cuaCalls.some((c) => c.method === 'typeText' || c.method === 'click'));

  const beforeRefer = createChromeOnlyHarness({
    elements: 4,
    initialRefer: true,
  });
  await assert.rejects(
    beforeRefer.cua.prepare(beforeRefer.job, beforeRefer.signal),
    /微信中已有未发送草稿或引用，暂停自动操作/,
  );
  assert.ok(!beforeRefer.cuaCalls.some((c) => c.method === 'typeText' || c.method === 'click'));

  const afterSwitch = createChromeOnlyHarness({
    elements: 4,
    targetDraftAfterSwitch: '目标会话已有未发草稿',
  });
  await assert.rejects(
    afterSwitch.cua.prepare(afterSwitch.job, afterSwitch.signal),
    /微信中已有未发送草稿或引用，暂停自动操作/,
  );
  assert.ok(!afterSwitch.cuaCalls.some((c) => c.method === 'typeText' || c.method === 'click'));

  const afterSwitchRefer = createChromeOnlyHarness({
    elements: 4,
    targetReferAfterSwitch: true,
  });
  await assert.rejects(
    afterSwitchRefer.cua.prepare(afterSwitchRefer.job, afterSwitchRefer.signal),
    /微信中已有未发送草稿或引用，暂停自动操作/,
  );
  assert.ok(!afterSwitchRefer.cuaCalls.some((c) => c.method === 'typeText' || c.method === 'click'));
});

test('unsupported_build, session_mismatch, and sendButtonEnabled=false fail closed before clicking', async () => {
  const unsupported = createChromeOnlyHarness({ unsupportedBuild: true });
  await assert.rejects(
    unsupported.cua.prepare(unsupported.job, unsupported.signal),
    /unsupported_build/,
  );
  assert.equal(unsupported.getSendClickCount(), 0);
  assert.ok(!unsupported.cuaCalls.some((c) => c.method === 'typeText'));

  const mismatchOpen = createChromeOnlyHarness({ sessionMismatchOn: 'open_chat' });
  await assert.rejects(
    mismatchOpen.cua.prepare(mismatchOpen.job, mismatchOpen.signal),
    /当前微信会话与收件人不一致/,
  );
  assert.equal(mismatchOpen.getSendClickCount(), 0);

  const mismatchRead = createChromeOnlyHarness({ sessionMismatchOn: 'read_input' });
  await assert.rejects(
    mismatchRead.cua.prepare(mismatchRead.job, mismatchRead.signal),
    /当前微信会话与收件人不一致/,
  );
  assert.equal(mismatchRead.getSendClickCount(), 0);

  const disabledPrepare = createChromeOnlyHarness({ sendButtonAlwaysDisabled: true });
  await assert.rejects(
    disabledPrepare.cua.prepare(disabledPrepare.job, disabledPrepare.signal),
    /找不到唯一可用的发送按钮/,
  );
  assert.equal(disabledPrepare.getSendClickCount(), 0);
  assert.equal(disabledPrepare.getDraftText(), '');

  const disabledCommit = createChromeOnlyHarness({ disableSendBeforeCommit: true });
  const commit = await disabledCommit.cua.prepare(disabledCommit.job, disabledCommit.signal);
  await assert.rejects(commit(disabledCommit.signal), /找不到唯一可用的发送按钮/);
  assert.equal(disabledCommit.getSendClickCount(), 0);
});

test('mid-send or post-click failure never retries sending', async () => {
  const unconfirmed = createChromeOnlyHarness({ keepDraftAfterClick: true });
  const commit1 = await unconfirmed.cua.prepare(unconfirmed.job, unconfirmed.signal);
  const receipt = await commit1(unconfirmed.signal);
  assert.equal(receipt.confirmed, false);
  assert.equal(unconfirmed.getSendClickCount(), 1);
  await assert.rejects(commit1(unconfirmed.signal), /不自动重发/);
  assert.equal(unconfirmed.getSendClickCount(), 1);

  const threwMidClick = createChromeOnlyHarness({ throwOnSendClick: true });
  const commit2 = await threwMidClick.cua.prepare(threwMidClick.job, threwMidClick.signal);
  await assert.rejects(commit2(threwMidClick.signal), /SwiftCUA click 操作失败/);
  assert.equal(threwMidClick.getSendClickCount(), 1);
  await assert.rejects(commit2(threwMidClick.signal), /不自动重发/);
  assert.equal(threwMidClick.getSendClickCount(), 1);
});

test('cleanupOwnedDraft and commit.discard in native-UI mode clear owned text and never wipe user edits', async () => {
  const h = createChromeOnlyHarness();
  const commit = await h.cua.prepare(h.job, h.signal);
  assert.equal(h.getDraftText(), '在的，收到！');
  await commit.discard?.(h.signal);
  assert.equal(h.getDraftText(), '');
  assert.ok(h.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Backspace'));
  assert.equal(h.getSendClickCount(), 0);

  const edited = createChromeOnlyHarness();
  const oldCommit = await edited.cua.prepare(edited.job, edited.signal);
  edited.setDraftText('主人改写的内容');
  await assert.rejects(oldCommit.discard!(edited.signal), /输入内容/);
  assert.ok(!edited.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Backspace'));
  assert.equal(edited.getDraftText(), '主人改写的内容');

  const cleanupHarness = createChromeOnlyHarness();
  await cleanupHarness.cua.openChat(cleanupHarness.job.rule, cleanupHarness.signal);
  cleanupHarness.setDraftText('半成品草稿');
  const cleaned = await cleanupHarness.cua.cleanupOwnedDraft(cleanupHarness.job, {
    allowInput: (v) => v === '半成品草稿',
    nativeUiSession: 'wxid_yd9fuau9q9bm21',
  });
  assert.equal(cleaned, 'cleaned');
  assert.equal(cleanupHarness.getDraftText(), '');

  cleanupHarness.setDraftText('用户手打内容');
  await assert.rejects(
    cleanupHarness.cua.cleanupOwnedDraft(cleanupHarness.job, {
      allowInput: (v) => v === '半成品草稿',
      nativeUiSession: 'wxid_yd9fuau9q9bm21',
    }),
    /草稿已改变/,
  );
  assert.equal(cleanupHarness.getDraftText(), '用户手打内容');
});

test('replyTo and mentions degrade gracefully in native-UI mode without crashing or invoking nativeCompose', async () => {
  const h = createChromeOnlyHarness({ elements: 4 });
  h.job.event = {
    kind: 'text',
    session: 'room1@chatroom',
    local_type: 1,
    sender: 'Alice',
    senderId: 'wxid_alice',
    text: '晚上吃啥',
    serverId: '987654321012345',
  };
  h.job.rule = { sourceId: 'room1@chatroom', title: '测试群', search: '测试群', wechatId: '' };
  h.job.decision = { action: 'reply', text: '吃火锅吧', replyTo: 'current' };
  h.job.mentions = [
    { id: 'wxid_alice', name: 'Alice', groupNickname: 'Alice', nickname: 'Alice', uniqueUiName: true },
  ];
  const commit = await h.cua.prepare(h.job, h.signal);
  assert.equal(h.nativeComposeCalls.length, 0);
  assert.match(commit.deliveryDetail ?? '', /取消引用/);
  assert.match(commit.deliveryDetail ?? '', /跳过原生 @/);
  const receipt = await commit(h.signal);
  assert.equal(receipt.confirmed, true);
  assert.equal(h.getSendClickCount(), 1);
});

test('OutgoingImageSender and OutgoingStickerSender fail safe in native-UI mode without touching clipboard or keys', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wxarc-native-media-'));
  try {
    const gifPath = join(tmp, 'tiny.gif');
    const gifBytes = Buffer.from(
      '47494638396101000100800000ffffff0000002c00000000010001000002024401003b',
      'hex',
    );
    writeFileSync(gifPath, gifBytes);

    let clipboardTouched = false;
    const h = createChromeOnlyHarness({ elements: 4 });
    h.cua.pasteboard = async () => {
      clipboardTouched = true;
      return { count: 1, items: [] };
    };

    const stickerSender = new OutgoingStickerSender({
      cua: h.cua as any,
      staging: { containerTmpDir: tmp },
    });
    await assert.rejects(
      stickerSender.prepare(
        { rule: h.job.rule, gifPath, session: h.job.rule.sourceId, label: 'tiny' },
        h.signal,
      ),
      /无障碍降级模式/,
    );
    assert.equal(clipboardTouched, false);
    assert.ok(!h.cuaCalls.some((c) => c.method === 'pressKey' || c.method === 'click'));

    const fakePy = join(tmp, 'fake-python.sh');
    writeFileSync(fakePy, '#!/bin/sh\necho deadbeef\n');
    chmodSync(fakePy, 0o755);
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    await assert.rejects(
      prepareImage(
        {
          cua: h.cua as any,
          outgoingPython: fakePy,
          wxarcHome: tmp,
          tail: () => 0,
          settings: () => ({ policy: { ownId: 'wxid_bot' } }),
          listener: {},
          store: { db: { prepare: () => ({ all: () => [] }) } },
          resolveSource: () => ({}),
        },
        { rule: h.job.rule, event: { session: h.job.rule.sourceId }, decision: { image: 'a.png' } },
        { bytes: pngBytes, mime: 'image/png', hash: 'h' },
        h.signal,
      ),
      /无障碍降级模式/,
    );
    assert.equal(clipboardTouched, false);
    assert.ok(!h.cuaCalls.some((c) => c.method === 'pressKey' || c.method === 'click'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

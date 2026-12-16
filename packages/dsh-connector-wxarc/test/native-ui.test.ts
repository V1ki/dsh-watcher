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
  type NativeComposeFn,
  type NativeComposeRequest,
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
    referText: '',
    referCloseRect: null,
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
  initialReferText?: string;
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
  nativeCompose?: NativeComposeFn | null;
  nativeComposeReferText?: string;
  clearReferSlotFails?: boolean;
  blurOnRightKey?: boolean;
}

function createChromeOnlyHarness(opts: ChromeOnlyHarnessOptions = {}) {
  let activeSession = opts.initialSession ?? 'wxid_other';
  let draftText = opts.initialDraft ?? '';
  let hasRefer = opts.initialRefer ?? false;
  let referText = opts.initialReferText ?? '';
  let inputFocused = false;
  let frontmostApp = opts.initialFrontmost ?? 'com.tencent.xinWeChat';
  let activeWindowId = opts.nonMainFirst ? 958 : 1225;
  let sendClickCount = 0;
  let referCloseClickCount = 0;
  let readInputCount = 0;
  let clipCount = 1;
  let copiedText = '';
  let clipboardImageData = '';
  let pastedImageData = '';
  let clipboardFileUrl = '';
  const pasteboardActions: string[] = [];

  const cuaCalls: Array<{ method: string; params: Record<string, unknown>; activate: boolean }> = [];
  const nativeUiCalls: NativeUiRequest[] = [];
  const nativeComposeCalls: NativeComposeRequest[] = [];

  const mainBounds = { x: 520, y: 28, width: 880, height: 1024 };
  const miniBounds = { x: 100, y: 120, width: 414, height: 780 };
  const inputRect = { x: 840, y: 754, width: 540, height: 238 };
  const sendButtonRect = { x: 1320, y: 999, width: 56, height: 34 };
  const referCloseRect = { x: 1153, y: 955, width: 19, height: 19 };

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
        cx >= referCloseRect.x &&
        cx <= referCloseRect.x + referCloseRect.width &&
        cy >= referCloseRect.y &&
        cy <= referCloseRect.y + referCloseRect.height
      ) {
        referCloseClickCount += 1;
        hasRefer = false;
        referText = '';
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
          referText = '';
          copiedText = '';
          pastedImageData = '';
        }
      }
    }
    if (method === 'typeText') {
      if (opts.blurOnRightKey && !inputFocused) {
        throw new Error('[1012] Paste command was dispatched, but clipboard data was not read within 1000ms');
      }
      const raw = String(params.text ?? '');
      copiedText += raw;
      draftText += opts.inlineEmoji ? raw.replace(/\[旺柴\]/g, '\uFFFC') : raw;
    }
    if (method === 'pressKey' && params.key === 'Right' && opts.blurOnRightKey) {
      inputFocused = false;
    }
    if (method === 'pressKey' && params.key === 'Cmd+v') {
      if (clipboardImageData) {
        pastedImageData = clipboardImageData;
        draftText = '\uFFFC';
      } else if (clipboardFileUrl) {
        draftText = '\uFFFC';
      }
    }
    if (method === 'pressKey' && params.key === 'Cmd+c') {
      clipCount += 1;
      if (pastedImageData) {
        clipboardImageData = pastedImageData;
      }
    }
    if (method === 'pressKey' && params.key === 'Backspace') {
      draftText = '';
      copiedText = '';
      pastedImageData = '';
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
          referText: hasRefer ? referText : '',
          referCloseRect: hasRefer ? referCloseRect : null,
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
          referText: hasRefer ? referText : '',
          referCloseRect: hasRefer ? referCloseRect : null,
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
        referText: hasRefer ? referText : '',
        referCloseRect: hasRefer ? referCloseRect : null,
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
        referText: hasRefer ? referText : '',
        referCloseRect: hasRefer ? referCloseRect : null,
        inputRect,
        sendButtonRect,
        sendButtonEnabled: !opts.sendButtonAlwaysDisabled && draftText.length > 0,
      });
    }
    if (req.action === 'clear_refer') {
      if (req.expectedSession && req.expectedSession !== activeSession) {
        return baseNativeState({
          ok: false,
          code: 'session_mismatch',
          sessionWxid: activeSession,
        });
      }
      if (opts.clearReferSlotFails && hasRefer) {
        return baseNativeState({
          ok: false,
          code: 'helper_error',
          detail: 'ComposeReferView::OnDelete unavailable',
          sessionWxid: activeSession,
          inputFocused,
          draftText,
          hasRefer,
          referText,
          referCloseRect,
          inputRect,
          sendButtonRect,
          sendButtonEnabled: !opts.sendButtonAlwaysDisabled && draftText.length > 0,
        });
      }
      const had = hasRefer;
      hasRefer = false;
      referText = '';
      return baseNativeState({
        sessionWxid: activeSession,
        inputFocused,
        draftText,
        hasRefer: false,
        referText: '',
        referCloseRect: null,
        cleared: had,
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
        referText: hasRefer ? referText : '',
        referCloseRect: hasRefer ? referCloseRect : null,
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
      referText: hasRefer ? referText : '',
      referCloseRect: hasRefer ? referCloseRect : null,
      inputRect,
      sendButtonRect,
      sendButtonEnabled: !opts.sendButtonAlwaysDisabled && draftText.length > 0,
    });
  };

  const pasteboard: ClipboardFn = async (req) => {
    pasteboardActions.push(req.action);
    if (req.action === 'snapshot') return { count: clipCount, items: [{ plain: 'orig' }] };
    if (req.action === 'read') return { count: clipCount, text: copiedText };
    if (req.action === 'count') return { count: clipCount };
    if (req.action === 'setImage') {
      clipCount += 1;
      clipboardImageData = String(req.data ?? '');
      clipboardFileUrl = '';
      return { count: clipCount };
    }
    if (req.action === 'image') {
      return { count: clipCount, data: clipboardImageData };
    }
    if (req.action === 'setFileUrl') {
      clipCount += 1;
      clipboardFileUrl = String(req.path ?? '');
      clipboardImageData = '';
      return { count: clipCount };
    }
    if (req.action === 'restore') {
      clipboardImageData = '';
      clipboardFileUrl = '';
      return { restored: true };
    }
    return { restored: true };
  };

  const nativeCompose: NativeComposeFn | undefined =
    opts.nativeCompose === null
      ? undefined
      : async (req, sig) => {
          nativeComposeCalls.push(req);
          const handler =
            opts.nativeCompose ??
            (async () => ({
              ok: false,
              code: 'unsupported_build',
              quoteApplied: false,
              mentionsApplied: 0,
            }));
          const res = await handler(req, sig);
          if (res.ok) {
            if (res.quoteApplied) {
              hasRefer = true;
              referText = opts.nativeComposeReferText ?? 'Alice: 晚上吃啥';
            }
            if (res.mentionsApplied > 0 && req.mentions?.length) {
              draftText = '\uFFFC'.repeat(res.mentionsApplied);
              copiedText = req.mentions.map((m) => `\u2005@${m.name}\u2005`).join('');
            }
          }
          return res;
        };

  const cua = new SwiftCua(
    '/test/cua',
    runner,
    async () => {},
    pasteboard,
    nativeCompose,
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
    pasteboardActions,
    signal: new AbortController().signal,
    getSendClickCount: () => sendClickCount,
    getReferCloseClickCount: () => referCloseClickCount,
    getDraftText: () => draftText,
    getHasRefer: () => hasRefer,
    getClipboardFileUrl: () => clipboardFileUrl,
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
      hasRefer: true,
      referText: 'knight: [github] ...',
      referCloseRect: { x: 1153, y: 955, width: 19, height: 19 },
      cleared: false,
      inputRect: { x: 840, y: 754, width: 540, height: 238 },
      sendButtonRect: { x: 1320, y: 999, width: 56, height: 34 },
      sendButtonEnabled: true,
    }),
    '',
    0,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.sessionWxid, 'wxid_yd9fuau9q9bm21');
  assert.equal(ok.hasRefer, true);
  assert.equal(ok.referText, 'knight: [github] ...');
  assert.deepEqual(ok.referCloseRect, { x: 1153, y: 955, width: 19, height: 19 });
  assert.equal(ok.cleared, false);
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
        '    process.stdout.write(JSON.stringify({ ok: true, code: "ok", sessionWxid: req.session, chatTitle: "viki", inputVisible: true, inputFocused: Boolean(req.focus), draftText: "", hasRefer: false, referText: "", referCloseRect: null, inputRect: { x: 10, y: 20, width: 300, height: 100 }, sendButtonRect: { x: 320, y: 120, width: 50, height: 30 }, sendButtonEnabled: false }) + "\\n");',
        '    return;',
        '  }',
        '  if (req.action === "clear_refer") {',
        '    process.stdout.write(JSON.stringify({ ok: true, code: "ok", cleared: true, sessionWxid: req.expectedSession, chatTitle: "viki", inputVisible: true, inputFocused: true, draftText: "keep_me", hasRefer: false, referText: "", referCloseRect: null, inputRect: { x: 10, y: 20, width: 300, height: 100 }, sendButtonRect: { x: 320, y: 120, width: 50, height: 30 }, sendButtonEnabled: true }) + "\\n");',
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

    const invalidClear = await runner({ action: 'clear_refer' });
    assert.equal(invalidClear.code, 'invalid_input');

    const ok = await runner({ action: 'open_chat', session: 'filehelper', focus: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.sessionWxid, 'filehelper');
    assert.equal(ok.inputFocused, true);

    const cleared = await runner({ action: 'clear_refer', expectedSession: 'filehelper' });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.hasRefer, false);
    assert.equal(cleared.draftText, 'keep_me');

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

test('inline emoji commit.discard in nativeUi mode uses bounded single-pass read_input calls and protects user edits', async () => {
  const h = createChromeOnlyHarness({ elements: 4, inlineEmoji: true });
  h.job.decision.text = '收到啦[旺柴]';
  const commit = await h.cua.prepare(h.job, h.signal);
  const callsBeforeDiscard = h.nativeUiCalls.length;
  await commit.discard?.(h.signal);
  const discardCalls = h.nativeUiCalls.slice(callsBeforeDiscard);
  assert.equal(h.getDraftText(), '');
  assert.ok(discardCalls.length <= 4, `expected <= 4 nativeUi calls in discard, got ${discardCalls.length}`);
  assert.equal(discardCalls.filter((c) => c.action === 'focus_input').length, 0);
});

test('native quote and @mention work end-to-end in nativeUi mode, verify referText & public names, and clean up via clear_refer / referCloseRect', async () => {
  const h = createChromeOnlyHarness({
    elements: 4,
    nativeComposeReferText: 'Alice: 晚上吃啥',
    nativeCompose: async (req) => ({
      ok: true,
      code: 'ok',
      quoteApplied: Boolean(req.quoteServerId),
      mentionsApplied: req.mentions?.length ?? 0,
    }),
  });
  h.job.event = {
    kind: 'text',
    session: 'room1@chatroom',
    local_type: 1,
    sender: 'Alice',
    senderId: 'wxid_alice',
    text: '晚上吃啥',
    serverId: '987654321012345',
    senderIdentity: {
      id: 'wxid_alice',
      uiName: '绝密备注Alice',
      groupNickname: 'Alice',
      nickname: 'AliceNick',
      uniqueUiName: false,
    },
  };
  h.job.rule = { sourceId: 'room1@chatroom', title: '测试群', search: '测试群', wechatId: '' };
  h.job.decision = { action: 'reply', text: '吃火锅吧', replyTo: 'current' };
  h.job.mentions = [
    { id: 'wxid_alice', name: '绝密备注Alice', groupNickname: 'Alice', nickname: 'AliceNick', uniqueUiName: false },
    { id: 'wxid_remark_only', name: '秘密备注', groupNickname: '', nickname: '', uniqueUiName: true },
  ];

  const commit = await h.cua.prepare(h.job, h.signal);
  assert.equal(h.nativeComposeCalls.length, 1);
  assert.equal(h.nativeComposeCalls[0].quoteServerId, '987654321012345');
  assert.deepEqual(h.nativeComposeCalls[0].mentions, [{ wxid: 'wxid_alice', name: 'Alice' }]);
  assert.equal(JSON.stringify(h.nativeComposeCalls[0]).includes('绝密备注'), false);
  assert.equal(JSON.stringify(h.nativeComposeCalls[0]).includes('秘密备注'), false);
  assert.equal(h.getHasRefer(), true);
  assert.equal(h.getDraftText(), '\uFFFC吃火锅吧');
  assert.ok(!h.cuaCalls.some((c) => c.method === 'axSet'));
  assert.ok(h.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Right'));

  const receipt = await commit(h.signal);
  assert.equal(receipt.confirmed, true);
  assert.equal(h.getSendClickCount(), 1);
  assert.equal(h.getHasRefer(), false);
  assert.equal(h.getDraftText(), '');

  const blurHarness = createChromeOnlyHarness({
    elements: 4,
    blurOnRightKey: true,
    nativeComposeReferText: 'Alice: 晚上吃啥',
    nativeCompose: async (req) => ({
      ok: true,
      code: 'ok',
      quoteApplied: Boolean(req.quoteServerId),
      mentionsApplied: req.mentions?.length ?? 0,
    }),
  });
  blurHarness.job.event = { ...h.job.event };
  blurHarness.job.rule = { ...h.job.rule };
  blurHarness.job.decision = { action: 'reply', text: '吃火锅吧', replyTo: 'current' };
  blurHarness.job.mentions = [
    { id: 'wxid_alice', name: '绝密备注Alice', groupNickname: 'Alice', nickname: 'AliceNick', uniqueUiName: false },
  ];
  const blurCommit = await blurHarness.cua.prepare(blurHarness.job, blurHarness.signal);
  assert.equal(blurHarness.getDraftText(), '\uFFFC吃火锅吧');
  assert.equal(
    blurHarness.nativeUiCalls.filter((c) => c.action === 'focus_input').length >= 1,
    true,
  );
  const rightIdx = blurHarness.cuaCalls.findIndex(
    (c) => c.method === 'pressKey' && c.params.key === 'Right',
  );
  const typeIdx = blurHarness.cuaCalls.findIndex((c) => c.method === 'typeText');
  const refocusClickIdx = blurHarness.cuaCalls.findIndex(
    (c, idx) => idx > rightIdx && c.method === 'click',
  );
  assert.ok(rightIdx >= 0 && refocusClickIdx > rightIdx && typeIdx > refocusClickIdx);
  const blurReceipt = await blurCommit(blurHarness.signal);
  assert.equal(blurReceipt.confirmed, true);
  assert.equal(blurHarness.getSendClickCount(), 1);
  assert.equal(blurHarness.getDraftText(), '');

  const discardHarness = createChromeOnlyHarness({
    elements: 4,
    nativeComposeReferText: 'Alice: 晚上吃啥',
    nativeCompose: async (req) => ({
      ok: true,
      code: 'ok',
      quoteApplied: Boolean(req.quoteServerId),
      mentionsApplied: req.mentions?.length ?? 0,
    }),
  });
  discardHarness.job.event = { ...h.job.event };
  discardHarness.job.rule = { ...h.job.rule };
  discardHarness.job.decision = { action: 'reply', text: '先不发了', replyTo: 'current' };
  discardHarness.job.mentions = [{ id: 'wxid_alice', name: 'Alice', groupNickname: 'Alice', uniqueUiName: true }];
  const blockedCommit = await discardHarness.cua.prepare(discardHarness.job, discardHarness.signal, {
    beforeClickSend: () => ({ allow: false, reason: '拦截测试' }),
  });
  await assert.rejects(blockedCommit(discardHarness.signal), /拦截测试/);
  assert.equal(discardHarness.getSendClickCount(), 0);
  await blockedCommit.discard?.(discardHarness.signal);
  assert.equal(discardHarness.getDraftText(), '');
  assert.equal(discardHarness.getHasRefer(), false);
  assert.ok(discardHarness.nativeUiCalls.some((c) => c.action === 'clear_refer'));

  const fallbackClose = createChromeOnlyHarness({
    elements: 4,
    clearReferSlotFails: true,
    nativeComposeReferText: 'Alice: 晚上吃啥',
    nativeCompose: async (req) => ({
      ok: true,
      code: 'ok',
      quoteApplied: Boolean(req.quoteServerId),
      mentionsApplied: 0,
    }),
  });
  fallbackClose.job.event = { ...h.job.event };
  fallbackClose.job.rule = { ...h.job.rule };
  fallbackClose.job.decision = { action: 'reply', text: '回退点击关闭引用', replyTo: 'current' };
  const fallbackCommit = await fallbackClose.cua.prepare(fallbackClose.job, fallbackClose.signal);
  await fallbackCommit.discard?.(fallbackClose.signal);
  assert.equal(fallbackClose.getDraftText(), '');
  assert.equal(fallbackClose.getHasRefer(), false);
  assert.equal(fallbackClose.getReferCloseClickCount(), 1);

  const wrongRefer = createChromeOnlyHarness({
    elements: 4,
    nativeComposeReferText: '陌生人: 完全不相关的消息',
    nativeCompose: async (req) => ({
      ok: true,
      code: 'ok',
      quoteApplied: Boolean(req.quoteServerId),
      mentionsApplied: 0,
    }),
  });
  wrongRefer.job.event = { ...h.job.event };
  wrongRefer.job.rule = { ...h.job.rule };
  wrongRefer.job.decision = { action: 'reply', text: '测试错引用', replyTo: 'current' };
  await assert.rejects(wrongRefer.cua.prepare(wrongRefer.job, wrongRefer.signal), /发言人或原文不一致/);
  assert.equal(wrongRefer.getHasRefer(), false);
  assert.equal(wrongRefer.getDraftText(), '');
  assert.equal(wrongRefer.getSendClickCount(), 0);
});

test('replyTo and mentions degrade gracefully in nativeUi mode on unsupported_build, quote_not_found, or missing nativeCompose', async () => {
  const unsupported = createChromeOnlyHarness({ elements: 4 });
  unsupported.job.event = {
    kind: 'text',
    session: 'room1@chatroom',
    local_type: 1,
    sender: 'Alice',
    senderId: 'wxid_alice',
    text: '晚上吃啥',
    serverId: '987654321012345',
  };
  unsupported.job.rule = { sourceId: 'room1@chatroom', title: '测试群', search: '测试群', wechatId: '' };
  unsupported.job.decision = { action: 'reply', text: '吃火锅吧', replyTo: 'current' };
  unsupported.job.mentions = [
    { id: 'wxid_alice', name: 'Alice', groupNickname: 'Alice', nickname: 'Alice', uniqueUiName: true },
  ];
  const commit = await unsupported.cua.prepare(unsupported.job, unsupported.signal);
  assert.equal(unsupported.nativeComposeCalls.length, 1);
  assert.match(commit.deliveryDetail ?? '', /取消引用/);
  assert.match(commit.deliveryDetail ?? '', /跳过原生 @/);
  assert.equal((await commit(unsupported.signal)).confirmed, true);
  assert.equal(unsupported.getSendClickCount(), 1);

  const noCompose = createChromeOnlyHarness({ elements: 4, nativeCompose: null });
  noCompose.job.event = { ...unsupported.job.event };
  noCompose.job.rule = { ...unsupported.job.rule };
  noCompose.job.decision = { ...unsupported.job.decision };
  noCompose.job.mentions = [...unsupported.job.mentions];
  const commitNoCompose = await noCompose.cua.prepare(noCompose.job, noCompose.signal);
  assert.equal(noCompose.nativeComposeCalls.length, 0);
  assert.match(commitNoCompose.deliveryDetail ?? '', /取消引用/);
  assert.match(commitNoCompose.deliveryDetail ?? '', /跳过原生 @/);
  assert.equal((await commitNoCompose(noCompose.signal)).confirmed, true);

  const quoteMissing = createChromeOnlyHarness({
    elements: 4,
    nativeCompose: async (req) =>
      req.quoteServerId
        ? { ok: false, code: 'quote_not_found', quoteApplied: false, mentionsApplied: 0 }
        : { ok: true, code: 'ok', quoteApplied: false, mentionsApplied: req.mentions?.length ?? 0 },
  });
  quoteMissing.job.event = { ...unsupported.job.event };
  quoteMissing.job.rule = { ...unsupported.job.rule };
  quoteMissing.job.decision = { ...unsupported.job.decision };
  quoteMissing.job.mentions = [...unsupported.job.mentions];
  const commitFallbackMentions = await quoteMissing.cua.prepare(quoteMissing.job, quoteMissing.signal);
  assert.equal(quoteMissing.nativeComposeCalls.length, 2);
  assert.match(commitFallbackMentions.deliveryDetail ?? '', /取消引用/);
  assert.equal(quoteMissing.getHasRefer(), false);
  assert.equal(quoteMissing.getDraftText(), '\uFFFC吃火锅吧');
  assert.equal((await commitFallbackMentions(quoteMissing.signal)).confirmed, true);
});

test('OutgoingImageSender works end-to-end in nativeUi mode without clipboard pixel-hash verify, with deterministic pre-click cleanup, beforeClickSend, discard, and safety guards', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wxarc-native-image-'));
  try {
    const fakePy = join(tmp, 'fake-python.sh');
    writeFileSync(fakePy, '#!/bin/sh\necho deadbeef\n');
    chmodSync(fakePy, 0o755);
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    const imgData = { bytes: pngBytes, mime: 'image/png' as const, hash: 'h' };

    const makeAuto = (h: ReturnType<typeof createChromeOnlyHarness>, confirmedInDb = true) => ({
      cua: h.cua as any,
      outgoingPython: fakePy,
      wxarcHome: tmp,
      tail: () => 10,
      settings: () => ({ policy: { ownId: 'wxid_bot' } }),
      listener: { wechatRoot: join(tmp, 'wxid_bot_acc') },
      store: {
        db: {
          prepare: () => ({
            all: () =>
              confirmedInDb
                ? [{ payload: JSON.stringify({ session: h.job.rule.sourceId, senderId: 'wxid_bot', local_type: 3 }) }]
                : [],
          }),
        },
      },
      resolveSource: (_home: string, ev: Record<string, unknown>) =>
        ev as { session?: string; senderId?: string; local_type?: number; account?: string },
    });

    const happy = createChromeOnlyHarness({ elements: 4 });
    const hookEvents: Array<{ nativeUi: boolean; title?: string }> = [];
    const order: string[] = [];
    const commit = await prepareImage(
      makeAuto(happy, true),
      { rule: happy.job.rule, event: { session: happy.job.rule.sourceId }, decision: { image: 'chart.png' } },
      imgData,
      happy.signal,
      {
        beforeClickSend: (ctx) => {
          order.push('beforeClickSend');
          hookEvents.push({ nativeUi: ctx.nativeUi, title: ctx.button.title });
          return { allow: true };
        },
      },
    );
    assert.equal(happy.getDraftText(), '\uFFFC');
    assert.equal(happy.getSendClickCount(), 0);
    assert.equal(commit.supportsBeforeClickCallback, true);
    assert.ok(happy.pasteboardActions.includes('setImage'));
    assert.ok(happy.pasteboardActions.includes('restore'));
    assert.equal(happy.pasteboardActions.includes('image'), false);
    const res = await commit(happy.signal, {
      onBeforeClick: () => {
        order.push('onBeforeClick');
        assert.equal(happy.getSendClickCount(), 0);
      },
    });
    assert.equal(res.confirmed, true);
    assert.deepEqual(order, ['beforeClickSend', 'onBeforeClick']);
    assert.equal(hookEvents.length, 1);
    assert.equal(hookEvents[0].nativeUi, true);
    assert.equal(hookEvents[0].title, '发送');
    assert.equal(happy.getSendClickCount(), 1);
    assert.equal(happy.getDraftText(), '');
    assert.equal(happy.pasteboardActions.includes('image'), false);
    assert.equal(
      happy.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Cmd+c'),
      false,
    );
    await assert.rejects(commit(happy.signal), /已尝试发送/);
    assert.equal(happy.getSendClickCount(), 1);

    const blocked = createChromeOnlyHarness({ elements: 4 });
    let blockedOnBeforeClickCalled = false;
    const blockedCommit = await prepareImage(
      makeAuto(blocked, true),
      { rule: blocked.job.rule, event: { session: blocked.job.rule.sourceId }, decision: { image: 'chart.png' } },
      imgData,
      blocked.signal,
      { beforeClickSend: () => ({ allow: false, reason: '图片发送拦截' }) },
    );
    await assert.rejects(
      blockedCommit(blocked.signal, {
        onBeforeClick: () => {
          blockedOnBeforeClickCalled = true;
        },
      }),
      /图片发送拦截/,
    );
    assert.equal(blockedOnBeforeClickCalled, false);
    assert.equal(blocked.getSendClickCount(), 0);
    assert.equal(blocked.getDraftText(), '');
    assert.ok(blocked.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Cmd+a'));
    assert.ok(blocked.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Backspace'));
    assert.equal(blocked.pasteboardActions.includes('image'), false);
    await blockedCommit.discard?.(blocked.signal);
    assert.equal(blocked.getDraftText(), '');

    const discardedImg = createChromeOnlyHarness({ elements: 4 });
    const discardedCommit = await prepareImage(
      makeAuto(discardedImg, true),
      { rule: discardedImg.job.rule, event: { session: discardedImg.job.rule.sourceId }, decision: { image: 'chart.png' } },
      imgData,
      discardedImg.signal,
    );
    assert.equal(discardedImg.getDraftText(), '\uFFFC');
    await discardedCommit.discard!(discardedImg.signal);
    assert.equal(discardedImg.getDraftText(), '');
    assert.equal(discardedImg.pasteboardActions.includes('image'), false);
    assert.equal(
      discardedImg.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Cmd+c'),
      false,
    );
    assert.ok(discardedImg.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Cmd+a'));
    assert.ok(discardedImg.cuaCalls.some((c) => c.method === 'pressKey' && c.params.key === 'Backspace'));
    await assert.rejects(discardedCommit(discardedImg.signal), /已清理/);
    assert.equal(discardedImg.getSendClickCount(), 0);

    const editedImg = createChromeOnlyHarness({ elements: 4 });
    const editedImgCommit = await prepareImage(
      makeAuto(editedImg, true),
      { rule: editedImg.job.rule, event: { session: editedImg.job.rule.sourceId }, decision: { image: 'chart.png' } },
      imgData,
      editedImg.signal,
    );
    editedImg.setDraftText('主人改写的文字');
    await assert.rejects(editedImgCommit.discard!(editedImg.signal), /草稿已改变/);
    assert.equal(editedImg.getDraftText(), '主人改写的文字');

    const disabledBtn = createChromeOnlyHarness({ elements: 4, sendButtonAlwaysDisabled: true });
    await assert.rejects(
      prepareImage(
        makeAuto(disabledBtn, true),
        { rule: disabledBtn.job.rule, event: { session: disabledBtn.job.rule.sourceId }, decision: { image: 'chart.png' } },
        imgData,
        disabledBtn.signal,
      ),
      /图片发送按钮不可核实/,
    );
    assert.equal(disabledBtn.getDraftText(), '');
    assert.equal(disabledBtn.getSendClickCount(), 0);

    const unsent = createChromeOnlyHarness({ elements: 4, initialDraft: '用户正在打字' });
    await assert.rejects(
      prepareImage(
        makeAuto(unsent, true),
        { rule: unsent.job.rule, event: { session: unsent.job.rule.sourceId }, decision: { image: 'chart.png' } },
        imgData,
        unsent.signal,
      ),
      /未发送草稿/,
    );
    assert.equal(unsent.pasteboardActions.length, 0);
    assert.equal(unsent.getDraftText(), '用户正在打字');

    const unconfirmed = createChromeOnlyHarness({ elements: 4, keepDraftAfterClick: true });
    const unconfirmedCommit = await prepareImage(
      makeAuto(unconfirmed, false),
      { rule: unconfirmed.job.rule, event: { session: unconfirmed.job.rule.sourceId }, decision: { image: 'chart.png' } },
      imgData,
      unconfirmed.signal,
    );
    const unconfirmedRes = await unconfirmedCommit(unconfirmed.signal);
    assert.equal(unconfirmedRes.confirmed, false);
    assert.equal(unconfirmed.getSendClickCount(), 1);
    await assert.rejects(unconfirmedCommit(unconfirmed.signal), /已尝试发送/);
    assert.equal(unconfirmed.getSendClickCount(), 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OutgoingStickerSender works end-to-end in nativeUi mode with staged GIF, beforeClickSend, discard, and safety guards', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wxarc-native-sticker-'));
  try {
    const gifPath = join(tmp, 'tiny.gif');
    const gifBytes = Buffer.from(
      '47494638396101000100800000ffffff0000002c00000000010001000002024401003b',
      'hex',
    );
    writeFileSync(gifPath, gifBytes);

    const makeConfirm = (session: string, confirmedInDb = true) => ({
      wxarcHome: tmp,
      tail: () => 5,
      ownId: () => 'wxid_bot',
      wechatRoot: join(tmp, 'wxid_bot_acc'),
      store: {
        db: {
          prepare: () => ({
            all: () =>
              confirmedInDb
                ? [{ payload: JSON.stringify({ session, senderId: 'wxid_bot', local_type: 47 }) }]
                : [],
          }),
        },
      },
      resolveSource: (_home: string, ev: Record<string, unknown>) =>
        ev as { session?: string; senderId?: string; local_type?: number; account?: string },
    });

    const happy = createChromeOnlyHarness({ elements: 4 });
    let stagedSeen = '';
    const origPb = happy.cua.pasteboard;
    happy.cua.pasteboard = async (req, sig) => {
      if (req.action === 'setFileUrl') {
        stagedSeen = req.path;
        assert.equal(existsSync(req.path), true);
      }
      return origPb(req, sig);
    };
    const hookEvents: Array<{ nativeUi: boolean; title?: string }> = [];
    const sender = new OutgoingStickerSender({
      cua: happy.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
      confirmAttempts: 2,
      confirmIntervalMs: 0,
      confirm: makeConfirm(happy.job.rule.sourceId!, true),
    });
    const commit = await sender.prepare(
      {
        rule: happy.job.rule,
        gifPath,
        session: happy.job.rule.sourceId,
        label: 'tiny',
        beforeClickSend: (ctx) => {
          hookEvents.push({ nativeUi: ctx.nativeUi, title: ctx.button.title });
          return { allow: true };
        },
      },
      happy.signal,
    );
    assert.equal(happy.getDraftText(), '\uFFFC');
    assert.equal(happy.getSendClickCount(), 0);
    assert.ok(happy.pasteboardActions.includes('setFileUrl'));
    assert.ok(happy.pasteboardActions.includes('restore'));
    const receipt = await commit(happy.signal);
    assert.equal(receipt.confirmed, true);
    assert.equal(hookEvents.length, 1);
    assert.equal(hookEvents[0].nativeUi, true);
    assert.equal(hookEvents[0].title, '发送');
    assert.equal(happy.getSendClickCount(), 1);
    assert.equal(happy.getDraftText(), '');
    assert.equal(existsSync(stagedSeen), false);
    await assert.rejects(commit(happy.signal), /已尝试发送/);
    assert.equal(happy.getSendClickCount(), 1);

    const blocked = createChromeOnlyHarness({ elements: 4 });
    let blockedStaged = '';
    const origBlockedPb = blocked.cua.pasteboard;
    blocked.cua.pasteboard = async (req, sig) => {
      if (req.action === 'setFileUrl') blockedStaged = req.path;
      return origBlockedPb(req, sig);
    };
    const blockedSender = new OutgoingStickerSender({
      cua: blocked.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
    });
    const blockedCommit = await blockedSender.prepare(
      {
        rule: blocked.job.rule,
        gifPath,
        session: blocked.job.rule.sourceId,
        label: 'tiny',
        beforeClickSend: () => ({ allow: false, reason: '表情发送拦截' }),
      },
      blocked.signal,
    );
    await assert.rejects(blockedCommit(blocked.signal), /表情发送拦截/);
    assert.equal(blocked.getSendClickCount(), 0);
    await blockedCommit.discard?.(blocked.signal);
    assert.equal(blocked.getDraftText(), '');
    assert.equal(existsSync(blockedStaged), false);

    const editedSticker = createChromeOnlyHarness({ elements: 4 });
    let editedStaged = '';
    const origEditedPb = editedSticker.cua.pasteboard;
    editedSticker.cua.pasteboard = async (req, sig) => {
      if (req.action === 'setFileUrl') editedStaged = req.path;
      return origEditedPb(req, sig);
    };
    const editedStickerSender = new OutgoingStickerSender({
      cua: editedSticker.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
    });
    const editedStickerCommit = await editedStickerSender.prepare(
      { rule: editedSticker.job.rule, gifPath, session: editedSticker.job.rule.sourceId, label: 'tiny' },
      editedSticker.signal,
    );
    editedSticker.setDraftText('主人改写的草稿');
    await assert.rejects(editedStickerCommit.discard!(editedSticker.signal), /草稿已改变/);
    assert.equal(editedSticker.getDraftText(), '主人改写的草稿');
    assert.equal(existsSync(editedStaged), false);

    const disabledBtn = createChromeOnlyHarness({ elements: 4, sendButtonAlwaysDisabled: true });
    let disabledStaged = '';
    const origDisabledPb = disabledBtn.cua.pasteboard;
    disabledBtn.cua.pasteboard = async (req, sig) => {
      if (req.action === 'setFileUrl') disabledStaged = req.path;
      return origDisabledPb(req, sig);
    };
    const disabledSender = new OutgoingStickerSender({
      cua: disabledBtn.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
    });
    await assert.rejects(
      disabledSender.prepare(
        { rule: disabledBtn.job.rule, gifPath, session: disabledBtn.job.rule.sourceId, label: 'tiny' },
        disabledBtn.signal,
      ),
      /表情发送按钮不可核实/,
    );
    assert.equal(disabledBtn.getDraftText(), '');
    assert.equal(disabledBtn.getSendClickCount(), 0);
    assert.equal(existsSync(disabledStaged), false);

    const unsent = createChromeOnlyHarness({ elements: 4, initialDraft: '手打草稿' });
    const unsentSender = new OutgoingStickerSender({
      cua: unsent.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
    });
    await assert.rejects(
      unsentSender.prepare(
        { rule: unsent.job.rule, gifPath, session: unsent.job.rule.sourceId, label: 'tiny' },
        unsent.signal,
      ),
      /未发送草稿/,
    );
    assert.equal(unsent.pasteboardActions.length, 0);
    assert.equal(unsent.getDraftText(), '手打草稿');

    const unconfirmed = createChromeOnlyHarness({ elements: 4, keepDraftAfterClick: true });
    const unconfirmedSender = new OutgoingStickerSender({
      cua: unconfirmed.cua as any,
      staging: { containerTmpDir: tmp },
      pastePauseMs: 0,
      confirmAttempts: 1,
      confirmIntervalMs: 0,
    });
    const unconfirmedCommit = await unconfirmedSender.prepare(
      { rule: unconfirmed.job.rule, gifPath, session: unconfirmed.job.rule.sourceId, label: 'tiny' },
      unconfirmed.signal,
    );
    const unconfirmedRes = await unconfirmedCommit(unconfirmed.signal);
    assert.equal(unconfirmedRes.confirmed, false);
    assert.equal(unconfirmed.getSendClickCount(), 1);
    await assert.rejects(unconfirmedCommit(unconfirmed.signal), /已尝试发送/);
    assert.equal(unconfirmed.getSendClickCount(), 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

import { fileURLToPath } from 'node:url';
import type {
  CuaNativeUiContext,
  CuaNode,
  CuaPause,
  CuaRunner,
} from './cua.js';
import type { NativeUiFn, NativeUiResult } from './native-ui.js';
import type { DesktopLayout } from './session-position.js';

export function buildNativeUiChatNodes(res: NativeUiResult, title: string): CuaNode[] {
  return [
    { identifier: 'current_chat_name_label', value: title },
    {
      identifier: 'chat_input_field',
      role: 'AXTextArea',
      value: res.draftText,
      ...(res.inputRect ? { frame: res.inputRect } : {}),
      states: res.inputFocused ? ['focused'] : [],
    },
    ...(res.hasRefer
      ? [
          {
            role: 'AXButton',
            title: '删除引用消息',
            ...(res.referCloseRect ? { frame: res.referCloseRect } : {}),
          },
        ]
      : []),
    ...(res.sendButtonRect
      ? [
          {
            role: 'AXButton',
            title: '发送',
            frame: res.sendButtonRect,
            states: res.sendButtonEnabled ? ['enabled'] : ['disabled'],
          },
        ]
      : []),
  ];
}

export function buildNativeUiContext(
  res: NativeUiResult,
  expectedSession: string,
): CuaNativeUiContext {
  return {
    session: expectedSession,
    windowBounds: res.windowBounds,
    sessionWxid: res.sessionWxid,
    chatTitle: res.chatTitle,
    chatCount: res.chatCount,
    inputVisible: res.inputVisible,
    inputFocused: res.inputFocused,
    draftText: res.draftText,
    hasRefer: res.hasRefer,
    referText: res.referText,
    referCloseRect: res.referCloseRect,
    inputRect: res.inputRect,
    sendButtonRect: res.sendButtonRect,
    sendButtonEnabled: res.sendButtonEnabled,
  };
}

export function isEnabledSendButton(node: CuaNode): boolean {
  return (
    node.role === 'AXButton' &&
    node.title === '发送' &&
    Boolean(node.states?.includes('enabled')) &&
    !node.states?.includes('disabled')
  );
}

export function assertSendAllowed(
  gate: { allow?: boolean; reason?: string } | boolean | void,
): void {
  if (gate === false || (gate && typeof gate === 'object' && gate.allow === false)) {
    const reason =
      gate && typeof gate === 'object' && typeof gate.reason === 'string' && gate.reason.trim()
        ? gate.reason.trim()
        : '发送前校验拦截，未点击发送';
    throw new Error(reason);
  }
}

export async function pollNativeInputAfterClick(
  nativeUi: NativeUiFn,
  expectedSession: string,
  pause: CuaPause,
  signal: AbortSignal,
): Promise<NativeUiResult> {
  let after = await nativeUi({ action: 'read_input', expectedSession }, signal);
  if (after.ok && after.draftText !== '') {
    await pause(500, signal);
    after = await nativeUi({ action: 'read_input', expectedSession }, signal);
  }
  return after;
}

export function isNativeInputCleared(after: NativeUiResult, expectedSession: string): boolean {
  return Boolean(
    after.ok &&
      after.sessionWxid === expectedSession &&
      after.inputVisible &&
      after.draftText === '' &&
      !after.hasRefer,
  );
}

export async function readDesktopLayout(
  runner: CuaRunner,
  windowId: number | undefined,
  signal: AbortSignal,
): Promise<DesktopLayout> {
  const { stdout } = await runner(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      fileURLToPath(new URL('./desktop-layout.jxa', import.meta.url)),
      String(windowId),
    ],
    { signal, timeout: 5000 },
  );
  return JSON.parse(stdout) as DesktopLayout;
}

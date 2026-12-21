import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setFileUrl } from './clipboard.js';
import type { ClipboardFn } from './clipboard.js';
import type {
  CuaAppState,
  CuaBeforeClickSendHook,
  CuaJob,
  CuaNode,
  CuaRule,
  CuaRunner,
  PreparedCommit,
  PreparedCommitOptions,
} from './cua.js';
import type { NativeUiFn } from './native-ui.js';
import { assertSendAllowed, isNativeInputCleared } from './native-ui-ax.js';
import { createOutgoingInputGuards, findEnabledSendButton } from './outgoing-image.js';
import { sessionPoint } from './session-position.js';
import type { DesktopLayout } from './session-position.js';
import { validateAccount } from './source.js';
import {
  inspectGifHeader,
  stageStickerForWechat,
  STICKER_MAX_BYTES,
  STICKER_MAX_DIM,
} from './sticker-gif.js';
import type { StageStickerOptions } from './sticker-gif.js';

export interface OutgoingStickerCua {
  runner: CuaRunner;
  pause: (ms: number, signal: AbortSignal) => Promise<void>;
  pasteboard: ClipboardFn;
  nativeUi?: NativeUiFn;
  beforeClickSend?: CuaBeforeClickSendHook;
  openChat(rule: CuaRule, signal: AbortSignal): Promise<CuaAppState>;
  focusInput(state: CuaAppState, title: string, signal: AbortSignal): Promise<CuaAppState>;
  state(signal: AbortSignal, extra?: Record<string, unknown>, activate?: boolean): Promise<CuaAppState>;
  chat(state: CuaAppState, title: string): { nodes: CuaNode[]; input: CuaNode };
  call(method: string, params: Record<string, unknown>, signal: AbortSignal, activate?: boolean): Promise<Record<string, unknown>>;
}

export interface OutgoingStickerConfirmDeps {
  wxarcHome: string;
  tail(): number;
  ownId(): string;
  wechatRoot?: string | (() => string | undefined);
  store: { db: { prepare(sql: string): { all(param: number): unknown[] } } };
  resolveSource(home: string, event: Record<string, unknown>): {
    session?: string;
    senderId?: string;
    local_type?: number;
    account?: string;
  };
}

export interface OutgoingStickerSenderOptions {
  cua: OutgoingStickerCua;
  confirm?: OutgoingStickerConfirmDeps;
  staging?: StageStickerOptions;
  confirmAttempts?: number;
  confirmIntervalMs?: number;
  pastePauseMs?: number;
  beforeClickSend?: CuaBeforeClickSendHook;
}

export interface OutgoingStickerJob {
  rule: CuaRule;
  gifPath: string;
  session?: string;
  label?: string;
  commit?: 'send' | 'discard';
  beforeClickSend?: CuaBeforeClickSendHook;
}

export interface OutgoingStickerSendResult {
  confirmed: boolean;
  discarded?: boolean;
  detail?: string;
}

export interface ValidatedStickerGif {
  bytes: Buffer;
  width: number;
  height: number;
  animated: boolean;
  frameCount: number;
}

export function validateStickerGifFile(gifPath: string): ValidatedStickerGif {
  const trimmed = gifPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('表情 GIF 路径必须是本地绝对路径');
  }
  let fd: number;
  try {
    fd = openSync(trimmed, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new Error('表情 GIF 文件不存在或无法读取');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 14 || stat.size > STICKER_MAX_BYTES) {
      throw new Error('表情 GIF 必须是普通文件且不超过 1 MiB');
    }
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < bytes.length) {
      const k = readSync(fd, bytes, n, bytes.length - n, n);
      if (!k) throw new Error('表情 GIF 读取不完整');
      n += k;
    }
    const info = inspectGifHeader(bytes);
    if (!info.valid) throw new Error('表情文件不是有效的 GIF89a/GIF87a');
    if (info.width > STICKER_MAX_DIM || info.height > STICKER_MAX_DIM) {
      throw new Error(`表情 GIF 尺寸超出 ${STICKER_MAX_DIM}x${STICKER_MAX_DIM} 上限`);
    }
    return { bytes, width: info.width, height: info.height, animated: info.animated, frameCount: info.frameCount };
  } finally {
    closeSync(fd);
  }
}

export class OutgoingStickerSender {
  private readonly cua: OutgoingStickerCua;
  private readonly confirm?: OutgoingStickerConfirmDeps;
  private readonly staging?: StageStickerOptions;
  private readonly confirmAttempts: number;
  private readonly confirmIntervalMs: number;
  private readonly pastePauseMs: number;
  private readonly beforeClickSend?: CuaBeforeClickSendHook;

  constructor(options: OutgoingStickerSenderOptions) {
    this.cua = options.cua;
    this.confirm = options.confirm;
    this.staging = options.staging;
    this.confirmAttempts = options.confirmAttempts ?? 24;
    this.confirmIntervalMs = options.confirmIntervalMs ?? 500;
    this.pastePauseMs = options.pastePauseMs ?? 300;
    this.beforeClickSend = options.beforeClickSend;
  }

  async prepare(job: OutgoingStickerJob, signal: AbortSignal): Promise<PreparedCommit> {
    validateStickerGifFile(job.gifPath);
    const staged = stageStickerForWechat(job.gifPath, this.staging);
    const cua = this.cua;
    const title = job.rule.title;
    const beforeClickHook = job.beforeClickSend ?? this.beforeClickSend ?? cua.beforeClickSend;
    let handoffToCommit = false;
    let pasted = false;
    let clearPastedDraft: ((s: AbortSignal) => Promise<void>) | null = null;
    try {
      let state = await cua.openChat(job.rule, signal);
      const activeNativeUiSession = state.nativeUi?.session;
      if (activeNativeUiSession && !cua.nativeUi) {
        throw new Error('微信原生界面辅助未配置');
      }
      state = await cua.focusInput(state, title, signal);
      const wid = state.info?.window?.id;
      const { assertInput, pressKey, clearPastedDraft: clearDraft } = createOutgoingInputGuards(
        cua,
        {
          title,
          windowId: wid,
          nativeUiSession: activeNativeUiSession,
          inputChangedError: '表情发送前会话、焦点或草稿已改变',
          clearDraftError: '表情草稿清理后发送按钮仍可用',
        },
      );
      clearPastedDraft = clearDraft;
      await assertInput(signal, '');
      const snap = await cua.pasteboard({ action: 'snapshot' }, signal);
      let own: number | undefined;
      try {
        own = (await setFileUrl(staged.stagedPath, { count: snap.count ?? 0, signal, pasteboard: cua.pasteboard })).count;
        if ((await cua.pasteboard({ action: 'count' }, signal)).count !== own) throw new Error('剪贴板已改变');
        pasted = true;
        await pressKey('Cmd+v', signal);
        await cua.pause(this.pastePauseMs, signal);
        const { nodes } = await assertInput(signal, '\uFFFC');
        findEnabledSendButton(nodes, !activeNativeUiSession, '表情发送按钮不可核实');
      } finally {
        if (own !== undefined) {
          try {
            await cua.pasteboard({ action: 'restore', count: own, items: snap.items ?? [] }, AbortSignal.timeout(8000));
          } catch {}
        }
      }
      let used = false;
      let discarded = false;
      const commit: PreparedCommit = async (
        s: AbortSignal,
        commitOptions?: PreparedCommitOptions,
      ) => {
        if (used) throw new Error('表情已尝试发送');
        if (discarded) throw new Error('表情草稿已清理');
        try {
          const { nodes, st } = await assertInput(s, '\uFFFC');
          const sendButton = findEnabledSendButton(nodes, !activeNativeUiSession, '表情发送按钮不可核实');
          if (beforeClickHook) {
            const gate = await beforeClickHook({
              job: {
                event: { kind: 'text', session: job.session ?? job.rule.sourceId },
                rule: job.rule,
                decision: { action: 'sticker', text: job.label ?? job.gifPath },
              } as CuaJob,
              state: st,
              button: sendButton,
              nativeUi: Boolean(activeNativeUiSession),
            });
            assertSendAllowed(gate);
          }
          let point: { x: number; y: number } | undefined;
          if (activeNativeUiSession) {
            const frame = sendButton.frame!;
            point = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
          } else {
            const { stdout } = await cua.runner(
              '/usr/bin/osascript',
              ['-l', 'JavaScript', fileURLToPath(new URL('./desktop-layout.jxa', import.meta.url)), String(wid)],
              { signal: s, timeout: 5000 },
            );
            ({ point } = sessionPoint(sendButton.frame, st.info?.window?.bounds, JSON.parse(stdout) as DesktopLayout, false));
            await assertInput(s, '\uFFFC');
          }
          const before = this.confirm?.tail() ?? 0;
          await commitOptions?.onBeforeClick?.();
          used = true;
          try {
            await cua.call('click', { ...point, windowId: wid, coordinateSpace: 'global', strategy: 'coordinate' }, s, true);
            if (activeNativeUiSession) {
              await cua.pause(this.pastePauseMs, s);
              let after = await cua.nativeUi!(
                { action: 'read_input', expectedSession: activeNativeUiSession },
                s,
              );
              if (after.ok && after.draftText !== '') {
                await cua.pause(500, s);
                after = await cua.nativeUi!(
                  { action: 'read_input', expectedSession: activeNativeUiSession },
                  s,
                );
              }
              const cleared =
                isNativeInputCleared(after, activeNativeUiSession) && !after.sendButtonEnabled;
              if (!this.confirm) {
                return {
                  confirmed: cleared,
                  detail: cleared ? '已触发微信表情发送' : '点击发送后表情草稿未清空，不自动重发',
                };
              }
              if (this.hasConfirmedStickerEvent(before, job.session)) {
                return { confirmed: true, detail: '已核对本账号在目标会话发出的表情' };
              }
              if (!cleared) {
                return { confirmed: false, detail: '点击发送后表情草稿未清空，不自动重发' };
              }
            }
            return await this.confirmDelivery(before, job.session, s, assertInput);
          } finally {
            staged.cleanup();
          }
        } catch (err) {
          if (!used) {
            try {
              await clearDraft(AbortSignal.timeout(5000));
              discarded = true;
            } catch {}
            staged.cleanup();
          }
          throw err;
        }
      };
      commit.discard = async (s: AbortSignal): Promise<void> => {
        if (used || discarded) return;
        try {
          await clearDraft(s);
          discarded = true;
        } finally {
          staged.cleanup();
        }
      };
      commit.deliveryDetail = `表情：${job.label ?? job.gifPath}`;
      commit.supportsBeforeClickCallback = true;
      handoffToCommit = true;
      return commit;
    } finally {
      if (!handoffToCommit) {
        if (pasted && clearPastedDraft) {
          try {
            await clearPastedDraft(AbortSignal.timeout(5000));
          } catch {}
        }
        staged.cleanup();
      }
    }
  }

  async send(job: OutgoingStickerJob, signal: AbortSignal): Promise<OutgoingStickerSendResult> {
    const commit = await this.prepare(job, signal);
    if (job.commit === 'discard') {
      await commit.discard?.(signal);
      return { confirmed: false, discarded: true, detail: '已取消发送表情草稿' };
    }
    return commit(signal);
  }

  private hasConfirmedStickerEvent(before: number, session: string | undefined): boolean {
    if (!this.confirm) return false;
    const ownId = this.confirm.ownId();
    const rows = this.confirm.store.db
      .prepare("SELECT payload FROM events WHERE seq>? AND kind='text'")
      .all(before) as Array<{ payload: string }>;
    for (const r of rows) {
      try {
        const ev = this.confirm.resolveSource(this.confirm.wxarcHome, JSON.parse(r.payload) as Record<string, unknown>);
        const wechatRoot =
          typeof this.confirm.wechatRoot === 'function'
            ? this.confirm.wechatRoot()
            : this.confirm.wechatRoot;
        validateAccount(ev, ownId, wechatRoot ?? '');
        if ((!session || ev.session === session) && ev.senderId === ownId && (ev.local_type ?? 0) % 4294967296 === 47) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  private async confirmDelivery(
    before: number,
    session: string | undefined,
    signal: AbortSignal,
    assertInput: (s: AbortSignal, expected: string) => Promise<{ st: CuaAppState; nodes: CuaNode[] }>,
  ): Promise<OutgoingStickerSendResult> {
    if (!this.confirm) {
      await this.cua.pause(this.pastePauseMs, signal);
      await assertInput(signal, '');
      return { confirmed: true, detail: '已触发微信表情发送' };
    }
    for (let i = 0; i < this.confirmAttempts; i++) {
      await this.cua.pause(this.confirmIntervalMs, signal);
      if (this.hasConfirmedStickerEvent(before, session)) {
        return { confirmed: true, detail: '已核对本账号在目标会话发出的表情' };
      }
    }
    return { confirmed: false, detail: '未收到表情发送记录，不自动重发' };
  }
}

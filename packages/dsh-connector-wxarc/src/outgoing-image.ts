import { openSync, closeSync, fstatSync, constants, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { imageType } from './images.js';
import { sessionPoint } from './session-position.js';
import type { DesktopLayout } from './session-position.js';
import { validateAccount } from './source.js';
import type { ClipboardFn } from './clipboard.js';
import type {
  CuaAppState,
  CuaBeforeClickSendHook,
  CuaJob,
  CuaNode,
  CuaRule,
  CuaRunner,
  PreparedCommit,
} from './cua.js';
import type { NativeUiFn, NativeUiResult } from './native-ui.js';

export interface OutgoingImageData {
  bytes: Buffer;
  mime: 'image/png' | 'image/jpeg';
  hash: string;
}

export interface OutgoingImageJob {
  rule: CuaRule;
  event: {
    session?: string;
  };
  decision: {
    image?: string;
  };
}

export interface OutgoingImageCua {
  runner: CuaRunner;
  pause: (ms: number, signal: AbortSignal) => Promise<void>;
  pasteboard: ClipboardFn;
  nativeUi?: NativeUiFn;
  beforeClickSend?: CuaBeforeClickSendHook;
  openChat(rule: CuaRule, signal: AbortSignal): Promise<CuaAppState>;
  focusInput(state: CuaAppState, title: string, signal: AbortSignal): Promise<CuaAppState>;
  state(
    signal: AbortSignal,
    extra?: Record<string, unknown>,
    activate?: boolean,
  ): Promise<CuaAppState>;
  chat(state: CuaAppState, title: string): { nodes: CuaNode[]; input: CuaNode };
  call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    activate?: boolean,
  ): Promise<Record<string, unknown>>;
}

export interface OutgoingImagePrepareOptions {
  beforeClickSend?: CuaBeforeClickSendHook;
}

export interface OutgoingImageAutomation {
  cua: OutgoingImageCua;
  outgoingPython: string;
  wxarcHome: string;
  tail(): number;
  settings(): { policy: { ownId: string } };
  listener: { wechatRoot?: string };
  store: {
    db: {
      prepare(sql: string): {
        all(param: number): unknown[];
      };
    };
  };
  resolveSource(
    home: string,
    event: Record<string, unknown>,
  ): {
    session?: string;
    senderId?: string;
    local_type?: number;
    account?: string;
  };
}

export const validImageName = (n: unknown): n is string =>
  typeof n === 'string' && /^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]{0,110}\.(png|jpe?g)$/iu.test(n);

const MAX_LOCAL_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_LOCAL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg']);

export function loadLocalImage(imagePath: unknown): OutgoingImageData {
  if (typeof imagePath !== 'string') {
    throw new Error('图片路径必须是字符串');
  }
  const trimmed = imagePath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('图片路径必须是本地绝对路径');
  }
  const ext = extname(trimmed).toLowerCase();
  if (!ALLOWED_LOCAL_IMAGE_EXTS.has(ext)) {
    throw new Error('图片仅支持 .png、.jpg 或 .jpeg 格式');
  }
  let fd: number;
  try {
    fd = openSync(trimmed, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new Error('图片文件不存在或无法读取');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_LOCAL_IMAGE_BYTES) {
      throw new Error('图片必须是普通文件且不超过 8 MiB');
    }
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < bytes.length) {
      const k = readSync(fd, bytes, n, bytes.length - n, n);
      if (!k) throw new Error('图片读取不完整');
      n += k;
    }
    let mime: string;
    try {
      mime = imageType(bytes);
    } catch {
      throw new Error('图片内容不是有效的 PNG 或 JPEG 文件');
    }
    const expectedMime = ext === '.png' ? 'image/png' : 'image/jpeg';
    if (mime !== expectedMime) {
      throw new Error('图片格式与文件名不一致');
    }
    return {
      bytes,
      mime: expectedMime,
      hash: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    closeSync(fd);
  }
}

export function outgoingImage(
  root: string,
  cwd: string | null | undefined,
  name: unknown,
): OutgoingImageData {
  if (
    !validImageName(name) ||
    !cwd ||
    cwd !== realpathSync(cwd) ||
    !cwd.startsWith(realpathSync(root) + '/') ||
    !/^[a-f0-9]{20}$/.test(cwd.slice(realpathSync(root).length + 1))
  ) {
    throw Error('只能发送当前会话工作目录内的 PNG 或 JPEG 图片');
  }
  const fd = openSync(join(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 8 * 1024 * 1024) {
      throw Error('图片必须是普通文件且不超过 8 MiB');
    }
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < bytes.length) {
      const k = readSync(fd, bytes, n, bytes.length - n, n);
      if (!k) throw Error('图片读取不完整');
      n += k;
    }
    const mime = imageType(bytes);
    const expectedMime = name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    if (mime !== expectedMime) {
      throw Error('图片格式与文件名不一致');
    }
    return {
      bytes,
      mime,
      hash: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    closeSync(fd);
  }
}

export const pixelDigest = (
  python: string,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<string> =>
  new Promise((ok, no) => {
    const child = execFile(
      python,
      ['-B', fileURLToPath(new URL('./image-pixels.py', import.meta.url))],
      { signal, timeout: 10000 },
      (e, out) => (e ? no(Error('图片无法解码或超过 400 万像素')) : ok(out.trim())),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });

export function buildNativeSendState(
  axState: CuaAppState,
  res: NativeUiResult,
  expectedSession: string,
  title: string,
): { st: CuaAppState; nodes: CuaNode[] } {
  const nodes: CuaNode[] = [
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
  const st: CuaAppState = {
    ...axState,
    accessibility: {
      ...axState.accessibility,
      nodes,
    },
    nativeUi: {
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
    },
  };
  return { st, nodes };
}

export function findEnabledSendButton(
  nodes: CuaNode[],
  requireIndex: boolean,
  errorMessage = '图片发送按钮不可核实',
): CuaNode {
  const buttons = nodes.filter(
    (n) =>
      n.role === 'AXButton' &&
      n.title === '发送' &&
      Boolean(n.states?.includes('enabled')) &&
      !n.states?.includes('disabled'),
  );
  if (buttons.length !== 1) {
    throw new Error(errorMessage);
  }
  const button = buttons[0];
  if (requireIndex && !Number.isInteger(button.index)) {
    throw new Error(errorMessage);
  }
  if (!requireIndex && (!button.frame || button.frame.width <= 0 || button.frame.height <= 0)) {
    throw new Error(errorMessage);
  }
  return button;
}

export async function prepareImage(
  auto: OutgoingImageAutomation,
  job: OutgoingImageJob,
  img: OutgoingImageData,
  signal: AbortSignal,
  options?: OutgoingImagePrepareOptions,
): Promise<PreparedCommit> {
  const c = auto.cua;
  const python = auto.outgoingPython;
  const title = job.rule.title;
  const beforeClickHook = options?.beforeClickSend ?? c.beforeClickSend;
  await pixelDigest(python, img.bytes, signal);
  let state = await c.openChat(job.rule, signal);
  const nativeUiSession = state.nativeUi?.session;
  if (nativeUiSession && !c.nativeUi) {
    throw Error('微信原生界面辅助未配置');
  }
  state = await c.focusInput(state, title, signal);
  const wid = state.info?.window?.id;

  async function input(
    s: AbortSignal,
    expected: string,
  ): Promise<{ st: CuaAppState; nodes: CuaNode[] }> {
    if (nativeUiSession) {
      const axState = await c.state(s);
      const res = await c.nativeUi!(
        { action: 'read_input', expectedSession: nativeUiSession },
        s,
      );
      if (
        axState.info?.frontmostApp !== 'com.tencent.xinWeChat' ||
        axState.info?.window?.id !== wid ||
        !res.ok ||
        res.sessionWxid !== nativeUiSession ||
        !res.inputVisible ||
        res.draftText !== expected ||
        !res.inputFocused ||
        res.hasRefer
      ) {
        throw Error('图片发送前会话、焦点或草稿已改变');
      }
      return buildNativeSendState(axState, res, nativeUiSession, title);
    }
    const st = await c.state(s);
    const { input: field, nodes } = c.chat(st, title);
    if (
      st.info?.frontmostApp !== 'com.tencent.xinWeChat' ||
      st.info?.window?.id !== wid ||
      field.value !== expected ||
      !field.states?.includes('focused') ||
      nodes.some((n) => n.title === '删除引用消息')
    ) {
      throw Error('图片发送前会话、焦点或草稿已改变');
    }
    return { st, nodes };
  }

  const key = (keyName: string, s: AbortSignal): Promise<Record<string, unknown>> =>
    c.call('pressKey', { key: keyName, windowId: wid }, s, true);

  const picture = async (s: AbortSignal): Promise<{ count: number | undefined; hash: string }> => {
    const p = await c.pasteboard({ action: 'image' }, s);
    return {
      count: p.count,
      hash: await pixelDigest(python, Buffer.from(p.data ?? '', 'base64'), s),
    };
  };

  let handoffToCommit = false;
  let pasted = false;
  let expected: string | undefined;
  try {
    const snap = await c.pasteboard({ action: 'snapshot' }, signal);
    let own: number | undefined;
    try {
      own = (
        await c.pasteboard(
          {
            action: 'setImage',
            count: snap.count ?? 0,
            type: img.mime === 'image/png' ? 'public.png' : 'public.jpeg',
            data: img.bytes.toString('base64'),
          },
          signal,
        )
      ).count;
      const p = await picture(signal);
      if (p.count !== own) throw Error('剪贴板已改变');
      expected = p.hash;
      await input(signal, '');
      if ((await c.pasteboard({ action: 'count' }, signal)).count !== own) {
        throw Error('剪贴板已改变');
      }
      pasted = true;
      await key('Cmd+v', signal);
      await c.pause(300, signal);
      const { nodes } = await input(signal, '\uFFFC');
      if (nativeUiSession) {
        findEnabledSendButton(nodes, false, '图片发送按钮不可核实');
      }
    } finally {
      if (own !== undefined) {
        try {
          await c.pasteboard(
            { action: 'restore', count: own, items: snap.items ?? [] },
            AbortSignal.timeout(8000),
          );
        } catch {}
      }
    }

    async function verify(s: AbortSignal): Promise<{ st: CuaAppState; nodes: CuaNode[] }> {
      await input(s, '\uFFFC');
      const saved = await c.pasteboard({ action: 'snapshot' }, s);
      let copied: number | undefined;
      try {
        await key('Cmd+a', s);
        await key('Cmd+c', s);
        const p = await picture(s);
        copied = p.count;
        if (p.count === saved.count || p.hash !== expected) {
          throw Error('微信图片草稿与选中图片不一致');
        }
        return await input(s, '\uFFFC');
      } finally {
        if (copied !== undefined && copied !== saved.count) {
          try {
            await c.pasteboard(
              { action: 'restore', count: copied, items: saved.items ?? [] },
              AbortSignal.timeout(8000),
            );
          } catch {}
        }
      }
    }

    const checkDbSent = (before: number): boolean => {
      const rows = auto.store.db
        .prepare("SELECT payload FROM events WHERE seq>? AND kind='text'")
        .all(before) as Array<{ payload: string }>;
      for (const r of rows) {
        try {
          const e = auto.resolveSource(
            auto.wxarcHome,
            JSON.parse(r.payload) as Record<string, unknown>,
          );
          const ownId = auto.settings().policy.ownId;
          validateAccount(e, ownId, auto.listener.wechatRoot ?? '');
          if (
            e.session === job.event.session &&
            e.senderId === ownId &&
            (e.local_type ?? 0) % 4294967296 === 3
          ) {
            return true;
          }
        } catch {}
      }
      return false;
    };

    let used = false;
    const commit: PreparedCommit = async (s: AbortSignal) => {
      if (used) throw Error('图片已尝试发送');
      const { nodes, st } = await verify(s);
      const sendButton = findEnabledSendButton(nodes, !nativeUiSession, '图片发送按钮不可核实');
      if (beforeClickHook) {
        const gate = await beforeClickHook({
          job: {
            event: { kind: 'text', session: job.event.session },
            rule: job.rule,
            decision: { action: 'image', text: job.decision.image ?? '' },
          } as CuaJob,
          state: st,
          button: sendButton,
          nativeUi: Boolean(nativeUiSession),
        });
        if (gate === false || (gate && typeof gate === 'object' && gate.allow === false)) {
          const reason =
            gate && typeof gate === 'object' && typeof gate.reason === 'string' && gate.reason.trim()
              ? gate.reason.trim()
              : '发送前校验拦截，未点击发送';
          throw Error(reason);
        }
      }
      let point: { x: number; y: number } | undefined;
      if (nativeUiSession) {
        const frame = sendButton.frame!;
        point = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
      } else {
        const { stdout } = await c.runner(
          '/usr/bin/osascript',
          ['-l', 'JavaScript', fileURLToPath(new URL('./desktop-layout.jxa', import.meta.url)), String(wid)],
          { signal: s, timeout: 5000 },
        );
        ({ point } = sessionPoint(
          sendButton.frame,
          st.info?.window?.bounds,
          JSON.parse(stdout) as DesktopLayout,
          false,
        ));
        await input(s, '\uFFFC');
      }
      const before = auto.tail();
      used = true;
      await c.call(
        'click',
        { ...point, windowId: wid, coordinateSpace: 'global', strategy: 'coordinate' },
        s,
        true,
      );
      if (nativeUiSession) {
        await c.pause(500, s);
        let after = await c.nativeUi!(
          { action: 'read_input', expectedSession: nativeUiSession },
          s,
        );
        if (after.ok && after.draftText !== '') {
          await c.pause(500, s);
          after = await c.nativeUi!(
            { action: 'read_input', expectedSession: nativeUiSession },
            s,
          );
        }
        const inputCleared = Boolean(
          after.ok &&
            after.sessionWxid === nativeUiSession &&
            after.inputVisible &&
            after.draftText === '' &&
            !after.sendButtonEnabled &&
            !after.hasRefer,
        );
        if (checkDbSent(before)) {
          return { confirmed: true, detail: '已核对本账号在目标会话发出的图片' };
        }
        if (!inputCleared) {
          return { confirmed: false, detail: '点击发送后图片草稿未清空，不自动重发' };
        }
      }
      for (let i = 0; i < 24; i++) {
        await c.pause(500, s);
        if (checkDbSent(before)) {
          return { confirmed: true, detail: '已核对本账号在目标会话发出的图片' };
        }
      }
      return { confirmed: false, detail: '未收到图片发送记录，不自动重发' };
    };

    commit.discard = async (s: AbortSignal): Promise<void> => {
      if (used) return;
      used = true;
      await verify(s);
      await key('Backspace', s);
      const { st } = await input(s, '');
      if (nativeUiSession && st.nativeUi?.sendButtonEnabled) {
        throw Error('图片草稿清理后发送按钮仍可用');
      }
    };
    commit.deliveryDetail = '图片：' + (job.decision.image ?? '');
    handoffToCommit = true;
    return commit;
  } finally {
    if (!handoffToCommit && pasted) {
      try {
        const cleanupSignal = AbortSignal.timeout(5000);
        await input(cleanupSignal, '\uFFFC');
        await key('Cmd+a', cleanupSignal);
        await key('Backspace', cleanupSignal);
        await input(cleanupSignal, '');
      } catch {}
    }
  }
}

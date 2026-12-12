import { randomUUID } from 'node:crypto';

export interface ChatSurface {
  surface?: { readonly nodes: readonly number[] };
  eventAt?: (seq: number) => { type: string } | undefined;
  append?: (type: string, data: Record<string, unknown>, intent?: Record<string, unknown>) => unknown;
}

export function supportsChatHistory(session?: ChatSurface): session is Required<ChatSurface> {
  return Boolean(session?.surface && session.eventAt && session.append);
}

export function chatHistoryMessage(history: string) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'wxarc-history', form: 'recall' },
    content: [{ type: 'text', text: history || '当前没有更早的微信消息。' }],
  };
}

export function replaceChatHistory(session: Required<ChatSurface>, history: string): boolean {
  const nodes = [...session.surface.nodes];
  if (nodes.length === 0) return false;
  if (session.eventAt(nodes[0]!)?.type !== 'system/message') {
    throw new Error('微信会话缺少系统消息，无法安全更新聊天背景');
  }
  const previous = nodes.slice(1);
  if (!previous.length) return false;
  session.append('user/message', chatHistoryMessage(history), {
    surfaceOp: { op: 'replace', startSeq: previous[0], endSeq: previous.at(-1) },
    sourceEventSeqs: previous,
  });
  return true;
}

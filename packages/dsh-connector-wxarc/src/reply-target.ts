import type { WxarcEvent } from './core.js';

export interface ReplyTargetResult {
  event: WxarcEvent;
  mention: boolean;
  quote: boolean;
}

export const replyMessages = (event: WxarcEvent): WxarcEvent[] => [
  ...(event.batch?.replyContext || []),
  ...(event.batch?.messages || [event]),
];

export function isNativeMention(event: WxarcEvent, ownId: string): boolean {
  return Boolean(
    event.session?.endsWith('@chatroom') &&
      event.mentions?.status === 'verified' &&
      event.mentions.sourceKey === event.sourceKey &&
      Boolean(event.senderId) &&
      event.mentions.recipients?.includes(ownId),
  );
}

export function replyTarget(
  event: WxarcEvent,
  decision: { action: string; replyTo?: string },
  ownId: string,
): ReplyTargetResult | null {
  if (event.kind !== 'text' || !['reply', 'sticker'].includes(decision.action)) return null;
  if (decision.replyTo === 'none') return null;
  const all = replyMessages(event);
  const native = all.filter((e) => isNativeMention(e, ownId));
  const index = /^message:(\d+)$/.exec(decision.replyTo || '');
  let selected: WxarcEvent | null | undefined = index ? all[Number(index[1]) - 1] : null;
  if (index && !selected) throw Error('引用消息不在当前批次');
  if (native.length) {
    const selectedSenderId = selected?.senderId;
    const selectedMatchesNativeSender = Boolean(
      selected &&
        selected.session === event.session &&
        selectedSenderId &&
        native.some((m) => m.session === event.session && m.senderId === selectedSenderId),
    );
    if (selected && !native.includes(selected) && !selectedMatchesNativeSender) {
      throw Error('本批次必须选择实际 @ 机器人的消息');
    }
    selected ||= native.at(-1);
  } else if (!selected && decision.replyTo === 'current') {
    selected = (event.sourceKey && all.find((item) => item.sourceKey === event.sourceKey)) || all.at(-1);
  }
  if (!selected) return null;
  if (selected.session !== event.session || !selected.sourceKey || !selected.senderId) {
    throw Error('引用目标缺少同会话稳定身份');
  }
  const finalSenderId = selected.senderId;
  const mention =
    isNativeMention(selected, ownId) ||
    native.some((m) => m.session === event.session && m.senderId === finalSenderId);
  return { event: selected, mention, quote: native.length <= 1 };
}

export function replyTargetContext(event: Partial<WxarcEvent>): string {
  const all = replyMessages(event as WxarcEvent);
  const targets = all
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.mentions?.status === 'verified' && e.mentions.toSelf);
  if (!targets.length) return '';
  return '原生 @：' + targets.map(({ i }) => `message:${i + 1}`).join('、');
}

export const REPLY_TARGET_RULES =
  '聊天输入中的 [message:序号] 是本轮消息编号，原生 @ 行仅列出经程序核验、真正 @ 机器人的消息编号。它不是新的聊天发言。直接回应向你提问的发言人时：只有一条原生 @ 消息时，省略 replyTo 或填 "replyTo":"message:序号" 默认原生 @ 回该发言人并尝试引用原消息；同一轮有多条原生 @ 消息时，不引用任何原消息，仍只生成一组连贯回复，可用 replyTo 选择要 @ 回的发言人（仅限本轮列出的原生 @ 目标，省略或 current 默认最后一条）。没有原生 @ 时，"replyTo":"current" 表示引用本轮最后一条消息，仅在明确要求或确有必要时使用。受托在群聊中直接点名其他群成员转达或提醒时（例如发言人说“@一下某某，告诉她……”）：必须返回 "replyTo":"none" 并配合 "mentions":["目标微信ID"]，此时程序不引用发起人消息、也不自动 @ 回发起人，只直接原生 @ mentions 中指定的成员。若需要一边回复发起人一边顺带 @ 其他成员，则保留默认 replyTo 并附加 "mentions":["微信ID", ...]（最多 3 人，仅从本群成员列表中选择，不要填自己或标记 duplicateName:true 的重名成员），程序会把发言人排在前面并与 mentions 去重合并。text 只写回复正文，绝不手写 @昵称或复述引用；真实 @ 和引用由程序完成。此前未发送的目标只作待回应上下文，不是新收到的消息。';

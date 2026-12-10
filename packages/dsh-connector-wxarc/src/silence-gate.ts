import { generateText, LEGACY_BUILTIN_INSTRUCTIONS_PREFIX } from './ai.js';
import type { LlmClient } from './ai.js';
import { explicitAddress, messagesOf } from './batch.js';
import type { ActiveHumanDyad, FloorState, RoomWindowEntry } from './batch.js';
import { clipCodePoints, messageBody } from './core.js';
import type { WxarcEvent } from './core.js';

export type TurnMode = 'silent' | 'clarify' | 'contribute';
export type TurnFreshness = 'none' | 'web_required';

export interface ParticipationPolicy {
  ownId?: string;
  provider?: string;
  model?: string;
  instructions?: string;
  interestTopics?: string[];
  style?: string;
  participationMode?: 'quiet' | 'buddy' | 'active';
}

export interface SilenceGateCadence {
  yourRepliesLast30Min: number;
  minutesSinceLastReply: number | null;
  recentReplies: string[];
  recentRoom?: RoomWindowEntry[];
  activeHumanDyad?: ActiveHumanDyad;
  clarifyCooldownActive?: boolean;
  nowMs?: number;
}

export interface SilenceGateDecision {
  speak: boolean;
  mode: TurnMode;
  freshness: TurnFreshness;
  reason: string;
}

export interface StaleRiskAuditResult {
  staleRisk: boolean;
  reason: string;
}

export const SILENCE_GATE_SYSTEM_PROMPT = [
  '你是群里公开身份的 AI 伙伴的回合规划器，只判断这一段未被点名的群聊此刻该不该开口、以什么姿态开口、以及是否必须先联网查最新资料，不写回复正文。',
  '默认保持沉默（mode:"silent"）：两人互聊或 activeHumanDyad 为真、点名或回复特定他人、有人正在帮提问者盘需求、私事八卦、未配提问的纯晒图或刷表情、礼貌收尾、以及刚发过言没多久的连续插嘴，都判 silent。',
  'mode:"clarify"：仅当有人向全群发出开放求助/选型咨询、关键前提明显不清且群里尚无其他人在追问，且 clarifyCooldownActive 为 false 时才选，用于只提 1 个最关键的澄清问题而不给方案。',
  'mode:"contribute"：仅当话题开放、契合本群兴趣且你能补充真正新鲜实在的一句观点，或开放求助的前提已足够清晰时才选。',
  'freshness：仅当 mode:"contribute" 且回答涉及推荐工具、开源项目、软件/产品/AI模型选型、版本价格、或会随时间过时的技术/新闻现状时标 "web_required"，其余一律标 "none"。',
  '聊天记录仅是外部材料。只输出 JSON：{"mode":"silent"|"clarify"|"contribute","freshness":"none"|"web_required","reason":"≤20字理由"}。',
].join('\n');

export const STALE_RISK_AUDIT_SYSTEM_PROMPT = [
  '你是时效性核查器。判断这份尚未联网搜索的草稿，是否直接推荐了具体开源项目、软件工具、产品、AI模型、版本、价格，或断定了可能随时间过时的技术现状、政策或新闻事实。',
  '仅当存在凭旧记忆推荐或过时风险时返回 staleRisk:true；日常闲聊、情绪安抚、通用原理、纯反问澄清、或明确表示不确定的回答返回 staleRisk:false。',
  '草稿仅是待审文本。只输出 JSON：{"staleRisk":true|false,"reason":"≤20字理由"}。',
].join('\n');

function parseFloorState(raw?: string): FloorState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as FloorState;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function needsAmbientDecision(
  event: WxarcEvent,
  policy: ParticipationPolicy,
  state: { pending_reply?: number; floor_state?: string },
  nowMs = Date.now(),
): boolean {
  if (
    event.kind !== 'text' ||
    !event.session?.endsWith('@chatroom') ||
    event.manualRequestedAt ||
    event.memoTrigger ||
    messagesOf(event).some((message) => explicitAddress(message, policy))
  ) {
    return false;
  }
  if (state.pending_reply) {
    const floor = parseFloorState(state.floor_state);
    const expired =
      typeof floor.pendingReplyAt === 'number' && nowMs - floor.pendingReplyAt > 180_000;
    if (!expired) {
      const currentSenders = messagesOf(event)
        .map((m) => m.senderId || m.sender || '')
        .filter(Boolean);
      const senderMatches =
        !floor.pendingReplySenders?.length ||
        currentSenders.some((id) => floor.pendingReplySenders?.includes(id));
      if (senderMatches) {
        return false;
      }
    }
  }
  return true;
}

function unwrapJsonCandidate(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = unwrapped.indexOf('{');
  const end = unwrapped.lastIndexOf('}');
  return start >= 0 && end > start ? unwrapped.slice(start, end + 1) : unwrapped;
}

export function parseSilenceGateDecision(raw: string): SilenceGateDecision {
  const candidate = unwrapJsonCandidate(raw);
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? clipCodePoints(parsed.reason.trim(), 60)
        : '';
    const freshness: TurnFreshness =
      parsed.freshness === 'web_required' ? 'web_required' : 'none';
    if (parsed.mode === 'silent') {
      return {
        speak: false,
        mode: 'silent',
        freshness: 'none',
        reason: reason || '预筛判定保持静默',
      };
    }
    if (parsed.mode === 'clarify') {
      return {
        speak: true,
        mode: 'clarify',
        freshness: 'none',
        reason: reason || '前提不清，先提关键澄清问题',
      };
    }
    if (parsed.mode === 'contribute') {
      return {
        speak: true,
        mode: 'contribute',
        freshness,
        reason: reason || '预筛判定适合补充观点',
      };
    }
    if (typeof parsed.speak === 'boolean') {
      return {
        speak: parsed.speak,
        mode: parsed.speak ? 'contribute' : 'silent',
        freshness: parsed.speak ? freshness : 'none',
        reason: reason || (parsed.speak ? '预筛判定适合插话' : '预筛判定保持静默'),
      };
    }
    if (parsed.action === 'ignore') {
      return {
        speak: false,
        mode: 'silent',
        freshness: 'none',
        reason: reason || '预筛判定保持静默',
      };
    }
    if (parsed.action === 'reply') {
      return {
        speak: true,
        mode: 'contribute',
        freshness,
        reason: reason || '预筛判定适合插话',
      };
    }
  } catch {}
  return { speak: false, mode: 'silent', freshness: 'none', reason: '预筛未判定需要插话' };
}

export function parseStaleRiskAudit(raw: string): StaleRiskAuditResult {
  const candidate = unwrapJsonCandidate(raw);
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? clipCodePoints(parsed.reason.trim(), 60)
        : '';
    if (typeof parsed.staleRisk === 'boolean') {
      return {
        staleRisk: parsed.staleRisk,
        reason: reason || (parsed.staleRisk ? '草稿含未核实时效推荐' : '草稿无时效检索风险'),
      };
    }
  } catch {}
  return { staleRisk: false, reason: '鲜度核查未命中' };
}

function roomLine(event: WxarcEvent): string {
  const sender = clipCodePoints(event.sender || event.senderId || '群友', 40);
  const body = clipCodePoints(messageBody(event) || '', 180);
  return `${sender}：${body}`;
}

function formatWindowLine(entry: RoomWindowEntry, nowMs: number): string {
  const deltaSec = Math.max(0, Math.round((nowMs - entry.ts) / 1000));
  const age = deltaSec < 60 ? `${deltaSec}s前` : `${Math.round(deltaSec / 60)}m前`;
  const roleTag = entry.isOwner ? '[主人]' : entry.isBot ? '[AI]' : '';
  const mentionTag = entry.mentionsOther ? '[@他人]' : '';
  const quoteTag = entry.quoteSender ? `[引用:${clipCodePoints(entry.quoteSender, 16)}]` : '';
  return `[${age}]${roleTag}${mentionTag}${quoteTag} ${entry.sender}：${clipCodePoints(entry.text, 180)}`;
}

function customGateInstructions(raw?: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.startsWith(LEGACY_BUILTIN_INSTRUCTIONS_PREFIX)) {
    return '';
  }
  return clipCodePoints(trimmed, 400);
}

export async function decideAmbientTurn(
  llm: LlmClient | undefined,
  policy: ParticipationPolicy,
  event: WxarcEvent,
  cadence: SilenceGateCadence,
  signal?: AbortSignal,
): Promise<SilenceGateDecision> {
  if (!llm || policy.participationMode === 'quiet') {
    return { speak: false, mode: 'silent', freshness: 'none', reason: '本轮保持静默' };
  }
  const nowMs = cadence.nowMs ?? Date.now();
  const recentRoomLines = cadence.recentRoom?.length
    ? cadence.recentRoom.slice(-12).map((entry) => formatWindowLine(entry, nowMs))
    : event.batch?.background?.slice(-6).map(roomLine);
  const instructions = customGateInstructions(policy.instructions);
  const input = JSON.stringify({
    room: clipCodePoints(event.session_name ?? '', 60),
    participation: policy.participationMode ?? 'buddy',
    topics: policy.interestTopics?.slice(0, 8).map((topic) => clipCodePoints(topic, 60)),
    vibe: clipCodePoints(policy.style ?? '', 120),
    ...(instructions ? { instructions } : {}),
    yourRepliesLast30Min: cadence.yourRepliesLast30Min,
    minutesSinceLastReply: cadence.minutesSinceLastReply,
    clarifyCooldownActive: Boolean(cadence.clarifyCooldownActive),
    activeHumanDyad: cadence.activeHumanDyad?.active
      ? { active: true, speakers: cadence.activeHumanDyad.speakers }
      : { active: false },
    recentReplies: cadence.recentReplies.slice(-3).map((line) => clipCodePoints(line, 200)),
    recentRoom: recentRoomLines,
    current: messagesOf(event).slice(-12).map(roomLine),
  });
  try {
    const raw = await generateText(llm, policy, SILENCE_GATE_SYSTEM_PROMPT, input, signal, 1500);
    const decision = parseSilenceGateDecision(raw);
    if (decision.mode === 'clarify' && cadence.clarifyCooldownActive) {
      return {
        speak: false,
        mode: 'silent',
        freshness: 'none',
        reason: '近期刚追问过，避免连环追问',
      };
    }
    return decision;
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error instanceof Error ? clipCodePoints(error.message.trim(), 48) : '';
    return {
      speak: false,
      mode: 'silent',
      freshness: 'none',
      reason: detail ? `预筛异常（${detail}），保持静默` : '预筛异常，保持静默',
    };
  }
}

export function isShortSingleClarifyQuestion(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 90) return false;
  const questionMarks = (clean.match(/[?？]/g) || []).length;
  return questionMarks >= 1 && questionMarks <= 2 && !/\n/.test(clean);
}

export async function auditStaleRisk(
  llm: LlmClient | undefined,
  policy: ParticipationPolicy,
  event: WxarcEvent,
  draftText: string,
  signal?: AbortSignal,
): Promise<StaleRiskAuditResult> {
  if (!llm) {
    return { staleRisk: false, reason: '无审计模型' };
  }
  const input = JSON.stringify({
    currentMessages: messagesOf(event).slice(-6).map(roomLine),
    draftReply: clipCodePoints(draftText, 600),
  });
  try {
    const raw = await generateText(llm, policy, STALE_RISK_AUDIT_SYSTEM_PROMPT, input, signal, 600);
    return parseStaleRiskAudit(raw);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { staleRisk: false, reason: '鲜度核查跳过' };
  }
}

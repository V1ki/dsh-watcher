import type { GifEncoderFn } from './sticker-gif.js';

const MAX_TAGS_PER_STICKER = 24;
const MAX_TAG_LENGTH = 32;
const MAX_CAPTION_LENGTH = 160;
const SENSITIVE_TAG_RE = /wxid_[a-z0-9_-]+|@chatroom|\bgh_[a-z0-9_-]+|https?:\/\/|@/i;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/gu;
const TOKEN_SPLIT_RE = /[\s,，。、;；:：!！?？/\\|()（）[\]【】"'`~]+/u;

export type StickerSource = 'harvest' | 'search' | 'manual';

export interface StickerLibraryItem {
  id: string;
  sha256: string;
  wechatMd5: string | null;
  filePath: string;
  width: number;
  height: number;
  bytes: number;
  animated: boolean;
  source: StickerSource;
  sourceChat: string | null;
  sourceCircle: string | null;
  tags: string[];
  caption: string;
  useCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StickerSearchHit extends StickerLibraryItem {
  score: number;
}

export interface StickerLibraryOptions {
  dbPath?: string;
  dir?: string;
  maxCount?: number;
  maxBytes?: number;
  encoder?: GifEncoderFn;
  now?: () => number;
}

export interface StickerHarvestInput {
  bytes: Buffer;
  mime?: string;
  preview?: string;
  wechatMd5?: string;
  source?: StickerSource;
  sourceChat?: string;
  sourceCircle?: string;
  tags?: string[];
  caption?: string;
  blockedTerms?: string[];
  signal?: AbortSignal;
}

export interface StickerHarvestResult {
  ok: boolean;
  added: boolean;
  duplicate: boolean;
  upgraded?: boolean;
  skipped?: string;
  item?: StickerLibraryItem;
}

export interface StickerImportOptions {
  mime?: string;
  wechatMd5?: string;
  source?: StickerSource;
  sourceChat?: string;
  sourceCircle?: string;
  tags?: string[];
  caption?: string;
  blockedTerms?: string[];
  signal?: AbortSignal;
}

export interface StickerSearchParams {
  query?: string;
  limit?: number;
  offset?: number;
  animatedOnly?: boolean;
  source?: StickerSource;
}

export interface StickerListParams {
  limit?: number;
  offset?: number;
  source?: StickerSource;
}

export interface StickerQueryParams {
  query?: string;
  source?: StickerSource;
  animatedOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface StickerQueryPageResult {
  items: StickerLibraryItem[];
  total: number;
  hasMore: boolean;
}

export interface StickerLibraryStats {
  count: number;
  totalBytes: number;
  animatedCount: number;
  bySource: Record<StickerSource, number>;
  maxCount: number;
  maxBytes: number;
}

export interface LibraryRow {
  id: string;
  sha256: string;
  wechat_md5: string | null;
  file_path: string;
  width: number;
  height: number;
  bytes: number;
  animated: number;
  source: StickerSource;
  source_chat: string | null;
  source_circle: string | null;
  tags_json: string;
  caption: string;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

export function sanitizeStickerTags(
  tags: readonly string[] | undefined,
  blockedTerms?: readonly string[],
): string[] {
  if (!tags || tags.length === 0) return [];
  const blocked = (blockedTerms ?? [])
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 2);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > MAX_TAG_LENGTH || SENSITIVE_TAG_RE.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (blocked.some((term) => lower === term || lower.includes(term))) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= MAX_TAGS_PER_STICKER) break;
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeStickerCaption(
  caption: string | undefined,
  blockedTerms?: readonly string[],
): string {
  if (!caption) return '';
  let text = caption
    .replace(/\s+/g, ' ')
    .replace(/wxid_[a-z0-9_-]+/gi, '')
    .replace(/\S+@chatroom/gi, '')
    .trim();
  for (const raw of blockedTerms ?? []) {
    const term = raw.trim();
    if (term.length >= 2) {
      text = text.replace(new RegExp(escapeRegex(term), 'gi'), '').trim();
    }
  }
  return text.replace(/^[:：\s]+/, '').replace(/\s+/g, ' ').slice(0, MAX_CAPTION_LENGTH).trim();
}

export function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function rowToLibraryItem(row: LibraryRow): StickerLibraryItem {
  return {
    id: row.id,
    sha256: row.sha256,
    wechatMd5: row.wechat_md5,
    filePath: row.file_path,
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    animated: row.animated !== 0,
    source: row.source,
    sourceChat: row.source_chat,
    sourceCircle: row.source_circle,
    tags: parseTagsJson(row.tags_json),
    caption: row.caption,
    useCount: row.use_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function scoreStickerItem(item: StickerLibraryItem, query: string, nowMs: number): number {
  const recencyBase = item.lastUsedAt ?? item.createdAt;
  const ageDays = Math.max(0, (nowMs - recencyBase) / 86_400_000);
  const recencyBoost = 2 / (1 + ageDays / 14);
  const useBoost = Math.min(6, Math.log1p(item.useCount) * 2);
  const lower = query.trim().toLowerCase();
  if (!lower) return Number((useBoost + recencyBoost).toFixed(4));
  const tokens = Array.from(new Set(lower.split(TOKEN_SPLIT_RE).filter((t) => t.length > 0)));
  const bigrams = new Set<string>();
  for (const run of lower.match(CJK_RUN_RE) ?? []) {
    for (let i = 0; i < run.length - 1; i++) bigrams.add(run.slice(i, i + 2));
  }
  const tagsLower = item.tags.map((t) => t.toLowerCase());
  const captionLower = item.caption.toLowerCase();
  let textScore = 0;
  for (const token of tokens) {
    if (tagsLower.some((t) => t === token)) textScore += 12;
    else if (tagsLower.some((t) => t.includes(token))) textScore += 6;
    if (captionLower.includes(token)) textScore += 4;
  }
  for (const bg of bigrams) {
    if (tagsLower.some((t) => t.includes(bg))) textScore += 3;
    if (captionLower.includes(bg)) textScore += 2;
  }
  return textScore <= 0 ? 0 : Number((textScore + useBoost + recencyBoost).toFixed(4));
}

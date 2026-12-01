import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeStickerGif } from './sticker-gif.js';
import type { GifEncoderFn } from './sticker-gif.js';
import {
  parseTagsJson,
  rowToWardrobeItem,
  sanitizeStickerCaption,
  sanitizeStickerTags,
  scoreStickerItem,
} from './sticker-wardrobe-query.js';
import type {
  StickerHarvestInput,
  StickerHarvestResult,
  StickerImportOptions,
  StickerListParams,
  StickerSearchHit,
  StickerSearchParams,
  StickerSource,
  StickerWardrobeItem,
  StickerWardrobeOptions,
  StickerWardrobeStats,
  WardrobeRow,
} from './sticker-wardrobe-query.js';

export { sanitizeStickerTags };
export type {
  StickerHarvestInput,
  StickerHarvestResult,
  StickerImportOptions,
  StickerListParams,
  StickerSearchHit,
  StickerSearchParams,
  StickerSource,
  StickerWardrobeItem,
  StickerWardrobeOptions,
  StickerWardrobeStats,
};

export const DEFAULT_WARDROBE_MAX_COUNT = 500;
export const DEFAULT_WARDROBE_MAX_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_FILE_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMPORT_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp']);

function readBoundedImportFile(filePath: string): Buffer {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('表情文件路径必须是本地绝对路径');
  }
  if (!ALLOWED_IMPORT_EXTS.has(extname(trimmed).toLowerCase())) {
    throw new Error('表情导入仅支持 .gif、.png、.jpg、.jpeg 或 .webp 格式');
  }
  const fd = openSync(trimmed, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_IMPORT_FILE_BYTES) {
      throw new Error('表情文件必须是普通文件且不超过 16 MiB');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw new Error('表情文件读取不完整');
      offset += n;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS sticker_wardrobe (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    wechat_md5 TEXT,
    file_path TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    animated INTEGER NOT NULL,
    source TEXT NOT NULL,
    source_chat TEXT,
    source_circle TEXT,
    tags_json TEXT NOT NULL,
    caption TEXT NOT NULL,
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sticker_wardrobe_lru
    ON sticker_wardrobe(COALESCE(last_used_at, created_at) ASC, updated_at ASC);
  CREATE INDEX IF NOT EXISTS idx_sticker_wardrobe_md5 ON sticker_wardrobe(wechat_md5);
`;

export class StickerWardrobe {
  readonly dbPath: string;
  readonly dir: string;
  readonly maxCount: number;
  readonly maxBytes: number;
  private readonly db: DatabaseSync;
  private readonly encoder?: GifEncoderFn;
  private readonly now: () => number;

  constructor(options?: StickerWardrobeOptions) {
    const defaultDir = join(homedir(), '.dsh', 'wxarc-listener', 'stickers');
    this.dir = options?.dir ?? (options?.dbPath ? dirname(options.dbPath) : defaultDir);
    this.dbPath = options?.dbPath ?? join(this.dir, 'wardrobe.sqlite');
    this.maxCount = Math.max(1, options?.maxCount ?? DEFAULT_WARDROBE_MAX_COUNT);
    this.maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_WARDROBE_MAX_BYTES);
    this.encoder = options?.encoder;
    this.now = options?.now ?? (() => Date.now());
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  async harvest(input: StickerHarvestInput): Promise<StickerHarvestResult> {
    if (input.preview === 'static') {
      return { ok: false, added: false, duplicate: false, skipped: 'static_preview' };
    }
    if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) {
      return { ok: false, added: false, duplicate: false, skipped: 'empty' };
    }
    let normalized;
    try {
      normalized = await normalizeStickerGif(
        { bytes: input.bytes, mime: input.mime },
        { encoder: this.encoder, signal: input.signal },
      );
    } catch {
      return { ok: false, added: false, duplicate: false, skipped: 'normalize_failed' };
    }
    const sha256 = createHash('sha256').update(normalized.bytes).digest('hex');
    const blocked = [...(input.blockedTerms ?? []), ...(input.sourceChat ? [input.sourceChat] : [])];
    const cleanTags = sanitizeStickerTags(input.tags, blocked);
    const cleanCaption = sanitizeStickerCaption(input.caption, blocked);
    const ts = this.now();
    const existing = this.db
      .prepare('SELECT * FROM sticker_wardrobe WHERE sha256 = ?')
      .get(sha256) as WardrobeRow | undefined;
    if (existing) {
      const merged = sanitizeStickerTags([...parseTagsJson(existing.tags_json), ...cleanTags], blocked);
      if (!existsSync(existing.file_path)) writeFileSync(existing.file_path, normalized.bytes);
      this.db
        .prepare('UPDATE sticker_wardrobe SET tags_json = ?, caption = ?, wechat_md5 = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), existing.caption || cleanCaption, existing.wechat_md5 ?? input.wechatMd5 ?? null, ts, existing.id);
      return { ok: true, added: false, duplicate: true, item: this.get(existing.id) ?? rowToWardrobeItem(existing) };
    }
    const id = sha256.slice(0, 16);
    const filePath = join(this.dir, `${sha256}.gif`);
    writeFileSync(filePath, normalized.bytes);
    this.db
      .prepare(
        `INSERT INTO sticker_wardrobe (
          id, sha256, wechat_md5, file_path, width, height, bytes, animated,
          source, source_chat, source_circle, tags_json, caption, use_count,
          last_used_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id, sha256, input.wechatMd5 ?? null, filePath, normalized.width, normalized.height,
        normalized.bytes.length, normalized.animated ? 1 : 0, input.source ?? 'harvest',
        input.sourceChat ?? null, input.sourceCircle ?? null, JSON.stringify(cleanTags),
        cleanCaption, ts, ts,
      );
    this.evictLru(sha256);
    return { ok: true, added: true, duplicate: false, item: this.get(id) ?? undefined };
  }

  async importFile(filePath: string, opts?: StickerImportOptions): Promise<StickerHarvestResult> {
    return this.harvest({ ...opts, bytes: readBoundedImportFile(filePath), source: opts?.source ?? 'manual' });
  }

  search(params?: StickerSearchParams): StickerSearchHit[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (params?.animatedOnly) clauses.push('animated = 1');
    if (params?.source) {
      clauses.push('source = ?');
      args.push(params.source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM sticker_wardrobe ${where}`).all(...args) as unknown as WardrobeRow[];
    const query = params?.query?.trim() ?? '';
    const limit = Math.max(1, Math.min(100, params?.limit ?? 20));
    const nowMs = this.now();
    const hits: StickerSearchHit[] = [];
    for (const row of rows) {
      const item = rowToWardrobeItem(row);
      const score = scoreStickerItem(item, query, nowMs);
      if (query && score <= 0) continue;
      hits.push({ ...item, score });
    }
    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return hits.slice(0, limit);
  }

  list(params?: StickerListParams): StickerWardrobeItem[] {
    const limit = Math.max(1, Math.min(200, params?.limit ?? 50));
    const offset = Math.max(0, params?.offset ?? 0);
    const rows = params?.source
      ? (this.db.prepare('SELECT * FROM sticker_wardrobe WHERE source = ? ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?').all(params.source, limit, offset) as unknown as WardrobeRow[])
      : (this.db.prepare('SELECT * FROM sticker_wardrobe ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?').all(limit, offset) as unknown as WardrobeRow[]);
    return rows.map(rowToWardrobeItem);
  }

  get(idOrSha256: string): StickerWardrobeItem | null {
    const row = this.db.prepare('SELECT * FROM sticker_wardrobe WHERE id = ? OR sha256 = ? LIMIT 1').get(idOrSha256, idOrSha256) as WardrobeRow | undefined;
    return row ? rowToWardrobeItem(row) : null;
  }

  recordUse(id: string): StickerWardrobeItem | null {
    const ts = this.now();
    const res = this.db.prepare('UPDATE sticker_wardrobe SET use_count = use_count + 1, last_used_at = ?, updated_at = ? WHERE id = ? OR sha256 = ?').run(ts, ts, id, id);
    return res.changes > 0 ? this.get(id) : null;
  }

  updateTags(id: string, patch: { tags?: string[]; caption?: string; blockedTerms?: string[] }): StickerWardrobeItem | null {
    const existing = this.get(id);
    if (!existing) return null;
    const blocked = [...(patch.blockedTerms ?? []), ...(existing.sourceChat ? [existing.sourceChat] : [])];
    const nextTags = patch.tags !== undefined ? sanitizeStickerTags(patch.tags, blocked) : existing.tags;
    const nextCaption = patch.caption !== undefined ? sanitizeStickerCaption(patch.caption, blocked) : existing.caption;
    this.db.prepare('UPDATE sticker_wardrobe SET tags_json = ?, caption = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextTags), nextCaption, this.now(), existing.id);
    return this.get(existing.id);
  }

  remove(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM sticker_wardrobe WHERE id = ?').run(existing.id);
    try {
      rmSync(existing.filePath, { force: true });
    } catch {}
    return true;
  }

  stats(): StickerWardrobeStats {
    const agg = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS total_bytes, COALESCE(SUM(animated), 0) AS animated_count FROM sticker_wardrobe').get() as { count: number; total_bytes: number; animated_count: number };
    const groups = this.db.prepare('SELECT source, COUNT(*) AS count FROM sticker_wardrobe GROUP BY source').all() as unknown as Array<{ source: StickerSource; count: number }>;
    const bySource: Record<StickerSource, number> = { harvest: 0, search: 0, manual: 0 };
    for (const g of groups) {
      if (g.source in bySource) bySource[g.source] = Number(g.count);
    }
    return {
      count: Number(agg.count),
      totalBytes: Number(agg.total_bytes),
      animatedCount: Number(agg.animated_count),
      bySource,
      maxCount: this.maxCount,
      maxBytes: this.maxBytes,
    };
  }

  private evictLru(protectSha256: string): void {
    const totals = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS total_bytes FROM sticker_wardrobe').get() as { count: number; total_bytes: number };
    let count = Number(totals.count);
    let totalBytes = Number(totals.total_bytes);
    if (count <= this.maxCount && totalBytes <= this.maxBytes) return;
    const candidates = this.db.prepare('SELECT id, file_path, bytes FROM sticker_wardrobe WHERE sha256 != ? ORDER BY COALESCE(last_used_at, created_at) ASC, updated_at ASC, created_at ASC').all(protectSha256) as unknown as Array<{ id: string; file_path: string; bytes: number }>;
    for (const row of candidates) {
      if (count <= this.maxCount && totalBytes <= this.maxBytes) break;
      this.db.prepare('DELETE FROM sticker_wardrobe WHERE id = ?').run(row.id);
      try {
        rmSync(row.file_path, { force: true });
      } catch {}
      count -= 1;
      totalBytes -= Number(row.bytes);
    }
  }
}

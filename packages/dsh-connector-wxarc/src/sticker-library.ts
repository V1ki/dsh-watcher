import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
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
  rowToLibraryItem,
  sanitizeStickerCaption,
  sanitizeStickerTags,
  scoreStickerItem,
} from './sticker-library-query.js';
import type {
  LibraryRow,
  StickerHarvestInput,
  StickerHarvestResult,
  StickerImportOptions,
  StickerLibraryItem,
  StickerLibraryOptions,
  StickerLibraryStats,
  StickerListParams,
  StickerQueryPageResult,
  StickerQueryParams,
  StickerSearchHit,
  StickerSearchParams,
  StickerSource,
} from './sticker-library-query.js';

export { sanitizeStickerTags };
export type {
  StickerHarvestInput,
  StickerHarvestResult,
  StickerImportOptions,
  StickerLibraryItem,
  StickerLibraryOptions,
  StickerLibraryStats,
  StickerListParams,
  StickerQueryPageResult,
  StickerQueryParams,
  StickerSearchHit,
  StickerSearchParams,
  StickerSource,
};

export const DEFAULT_LIBRARY_MAX_COUNT = 500;
export const DEFAULT_LIBRARY_MAX_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_FILE_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMPORT_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp']);
const LEGACY_DB_FILENAME = 'wardrobe.sqlite';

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

function migrateLegacySqliteFile(dir: string, targetDbPath: string): void {
  if (existsSync(targetDbPath)) {
    return;
  }
  const legacyPath = join(dir, LEGACY_DB_FILENAME);
  if (legacyPath === targetDbPath || !existsSync(legacyPath)) {
    return;
  }
  renameSync(legacyPath, targetDbPath);
  for (const suffix of ['-wal', '-shm']) {
    const legacySidecar = `${legacyPath}${suffix}`;
    const targetSidecar = `${targetDbPath}${suffix}`;
    if (existsSync(legacySidecar) && !existsSync(targetSidecar)) {
      renameSync(legacySidecar, targetSidecar);
    }
  }
}

function migrateLegacyTable(db: DatabaseSync): void {
  const hasLegacy = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sticker_wardrobe'")
      .get(),
  );
  if (!hasLegacy) {
    return;
  }
  const hasLibrary = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sticker_library'")
      .get(),
  );
  if (!hasLibrary) {
    db.exec(`
      ALTER TABLE sticker_wardrobe RENAME TO sticker_library;
      DROP INDEX IF EXISTS idx_sticker_wardrobe_lru;
      DROP INDEX IF EXISTS idx_sticker_wardrobe_md5;
    `);
    return;
  }
  db.exec(`
    INSERT OR IGNORE INTO sticker_library (
      id, sha256, wechat_md5, file_path, width, height, bytes, animated,
      source, source_chat, source_circle, tags_json, caption, use_count,
      last_used_at, created_at, updated_at
    )
    SELECT
      id, sha256, wechat_md5, file_path, width, height, bytes, animated,
      source, source_chat, source_circle, tags_json, caption, use_count,
      last_used_at, created_at, updated_at
    FROM sticker_wardrobe;
    DROP TABLE sticker_wardrobe;
    DROP INDEX IF EXISTS idx_sticker_wardrobe_lru;
    DROP INDEX IF EXISTS idx_sticker_wardrobe_md5;
  `);
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS sticker_library (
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
  CREATE INDEX IF NOT EXISTS idx_sticker_library_lru
    ON sticker_library(COALESCE(last_used_at, created_at) ASC, updated_at ASC);
  CREATE INDEX IF NOT EXISTS idx_sticker_library_md5 ON sticker_library(wechat_md5);
`;

export class StickerLibrary {
  readonly dbPath: string;
  readonly dir: string;
  readonly maxCount: number;
  readonly maxBytes: number;
  private readonly db: DatabaseSync;
  private readonly encoder?: GifEncoderFn;
  private readonly now: () => number;

  constructor(options?: StickerLibraryOptions) {
    const defaultDir = join(homedir(), '.dsh', 'wxarc-listener', 'stickers');
    this.dir = options?.dir ?? (options?.dbPath ? dirname(options.dbPath) : defaultDir);
    this.dbPath = options?.dbPath ?? join(this.dir, 'library.sqlite');
    this.maxCount = Math.max(1, options?.maxCount ?? DEFAULT_LIBRARY_MAX_COUNT);
    this.maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_LIBRARY_MAX_BYTES);
    this.encoder = options?.encoder;
    this.now = options?.now ?? (() => Date.now());
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(dirname(this.dbPath), { recursive: true });
    if (!options?.dbPath) {
      migrateLegacySqliteFile(this.dir, this.dbPath);
    }
    this.db = new DatabaseSync(this.dbPath);
    migrateLegacyTable(this.db);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  async harvest(input: StickerHarvestInput): Promise<StickerHarvestResult> {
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
    const wechatMd5 =
      typeof input.wechatMd5 === 'string' && input.wechatMd5.trim()
        ? input.wechatMd5.trim().toLowerCase()
        : null;
    const blocked = [...(input.blockedTerms ?? []), ...(input.sourceChat ? [input.sourceChat] : [])];
    const cleanTags = sanitizeStickerTags(input.tags, blocked);
    const cleanCaption = sanitizeStickerCaption(input.caption, blocked);
    const ts = this.now();
    const existing = this.db
      .prepare('SELECT * FROM sticker_library WHERE sha256 = ?')
      .get(sha256) as LibraryRow | undefined;
    if (existing) {
      const merged = sanitizeStickerTags([...parseTagsJson(existing.tags_json), ...cleanTags], blocked);
      if (!existsSync(existing.file_path)) writeFileSync(existing.file_path, normalized.bytes);
      this.db
        .prepare('UPDATE sticker_library SET tags_json = ?, caption = ?, wechat_md5 = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), existing.caption || cleanCaption, existing.wechat_md5 ?? wechatMd5, ts, existing.id);
      return { ok: true, added: false, duplicate: true, item: this.get(existing.id) ?? rowToLibraryItem(existing) };
    }
    if (wechatMd5) {
      const existingByMd5 = this.db
        .prepare('SELECT * FROM sticker_library WHERE wechat_md5 = ? LIMIT 1')
        .get(wechatMd5) as LibraryRow | undefined;
      if (existingByMd5) {
        const merged = sanitizeStickerTags([...parseTagsJson(existingByMd5.tags_json), ...cleanTags], blocked);
        if (existingByMd5.animated === 0 && normalized.animated) {
          const nextPath = join(this.dir, `${sha256}.gif`);
          writeFileSync(nextPath, normalized.bytes);
          this.db
            .prepare(
              'UPDATE sticker_library SET sha256 = ?, file_path = ?, width = ?, height = ?, bytes = ?, animated = 1, tags_json = ?, caption = ?, updated_at = ? WHERE id = ?',
            )
            .run(
              sha256,
              nextPath,
              normalized.width,
              normalized.height,
              normalized.bytes.length,
              JSON.stringify(merged),
              existingByMd5.caption || cleanCaption,
              ts,
              existingByMd5.id,
            );
          if (existingByMd5.file_path !== nextPath) {
            try {
              rmSync(existingByMd5.file_path, { force: true });
            } catch {}
          }
          this.evictLru(sha256);
          return {
            ok: true,
            added: false,
            duplicate: true,
            upgraded: true,
            item: this.get(existingByMd5.id) ?? undefined,
          };
        }
        this.db
          .prepare('UPDATE sticker_library SET tags_json = ?, caption = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(merged), existingByMd5.caption || cleanCaption, ts, existingByMd5.id);
        return { ok: true, added: false, duplicate: true, item: this.get(existingByMd5.id) ?? rowToLibraryItem(existingByMd5) };
      }
    }
    const id = sha256.slice(0, 16);
    const filePath = join(this.dir, `${sha256}.gif`);
    writeFileSync(filePath, normalized.bytes);
    this.db
      .prepare(
        `INSERT INTO sticker_library (
          id, sha256, wechat_md5, file_path, width, height, bytes, animated,
          source, source_chat, source_circle, tags_json, caption, use_count,
          last_used_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id, sha256, wechatMd5, filePath, normalized.width, normalized.height,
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
    const rows = this.db.prepare(`SELECT * FROM sticker_library ${where}`).all(...args) as unknown as LibraryRow[];
    const query = params?.query?.trim() ?? '';
    const limit = Math.max(1, Math.min(100, params?.limit ?? 20));
    const offset = Math.max(0, params?.offset ?? 0);
    const nowMs = this.now();
    const hits: StickerSearchHit[] = [];
    for (const row of rows) {
      const item = rowToLibraryItem(row);
      const score = scoreStickerItem(item, query, nowMs);
      if (query && score <= 0) continue;
      hits.push({ ...item, score });
    }
    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return hits.slice(offset, offset + limit);
  }

  list(params?: StickerListParams): StickerLibraryItem[] {
    const limit = Math.max(1, Math.min(200, params?.limit ?? 50));
    const offset = Math.max(0, params?.offset ?? 0);
    const rows = params?.source
      ? (this.db.prepare('SELECT * FROM sticker_library WHERE source = ? ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?').all(params.source, limit, offset) as unknown as LibraryRow[])
      : (this.db.prepare('SELECT * FROM sticker_library ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?').all(limit, offset) as unknown as LibraryRow[]);
    return rows.map(rowToLibraryItem);
  }

  listUntagged(limit = 10): StickerLibraryItem[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT * FROM sticker_library WHERE TRIM(caption) = '' OR tags_json = '[]' OR TRIM(tags_json) = '' ORDER BY updated_at DESC, created_at DESC LIMIT ?",
      )
      .all(safeLimit) as unknown as LibraryRow[];
    return rows.map(rowToLibraryItem);
  }

  queryPage(params?: StickerQueryParams): StickerQueryPageResult {
    const limit = Math.max(1, Math.min(100, Math.floor(params?.limit ?? 24)));
    const offset = Math.max(0, Math.floor(params?.offset ?? 0));
    const query = params?.query?.trim() ?? '';
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (params?.animatedOnly) clauses.push('animated = 1');
    if (params?.source) {
      clauses.push('source = ?');
      args.push(params.source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    if (query) {
      const rows = this.db.prepare(`SELECT * FROM sticker_library ${where}`).all(...args) as unknown as LibraryRow[];
      const nowMs = this.now();
      const hits: StickerSearchHit[] = [];
      for (const row of rows) {
        const item = rowToLibraryItem(row);
        const score = scoreStickerItem(item, query, nowMs);
        if (score <= 0) continue;
        hits.push({ ...item, score });
      }
      hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
      const slice = hits.slice(offset, offset + limit);
      return {
        items: slice,
        total: hits.length,
        hasMore: offset + slice.length < hits.length,
      };
    }
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM sticker_library ${where}`)
      .get(...args) as { count: number };
    const total = Number(countRow.count);
    const rows = this.db
      .prepare(`SELECT * FROM sticker_library ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as LibraryRow[];
    const items = rows.map(rowToLibraryItem);
    return {
      items,
      total,
      hasMore: offset + items.length < total,
    };
  }

  get(idOrSha256: string): StickerLibraryItem | null {
    const row = this.db.prepare('SELECT * FROM sticker_library WHERE id = ? OR sha256 = ? LIMIT 1').get(idOrSha256, idOrSha256) as LibraryRow | undefined;
    return row ? rowToLibraryItem(row) : null;
  }

  recordUse(id: string): StickerLibraryItem | null {
    const ts = this.now();
    const res = this.db.prepare('UPDATE sticker_library SET use_count = use_count + 1, last_used_at = ?, updated_at = ? WHERE id = ? OR sha256 = ?').run(ts, ts, id, id);
    return res.changes > 0 ? this.get(id) : null;
  }

  updateTags(id: string, patch: { tags?: string[]; caption?: string; blockedTerms?: string[] }): StickerLibraryItem | null {
    const existing = this.get(id);
    if (!existing) return null;
    const blocked = [...(patch.blockedTerms ?? []), ...(existing.sourceChat ? [existing.sourceChat] : [])];
    const nextTags = patch.tags !== undefined ? sanitizeStickerTags(patch.tags, blocked) : existing.tags;
    const nextCaption = patch.caption !== undefined ? sanitizeStickerCaption(patch.caption, blocked) : existing.caption;
    this.db.prepare('UPDATE sticker_library SET tags_json = ?, caption = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextTags), nextCaption, this.now(), existing.id);
    return this.get(existing.id);
  }

  remove(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM sticker_library WHERE id = ?').run(existing.id);
    try {
      rmSync(existing.filePath, { force: true });
    } catch {}
    return true;
  }

  stats(): StickerLibraryStats {
    const agg = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS total_bytes, COALESCE(SUM(animated), 0) AS animated_count FROM sticker_library').get() as { count: number; total_bytes: number; animated_count: number };
    const groups = this.db.prepare('SELECT source, COUNT(*) AS count FROM sticker_library GROUP BY source').all() as unknown as Array<{ source: StickerSource; count: number }>;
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
    const totals = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS total_bytes FROM sticker_library').get() as { count: number; total_bytes: number };
    let count = Number(totals.count);
    let totalBytes = Number(totals.total_bytes);
    if (count <= this.maxCount && totalBytes <= this.maxBytes) return;
    const candidates = this.db.prepare('SELECT id, file_path, bytes FROM sticker_library WHERE sha256 != ? ORDER BY COALESCE(last_used_at, created_at) ASC, updated_at ASC, created_at ASC').all(protectSha256) as unknown as Array<{ id: string; file_path: string; bytes: number }>;
    for (const row of candidates) {
      if (count <= this.maxCount && totalBytes <= this.maxBytes) break;
      this.db.prepare('DELETE FROM sticker_library WHERE id = ?').run(row.id);
      try {
        rmSync(row.file_path, { force: true });
      } catch {}
      count -= 1;
      totalBytes -= Number(row.bytes);
    }
  }
}

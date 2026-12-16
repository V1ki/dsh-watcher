import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { WatcherDb as WatcherDbContract } from './contracts.js';

export const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql');

export interface HubDbOptions {
  stateDir?: string;
  homeDir?: string;
  inMemory?: boolean;
  acquireLease?: boolean;
  leaseName?: string;
  holderId?: string;
}

export type WatcherDbOptions = HubDbOptions;

export class WatcherLeaseError extends Error {
  readonly code = 'WATCHER_LEASE_HELD';
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'WatcherLeaseError';
    this.cause = cause;
  }
}

export const HubLeaseError = WatcherLeaseError;

export function expandHome(dir?: string, homeDir?: string): string {
  const baseHome = homeDir ?? os.homedir();
  if (!dir) return resolveStateDir(undefined, baseHome);
  if (dir === '~') return baseHome;
  return dir.startsWith('~/') ? path.join(baseHome, dir.slice(2)) : path.resolve(dir);
}

export function resolveStateDir(stateDir?: string, homeDir?: string): string {
  const baseHome = homeDir ?? os.homedir();
  if (typeof stateDir === 'string' && stateDir.trim()) {
    const trimmed = stateDir.trim();
    if (trimmed === '~') return baseHome;
    return trimmed.startsWith('~/') ? path.join(baseHome, trimmed.slice(2)) : path.resolve(trimmed);
  }
  const hubDir = path.join(baseHome, '.dsh', 'storages', 'hub');
  const watcherDir = path.join(baseHome, '.dsh', 'storages', 'watcher');
  if (!fs.existsSync(path.join(hubDir, 'state.sqlite')) && fs.existsSync(path.join(watcherDir, 'state.sqlite'))) {
    return watcherDir;
  }
  return hubDir;
}

function chmodSafe(filePath: string, mode: number): void {
  try {
    if (fs.existsSync(filePath)) fs.chmodSync(filePath, mode);
  } catch {
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

const MEMO_EXTRA_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'plan_id', ddl: 'plan_id TEXT' },
  { name: 'occurrence_seq', ddl: 'occurrence_seq INTEGER' },
  { name: 'plan_revision', ddl: 'plan_revision INTEGER' },
  { name: 'time_mode', ddl: "time_mode TEXT NOT NULL DEFAULT 'window'" },
  { name: 'target_at', ddl: 'target_at TEXT' },
  { name: 'attempt_count', ddl: 'attempt_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'delivery_status', ddl: 'delivery_status TEXT' },
  { name: 'wechat_job_id', ddl: 'wechat_job_id INTEGER' },
  { name: 'reason_code', ddl: 'reason_code TEXT' },
];

const MEMO_TIMESTAMP_COLUMNS = [
  'window_start',
  'window_end',
  'random_fire_at',
  'target_at',
  'expires_at',
  'next_check_at',
  'last_checked_at',
] as const;

const CANONICAL_UTC_GLOB =
  '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z';

type MemoTimestampRow = {
  id: string;
} & Record<(typeof MEMO_TIMESTAMP_COLUMNS)[number], string | null>;

function normalizeIsoTimestampToUtc(value: string | null): string | null {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return value;
  const canonical = new Date(ms).toISOString();
  return canonical === value ? value : canonical;
}

export class HubDb implements WatcherDbContract {
  readonly db: DatabaseSync;
  readonly stateDir: string;
  readonly inMemory: boolean;
  readonly holderId: string;
  readonly leaseName: string;
  leaseAcquired: boolean;
  private leaseDb: DatabaseSync | null;
  private txDepth: number;
  private closed: boolean;

  constructor(options: HubDbOptions = {}) {
    const {
      stateDir,
      homeDir,
      inMemory = false,
      acquireLease = !inMemory,
      leaseName = 'watcher-primary',
      holderId = `hub-${process.pid}-${randomUUID().slice(0, 8)}`,
    } = options;

    this.inMemory = Boolean(inMemory);
    this.stateDir = this.inMemory ? ':memory:' : resolveStateDir(stateDir, homeDir);
    this.leaseName = leaseName;
    this.holderId = holderId;
    this.leaseDb = null;
    this.leaseAcquired = false;
    this.txDepth = 0;
    this.closed = false;

    const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');

    if (this.inMemory) {
      this.db = new DatabaseSync(':memory:');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.ensureMemoColumns();
      const demoted = this.deduplicateActivePlanMemos();
      this.db.exec(schemaSql);
      this.runStartupMigrations(demoted);
      this.upsertLeaseRow();
      return;
    }

    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    chmodSafe(this.stateDir, 0o700);

    const leasePath = path.join(this.stateDir, 'automation-owner.sqlite');
    const statePath = path.join(this.stateDir, 'state.sqlite');

    if (acquireLease) {
      this.acquireExclusiveLease(leasePath);
    }

    try {
      this.db = new DatabaseSync(statePath);
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.ensureMemoColumns();
      const demoted = this.deduplicateActivePlanMemos();
      this.db.exec(schemaSql);
      this.runStartupMigrations(demoted);
      chmodSafe(statePath, 0o600);
      chmodSafe(leasePath, 0o600);
      if (this.leaseAcquired) {
        this.upsertLeaseRow();
      }
    } catch (err) {
      this.releaseExclusiveLease();
      throw err;
    }
  }

  private ensureMemoColumns(): void {
    const tableExists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memos'")
      .get();
    if (!tableExists) return;
    const existing = new Set(
      (this.db.prepare('PRAGMA table_info(memos)').all() as Array<{ name: string }>).map((col) => col.name),
    );
    for (const col of MEMO_EXTRA_COLUMNS) {
      if (!existing.has(col.name)) {
        this.db.exec(`ALTER TABLE memos ADD COLUMN ${col.ddl};`);
      }
    }
  }

  private deduplicateActivePlanMemos(): number {
    const tableExists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memos'")
      .get();
    if (!tableExists) return 0;
    const dupPlans = this.db
      .prepare(
        `SELECT plan_id
         FROM memos
         WHERE plan_id IS NOT NULL AND status = 'active'
         GROUP BY plan_id
         HAVING COUNT(*) > 1`,
      )
      .all() as Array<{ plan_id: string }>;
    if (dupPlans.length === 0) return 0;

    const now = new Date().toISOString();
    const selectActive = this.db.prepare(
      `SELECT id
       FROM memos
       WHERE plan_id = ? AND status = 'active'
       ORDER BY COALESCE(occurrence_seq, -1) DESC, updated_at DESC, created_at DESC, id DESC`,
    );
    const demoteStmt = this.db.prepare(
      `UPDATE memos
       SET status = 'torn',
           reason_code = COALESCE(reason_code, 'deduped_active_plan_occurrence'),
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );

    let demoted = 0;
    this.transaction(() => {
      for (const { plan_id: planId } of dupPlans) {
        const rows = selectActive.all(planId) as Array<{ id: string }>;
        for (let i = 1; i < rows.length; i += 1) {
          const res = demoteStmt.run(now, rows[i].id);
          demoted += Number(res.changes ?? 0);
        }
      }
    });
    return demoted;
  }

  private runStartupMigrations(demotedActiveDuplicates = 0): void {
    this.ensureMemoColumns();
    const extraDemoted = this.deduplicateActivePlanMemos();
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_memos_plan_occ
       ON memos (plan_id, occurrence_seq)
       WHERE plan_id IS NOT NULL AND occurrence_seq IS NOT NULL;`,
    );
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_memos_one_active_per_plan
       ON memos (plan_id)
       WHERE plan_id IS NOT NULL AND status = 'active';`,
    );
    if (demotedActiveDuplicates + extraDemoted > 0) {
      this.setMeta('memos_active_plan_deduped_at', new Date().toISOString());
    }
    this.normalizeMemoTimestampsToUtc();
    this.normalizeBudgetTimestampsToUtc();
  }

  private normalizeMemoTimestampsToUtc(): void {
    const rows = this.db
      .prepare(
        `SELECT id, window_start, window_end, random_fire_at, target_at, expires_at, next_check_at, last_checked_at
         FROM memos
         WHERE (window_start IS NOT NULL AND window_start NOT GLOB ?)
            OR (window_end IS NOT NULL AND window_end NOT GLOB ?)
            OR (random_fire_at IS NOT NULL AND random_fire_at NOT GLOB ?)
            OR (target_at IS NOT NULL AND target_at NOT GLOB ?)
            OR (expires_at IS NOT NULL AND expires_at NOT GLOB ?)
            OR (next_check_at IS NOT NULL AND next_check_at NOT GLOB ?)
            OR (last_checked_at IS NOT NULL AND last_checked_at NOT GLOB ?)`,
      )
      .all(
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
        CANONICAL_UTC_GLOB,
      ) as unknown as MemoTimestampRow[];
    if (rows.length === 0) return;

    const updateStmt = this.db.prepare(
      `UPDATE memos
       SET window_start = ?,
           window_end = ?,
           random_fire_at = ?,
           target_at = ?,
           expires_at = ?,
           next_check_at = ?,
           last_checked_at = ?
       WHERE id = ?`,
    );

    let updatedCount = 0;
    this.transaction(() => {
      for (const row of rows) {
        const nextValues = MEMO_TIMESTAMP_COLUMNS.map((col) => normalizeIsoTimestampToUtc(row[col]));
        const changed = MEMO_TIMESTAMP_COLUMNS.some((col, idx) => nextValues[idx] !== row[col]);
        if (!changed) continue;
        updateStmt.run(
          nextValues[0],
          nextValues[1],
          nextValues[2],
          nextValues[3],
          nextValues[4],
          nextValues[5],
          nextValues[6],
          row.id,
        );
        updatedCount += 1;
      }
      if (updatedCount > 0) {
        this.setMeta('memos_utc_normalized_at', new Date().toISOString());
      }
    });
  }

  private normalizeBudgetTimestampsToUtc(): void {
    const tableExists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proactive_budget'")
      .get();
    if (!tableExists) return;
    const rows = this.db
      .prepare(
        `SELECT id, sent_at
         FROM proactive_budget
         WHERE sent_at IS NOT NULL AND sent_at NOT GLOB ?`,
      )
      .all(CANONICAL_UTC_GLOB) as Array<{ id: number; sent_at: string }>;
    if (rows.length === 0) return;

    const updateStmt = this.db.prepare('UPDATE proactive_budget SET sent_at = ? WHERE id = ?');
    let updatedCount = 0;
    this.transaction(() => {
      for (const row of rows) {
        const normalized = normalizeIsoTimestampToUtc(row.sent_at);
        if (!normalized || normalized === row.sent_at) continue;
        updateStmt.run(normalized, row.id);
        updatedCount += 1;
      }
      if (updatedCount > 0) {
        this.setMeta('proactive_budget_utc_normalized_at', new Date().toISOString());
      }
    });
  }

  private acquireExclusiveLease(leasePath: string): void {
    const leaseDb = new DatabaseSync(leasePath);
    try {
      leaseDb.exec('PRAGMA busy_timeout = 0;');
      leaseDb.exec('PRAGMA locking_mode = EXCLUSIVE;');
      leaseDb.exec('BEGIN EXCLUSIVE;');
      this.leaseDb = leaseDb;
      this.leaseAcquired = true;
    } catch (err) {
      try {
        leaseDb.close();
      } catch {
      }
      throw new WatcherLeaseError(
        `Failed to acquire exclusive hub lease at ${leasePath}: ${formatErrorMessage(err)}`,
        err,
      );
    }
  }

  private releaseExclusiveLease(): void {
    if (!this.leaseDb) return;
    try {
      this.leaseDb.exec('ROLLBACK;');
    } catch {
    }
    try {
      this.leaseDb.close();
    } catch {
    }
    this.leaseDb = null;
    this.leaseAcquired = false;
  }

  private upsertLeaseRow(): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO owner_lease (lease_name, holder_pid, holder_id, acquired_at, heartbeat_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(lease_name) DO UPDATE SET
           holder_pid = excluded.holder_pid,
           holder_id = excluded.holder_id,
           acquired_at = excluded.acquired_at,
           heartbeat_at = excluded.heartbeat_at`,
      )
      .run(this.leaseName, process.pid, this.holderId, now, now);
  }

  touchLeaseHeartbeat(): void {
    if (this.closed) return;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE owner_lease SET heartbeat_at = ? WHERE lease_name = ? AND holder_id = ?')
      .run(now, this.leaseName, this.holderId);
  }

  transaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('HubDb is closed');
    const isNested = this.txDepth > 0;
    const sp = isNested ? `sp_${this.txDepth}` : null;
    this.db.exec(isNested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      this.db.exec(isNested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
      return result;
    } catch (err) {
      this.txDepth -= 1;
      try {
        this.db.exec(isNested ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}` : 'ROLLBACK');
      } catch {
      }
      throw err;
    }
  }

  getMeta(key: string, fallback?: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM runtime_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : fallback;
  }

  setMeta(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runtime_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(value), now);
  }

  listTables(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      this.releaseExclusiveLease();
    }
  }
}

export const WatcherDb = HubDb;
export type WatcherDb = HubDb;

export function openHubDb(options: HubDbOptions = {}): HubDb {
  return new HubDb(options);
}

export const openWatcherDb = openHubDb;

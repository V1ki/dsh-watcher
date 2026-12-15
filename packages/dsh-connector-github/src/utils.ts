import type { DatabaseSync } from 'node:sqlite';
import type { WatcherDb } from '@local/dsh-hub/contracts';

export type SqliteDbHandle = WatcherDb | DatabaseSync | null | undefined;

export function resolveSqlite(db: SqliteDbHandle): DatabaseSync | null {
  if (!db) return null;
  if ('prepare' in db && typeof db.prepare === 'function') return db;
  if ('db' in db && db.db && typeof db.db.prepare === 'function') return db.db;
  return null;
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

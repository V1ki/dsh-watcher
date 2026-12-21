import type { DatabaseSync } from 'node:sqlite';
import type { WatcherDb } from '@local/dsh-hub/contracts';
import type { IssueSnapshotState, RepoIssueSnapshotEntry } from './poller.js';

export const GITHUB_API = 'https://api.github.com';
export const REPO_ISSUES_CURSOR_PREFIX = 'state:repo_issues:';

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

export function buildGitHubApiHeaders(
  token: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-connector-github/0.1.0',
    ...extra,
  };
}

export function normalizeRepoName(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
    throw new Error(`invalid_repo_format:${trimmed}`);
  }
  return `${parts[0].trim()}/${parts[1].trim()}`;
}

export function parseIssueSnapshotState(entry: unknown): IssueSnapshotState | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const e = entry as Record<string, unknown>;
  return {
    updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : null,
    title: typeof e.title === 'string' ? e.title : '',
    state: typeof e.state === 'string' ? e.state : '',
    draft: Boolean(e.draft),
    labels: Array.isArray(e.labels) ? e.labels.map(String) : [],
    bodyHash: typeof e.bodyHash === 'string' ? e.bodyHash : '',
    commentsCount:
      typeof e.commentsCount === 'number' && Number.isFinite(e.commentsCount)
        ? e.commentsCount
        : 0,
    ...(typeof e.lastCommentSyncAt === 'string' ? { lastCommentSyncAt: e.lastCommentSyncAt } : {}),
    ...(typeof e.lastReviewSyncAt === 'string' ? { lastReviewSyncAt: e.lastReviewSyncAt } : {}),
    ...(typeof e.isPr === 'boolean' ? { isPr: e.isPr } : {}),
    ...(typeof e.author === 'string' && e.author ? { author: e.author } : {}),
    ...(typeof e.url === 'string' && e.url ? { url: e.url } : {}),
    ...(typeof e.bodySnippet === 'string' && e.bodySnippet ? { bodySnippet: e.bodySnippet } : {}),
    ...(e.merged === true ? { merged: true } : {}),
  };
}

export function parseRepoIssueSnapshots(
  repo: string,
  rawVal: Record<string, unknown>,
): RepoIssueSnapshotEntry[] {
  const results: RepoIssueSnapshotEntry[] = [];
  const isPrivate = typeof rawVal.isPrivate === 'boolean' ? rawVal.isPrivate : undefined;
  const rawItems =
    rawVal.items && typeof rawVal.items === 'object' && !Array.isArray(rawVal.items)
      ? (rawVal.items as Record<string, unknown>)
      : {};
  for (const [key, entry] of Object.entries(rawItems)) {
    const number = Number(key);
    if (!Number.isInteger(number) || number <= 0) continue;
    const snapshot = parseIssueSnapshotState(entry);
    if (!snapshot) continue;
    results.push({ repo, number, isPrivate, snapshot });
  }
  return results;
}

export function readRepoIssueSnapshotsFromSqlite(
  sqlite: DatabaseSync,
  sourceId = 'github',
): RepoIssueSnapshotEntry[] {
  const results: RepoIssueSnapshotEntry[] = [];
  try {
    const rows = sqlite
      .prepare(
        `SELECT cursor_key, cursor_value
         FROM source_cursors
         WHERE source_id = ? AND cursor_key LIKE 'state:repo_issues:%'`,
      )
      .all(sourceId) as Array<{ cursor_key: string; cursor_value: string }>;
    for (const row of rows) {
      const repo = row.cursor_key.slice(REPO_ISSUES_CURSOR_PREFIX.length).trim();
      if (!repo) continue;
      const val = safeJsonParse<Record<string, unknown>>(row.cursor_value, {});
      results.push(...parseRepoIssueSnapshots(repo, val));
    }
  } catch {
  }
  return results;
}

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'trae_pm.sqlite');

let db;

export function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS usage_records (
      session_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      credits REAL DEFAULT 0,
      source TEXT,
      payload TEXT,
      synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_records(created_at);
    CREATE TABLE IF NOT EXISTS usage_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collected_at TEXT,
      lookback_days INTEGER,
      total_credits REAL,
      record_count INTEGER,
      payload TEXT
    );
    CREATE TABLE IF NOT EXISTS session_projects (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      source TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_projects_project ON session_projects(project_id);
    CREATE TABLE IF NOT EXISTS session_info (
      session_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      session_type TEXT,
      is_pinned INTEGER DEFAULT 0,
      source TEXT,
      synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_info_project ON session_info(project_id);
    CREATE TABLE IF NOT EXISTS project_info (
      project_id TEXT PRIMARY KEY,
      name TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived INTEGER DEFAULT 0,
      source TEXT,
      synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS turn_sessions (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      created_at TEXT,
      source TEXT,
      synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_turn_sessions_session ON turn_sessions(session_id);
  `);
  return db;
}

export function getKv(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setKv(key, value) {
  getDb()
    .prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(value), new Date().toISOString());
}

export function replaceUsageRecords(records) {
  const database = getDb();
  const now = new Date().toISOString();
  const insert = database.prepare(`
    INSERT INTO usage_records (session_id, title, created_at, credits, source, payload, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      title = excluded.title,
      created_at = excluded.created_at,
      credits = excluded.credits,
      source = excluded.source,
      payload = excluded.payload,
      synced_at = excluded.synced_at
  `);
  database.exec('BEGIN');
  try {
    for (const record of records) {
      insert.run(
        record.sessionId,
        record.title ?? '',
        record.createdAt ?? null,
        Number(record.credits) || 0,
        record.source ?? 'api',
        record.payload ? JSON.stringify(record.payload) : null,
        now
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function listUsageRecords() {
  return getDb()
    .prepare('SELECT session_id, title, created_at, credits, source, payload, synced_at FROM usage_records ORDER BY created_at DESC')
    .all()
    .map((row) => ({
      sessionId: row.session_id,
      title: row.title,
      createdAt: row.created_at,
      credits: row.credits,
      source: row.source,
      payload: row.payload ? safeJson(row.payload) : null,
      syncedAt: row.synced_at
    }));
}

export function saveSnapshot({ collectedAt, lookbackDays, totalCredits, recordCount, payload }) {
  getDb()
    .prepare('INSERT INTO usage_snapshots (collected_at, lookback_days, total_credits, record_count, payload) VALUES (?, ?, ?, ?, ?)')
    .run(collectedAt, lookbackDays, totalCredits, recordCount, JSON.stringify(payload ?? null));
}

export function latestSnapshot() {
  const row = getDb().prepare('SELECT * FROM usage_snapshots ORDER BY id DESC LIMIT 1').get();
  if (!row) return null;
  return {
    collectedAt: row.collected_at,
    lookbackDays: row.lookback_days,
    totalCredits: row.total_credits,
    recordCount: row.record_count,
    payload: row.payload ? safeJson(row.payload) : null
  };
}

export function upsertSessionProjects(mappings) {
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO session_projects (session_id, project_id, source, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project_id = excluded.project_id,
      source = excluded.source,
      updated_at = excluded.updated_at
  `);
  const now = new Date().toISOString();
  database.exec('BEGIN');
  try {
    for (const item of mappings) {
      stmt.run(item.sessionId, item.projectId, item.source ?? 'logs', now);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function getSessionProjectMap() {
  const map = new Map();
  for (const row of getDb().prepare('SELECT session_id, project_id FROM session_projects').all()) {
    map.set(row.session_id, row.project_id);
  }
  return map;
}

export function getSessionProjectCount() {
  return getDb().prepare('SELECT COUNT(*) c FROM session_projects').get().c;
}

export function upsertSessionInfo(items) {
  if (!items.length) return;
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO session_info (session_id, project_id, title, created_at, updated_at, session_type, is_pinned, source, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project_id = COALESCE(excluded.project_id, session_info.project_id),
      title = COALESCE(NULLIF(excluded.title, ''), session_info.title),
      created_at = COALESCE(session_info.created_at, excluded.created_at),
      updated_at = CASE
        WHEN excluded.updated_at IS NULL THEN session_info.updated_at
        WHEN session_info.updated_at IS NULL THEN excluded.updated_at
        WHEN excluded.updated_at > session_info.updated_at THEN excluded.updated_at
        ELSE session_info.updated_at
      END,
      session_type = COALESCE(excluded.session_type, session_info.session_type),
      is_pinned = MAX(session_info.is_pinned, excluded.is_pinned),
      source = excluded.source,
      synced_at = excluded.synced_at
  `);
  const now = new Date().toISOString();
  database.exec('BEGIN');
  try {
    for (const item of items) {
      stmt.run(
        item.sessionId,
        item.projectId ?? null,
        item.title ?? '',
        item.createdAt ?? null,
        item.updatedAt ?? null,
        item.sessionType ?? null,
        item.isPinned ? 1 : 0,
        item.source ?? 'logs',
        now
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function listSessionInfo() {
  return getDb()
    .prepare('SELECT * FROM session_info ORDER BY updated_at DESC')
    .all()
    .map((row) => ({
      sessionId: row.session_id,
      projectId: row.project_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sessionType: row.session_type,
      isPinned: Boolean(row.is_pinned),
      source: row.source
    }));
}

export function upsertProjectInfo(items) {
  if (!items.length) return;
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO project_info (project_id, name, created_at, updated_at, archived, source, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      name = COALESCE(NULLIF(excluded.name, ''), project_info.name),
      created_at = COALESCE(project_info.created_at, excluded.created_at),
      updated_at = CASE
        WHEN excluded.updated_at IS NULL THEN project_info.updated_at
        WHEN project_info.updated_at IS NULL THEN excluded.updated_at
        WHEN excluded.updated_at > project_info.updated_at THEN excluded.updated_at
        ELSE project_info.updated_at
      END,
      archived = MAX(project_info.archived, excluded.archived),
      source = excluded.source,
      synced_at = excluded.synced_at
  `);
  const now = new Date().toISOString();
  database.exec('BEGIN');
  try {
    for (const item of items) {
      stmt.run(
        item.projectId,
        item.name ?? '',
        item.createdAt ?? null,
        item.updatedAt ?? null,
        item.archived ? 1 : 0,
        item.source ?? 'logs',
        now
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function listProjectInfo() {
  return getDb()
    .prepare('SELECT * FROM project_info')
    .all()
    .map((row) => ({
      projectId: row.project_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archived: Boolean(row.archived),
      source: row.source
    }));
}

export function upsertTurnSessions(items) {
  if (!items.length) return;
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO turn_sessions (turn_id, session_id, created_at, source, synced_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      session_id = excluded.session_id,
      created_at = COALESCE(turn_sessions.created_at, excluded.created_at),
      source = excluded.source,
      synced_at = excluded.synced_at
  `);
  const now = new Date().toISOString();
  database.exec('BEGIN');
  try {
    for (const item of items) {
      stmt.run(item.turnId, item.sessionId, item.createdAt ?? null, item.source ?? 'logs', now);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function listTurnSessions() {
  return getDb()
    .prepare('SELECT * FROM turn_sessions')
    .all()
    .map((row) => ({
      turnId: row.turn_id,
      sessionId: row.session_id,
      createdAt: row.created_at,
      source: row.source
    }));
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export { DATA_DIR, DB_FILE };

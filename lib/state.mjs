import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { TRAE_STATE_DB, TRAE_AGENT_DIR } from './paths.mjs';

function parseJson(value) {
  if (!value) return null;
  const text = typeof value === 'string' ? value : Buffer.from(value).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function idToMs(id) {
  if (!id || typeof id !== 'string') return null;
  const head = id.slice(0, 8);
  if (!/^[0-9a-f]{8}$/i.test(head)) return null;
  const seconds = Number.parseInt(head, 16);
  if (!Number.isFinite(seconds) || seconds < 1_000_000_000 || seconds > 4_000_000_000) return null;
  return seconds * 1000;
}

function basenameOf(folder) {
  if (!folder) return '';
  const parts = String(folder).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || folder;
}

function readAgentSessions() {
  const roots = ['command-execution', 'inbox', 'sandbox', 'snapshot'];
  const sessions = new Map();
  for (const root of roots) {
    const dir = path.join(TRAE_AGENT_DIR, root);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const id = entry.name;
      if (!/^[0-9a-f]{16,32}$/i.test(id)) continue;
      const full = path.join(dir, id);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      const previous = sessions.get(id);
      const updatedAt = Math.max(stat.mtimeMs, stat.ctimeMs);
      if (!previous || updatedAt > previous.updatedAt) {
        sessions.set(id, { sessionId: id, updatedAt, source: root });
      }
    }
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readTraeState() {
  if (!fs.existsSync(TRAE_STATE_DB)) {
    return {
      available: false,
      error: `未找到 Trae 状态库：${TRAE_STATE_DB}`,
      projects: [],
      currentSessions: [],
      knownSessionIds: [],
      agentSessions: [],
      sessionModels: {}
    };
  }

  const db = new DatabaseSync(TRAE_STATE_DB, { readOnly: true });
  const readValue = (key) => {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
    return row ? row.value : null;
  };

  try {
    const projectCache = parseJson(readValue('solo-lite.project-workspace-cache')) || {};
    const localFolders = parseJson(readValue('solo-lite.local-project-folders')) || {};

    const modeRows = db
      .prepare("SELECT key, value FROM ItemTable WHERE key LIKE 'solo-lite-mode-state-map-%'")
      .all();
    const currentSessions = [];
    for (const row of modeRows) {
      const parsed = parseJson(row.value);
      if (!parsed || typeof parsed !== 'object') continue;
      for (const [mode, state] of Object.entries(parsed)) {
        const session = state?.session;
        if (!session || !session.sessionId) continue;
        currentSessions.push({
          sessionId: session.sessionId,
          title: session.name || '',
          projectId: session.localProjectId || null,
          createdAt: session.createdAt ? Number(session.createdAt) : null,
          updatedAt: session.updateAt ? Number(session.updateAt) : null,
          mode,
          workspacePath: session.workspacePath || session.mainFolder || '',
          status: session.status,
          archived: Boolean(session.archived),
          isUnread: Boolean(session.isUnread)
        });
      }
    }

    const projectIds = [];
    const seen = new Set();
    for (const id of Object.keys(projectCache)) {
      projectIds.push(id);
      seen.add(id);
    }
    for (const id of Object.keys(localFolders)) {
      if (!seen.has(id)) {
        projectIds.push(id);
        seen.add(id);
      }
    }

    const projects = projectIds.map((id) => {
      const cached = projectCache[id] || {};
      const folders = Array.isArray(cached.folders) ? cached.folders.filter(Boolean) : [];
      const folder = folders[0] || localFolders[id] || '';
      return {
        id,
        name: cached.name || basenameOf(cached.identity || folder) || id.slice(0, 8),
        identity: cached.identity || folder,
        folder,
        folders,
        available: cached.available !== false,
        createdMs: idToMs(id),
        order: projectIds.indexOf(id)
      };
    });

    const knownSessionIds = [];
    const known = new Set();
    const sessionKeys = db
      .prepare(
        "SELECT key FROM ItemTable WHERE key LIKE 'chat-suggest:cache:%' OR key LIKE '%:session:%' OR key LIKE 'ai-chat.input-draft.v1:%'"
      )
      .all();
    for (const row of sessionKeys) {
      const match = String(row.key).match(/([0-9a-f]{20,32})/i);
      if (match && !known.has(match[1])) {
        known.add(match[1]);
        knownSessionIds.push(match[1]);
      }
    }

    const modelMap = parseJson(readValue('2021320513830124:AI.agent.model.session_selected_model')) || {};

    return {
      available: true,
      error: null,
      stateFile: TRAE_STATE_DB,
      projects,
      currentSessions,
      knownSessionIds,
      agentSessions: readAgentSessions(),
      sessionModels: modelMap
    };
  } finally {
    db.close();
  }
}

export { idToMs };

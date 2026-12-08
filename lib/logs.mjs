import fs from 'node:fs';
import path from 'node:path';
import { TRAE_LOGS_DIR } from './paths.mjs';
import {
  getKv,
  setKv,
  upsertSessionProjects,
  upsertSessionInfo,
  upsertProjectInfo,
  upsertTurnSessions,
  getSessionProjectCount
} from './store.mjs';

const PARSER_VERSION = 2;
const SESSION_RE = /"(?:chat_session_id|cloud_session_id|sessionId|session_id)"\s*:\s*"([0-9a-f]{16,40})"/i;
const PROJECT_RE = /"(?:local_project_id|resolvedLocalProjectId|sessionLocalProjectId|localProjectId|project_id)"\s*:\s*"([0-9a-f]{16,40})"/i;

function listRendererLogs() {
  const out = [];
  if (!fs.existsSync(TRAE_LOGS_DIR)) return out;
  for (const entry of fs.readdirSync(TRAE_LOGS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dayDir = path.join(TRAE_LOGS_DIR, entry.name);
    for (const sub of fs.readdirSync(dayDir, { withFileTypes: true })) {
      if (!sub.isDirectory() || !/^window/i.test(sub.name)) continue;
      const winDir = path.join(dayDir, sub.name);
      for (const file of fs.readdirSync(winDir, { withFileTypes: true })) {
        if (file.isFile() && /^renderer.*\.log$/i.test(file.name)) {
          out.push(path.join(winDir, file.name));
        }
      }
    }
  }
  return out;
}

function extractJson(line) {
  const brace = line.indexOf('{');
  if (brace === -1) return null;
  const slice = line.slice(brace);
  try {
    return JSON.parse(slice);
  } catch {
    const end = slice.lastIndexOf('}');
    if (end === -1) return null;
    try {
      return JSON.parse(slice.slice(0, end + 1));
    } catch {
      return null;
    }
  }
}

function toIso(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    const ms = value >= 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return toIso(Number(value));
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export function scanRendererLogs({ force = false } = {}) {
  const storedVersion = Number(getKv('log_parser_version', 0));
  const offsets = force || storedVersion !== PARSER_VERSION ? {} : getKv('log_offsets', {});
  const mappings = new Map();
  const sessions = new Map();
  const projects = new Map();
  const turns = new Map();
  let files = 0;
  let bytes = 0;
  let events = 0;

  const mergeSession = (item) => {
    const previous = sessions.get(item.sessionId) || {};
    sessions.set(item.sessionId, {
      ...previous,
      ...item,
      title: item.title || previous.title || '',
      projectId: item.projectId || previous.projectId || null,
      createdAt: previous.createdAt || item.createdAt || null,
      updatedAt:
        previous.updatedAt && item.updatedAt
          ? previous.updatedAt > item.updatedAt
            ? previous.updatedAt
            : item.updatedAt
          : item.updatedAt || previous.updatedAt || null,
      isPinned: Boolean(item.isPinned || previous.isPinned)
    });
  };

  for (const file of listRendererLogs()) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const previous = Number(offsets[file] || 0);
    if (stat.size <= previous) continue;

    let buffer;
    try {
      const fd = fs.openSync(file, 'r');
      const length = stat.size - previous;
      buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, previous);
      fs.closeSync(fd);
    } catch {
      continue;
    }

    const lastNewline = buffer.lastIndexOf(0x0a);
    const usable = lastNewline >= 0 ? buffer.subarray(0, lastNewline + 1) : buffer;
    offsets[file] = previous + usable.length;
    bytes += usable.length;
    files += 1;

    const text = usable.toString('utf8');
    for (const line of text.split('\n')) {
      if (
        !line.includes('session_created') &&
        !line.includes('session_updated') &&
        !line.includes('project_created') &&
        !line.includes('project_updated') &&
        !line.includes('local_project_id') &&
        !line.includes('sessionLocalProjectId') &&
        !line.includes('resolvedLocalProjectId') &&
        !line.includes('[MetadataHandler] received metadata')
      ) {
        continue;
      }

      if (line.includes('[MetadataHandler] received metadata')) {
        const payload = extractJson(line);
        if (payload) {
          const sessionId = payload.session_id || payload.sessionId;
          const turnId =
            payload.reply_to_message_id ||
            payload.user_message_context?.initial_user_message_id ||
            null;
          if (sessionId && turnId) {
            turns.set(turnId, {
              turnId,
              sessionId,
              createdAt: toIso(payload.created_at),
              source: 'logs-metadata'
            });
            events += 1;
          }
        }
        continue;
      }

      const eventName = (line.match(/(?:event|Handle event):\s*([a-z_]+)/i) || [])[1] || '';
      const payload = extractJson(line);

      if (eventName === 'session_created' && payload) {
        const sessionId = payload.chat_session_id || payload.session_id;
        const projectId = payload.project_id || payload.local_project_id;
        if (sessionId) {
          const createdAt = toIso(payload.created_at);
          mergeSession({
            sessionId,
            projectId: projectId || null,
            title: payload.title || '',
            createdAt,
            updatedAt: toIso(payload.updated_at) || createdAt,
            sessionType: payload.session_type || null,
            isPinned: Boolean(payload.is_pinned),
            source: 'logs-session-created'
          });
          if (projectId) mappings.set(sessionId, projectId);
          events += 1;
        }
        continue;
      }

      if (eventName === 'session_updated' && payload) {
        const sessionId = payload.chat_session_id || payload.session_id;
        if (sessionId) {
          mergeSession({
            sessionId,
            projectId: payload.project_id || payload.local_project_id || null,
            title: payload.title || '',
            updatedAt: toIso(payload.updated_at),
            sessionType: payload.session_type || null,
            isPinned: Boolean(payload.is_pinned),
            source: 'logs-session-updated'
          });
          if (payload.project_id || payload.local_project_id) {
            mappings.set(sessionId, payload.project_id || payload.local_project_id);
          }
          events += 1;
        }
        continue;
      }

      if ((eventName === 'project_created' || eventName === 'project_updated') && payload) {
        const projectId = payload.project_id || payload.local_project_id;
        if (projectId) {
          const previousProject = projects.get(projectId) || {};
          projects.set(projectId, {
            projectId,
            name: payload.name || previousProject.name || '',
            createdAt: previousProject.createdAt || toIso(payload.created_at) || null,
            updatedAt:
              previousProject.updatedAt && toIso(payload.updated_at)
                ? previousProject.updatedAt > toIso(payload.updated_at)
                  ? previousProject.updatedAt
                  : toIso(payload.updated_at)
                : toIso(payload.updated_at) || previousProject.updatedAt || null,
            archived: Boolean(payload.is_archived || previousProject.archived),
            source: 'logs-project'
          });
          events += 1;
        }
        continue;
      }

      const sessionMatch = line.match(SESSION_RE);
      const projectMatch = line.match(PROJECT_RE);
      if (sessionMatch && projectMatch) {
        mappings.set(sessionMatch[1], projectMatch[1]);
        mergeSession({
          sessionId: sessionMatch[1],
          projectId: projectMatch[1],
          source: 'logs-legacy'
        });
      }
    }
  }

  if (files > 0) setKv('log_offsets', offsets);

  if (mappings.size > 0) {
    upsertSessionProjects(
      [...mappings.entries()].map(([sessionId, projectId]) => ({ sessionId, projectId, source: 'renderer-logs' }))
    );
  }
  if (sessions.size > 0) upsertSessionInfo([...sessions.values()]);
  if (projects.size > 0) upsertProjectInfo([...projects.values()]);
  if (turns.size > 0) upsertTurnSessions([...turns.values()]);
  setKv('log_parser_version', PARSER_VERSION);

  setKv('log_scan_stats', {
    at: new Date().toISOString(),
    files,
    bytes,
    events,
    sessions: sessions.size,
    projects: projects.size,
    mappings: mappings.size,
    turns: turns.size
  });

  return {
    files,
    bytes,
    events,
    sessions: sessions.size,
    projects: projects.size,
    mappings: mappings.size,
    turns: turns.size,
    totalMappings: getSessionProjectCount()
  };
}

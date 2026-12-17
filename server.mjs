import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTraeState } from './lib/state.mjs';
import { scanRendererLogs } from './lib/logs.mjs';
import { fetchUserInfo } from './lib/trae-api.mjs';
import { collectUsage } from './lib/collector.mjs';
import {
  DATA_DIR,
  DB_FILE,
  getKv,
  setKv,
  replaceUsageRecords,
  listUsageRecords,
  saveSnapshot,
  latestSnapshot,
  getSessionProjectMap,
  listSessionInfo,
  listProjectInfo,
  listTurnSessions
} from './lib/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8791);
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOOKBACK_DAYS = Number(process.env.LOOKBACK_DAYS || 90);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

let syncJob = {
  running: false,
  phase: 'idle',
  message: '',
  startedAt: null,
  finishedAt: null,
  needLogin: false,
  error: null,
  progress: null
};
let lastLogScanAt = 0;

function json(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(body);
}

function cnMidnight(offsetDays = 0) {
  const now = new Date();
  const cn = new Date(now.getTime() + 8 * 3600 * 1000);
  const startUtc = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate()) - 8 * 3600 * 1000;
  return startUtc - offsetDays * 86400 * 1000;
}

function cnDateKey(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const cn = new Date(date.getTime() + 8 * 3600 * 1000);
  return `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')}`;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10000) / 10000;
}

function buildOverview() {
  const state = readTraeState();
  const projectMap = getSessionProjectMap();
  const sessionInfoRows = listSessionInfo();
  const projectInfoRows = listProjectInfo();
  const projectInfo = new Map(projectInfoRows.map((item) => [item.projectId, item]));
  const usageRecords = listUsageRecords();

  const projects = state.projects.map((project) => {
    const info = projectInfo.get(project.id) || {};
    return {
      ...project,
      name: info.name || project.name,
      archived: Boolean(info.archived),
      officialUpdatedAt: info.updatedAt || info.createdAt || null,
      sessions: []
    };
  });
  const projectById = new Map(projects.map((project) => [project.id, project]));

  const sessions = new Map();
  for (const info of sessionInfoRows) {
    sessions.set(info.sessionId, {
      id: info.sessionId,
      title: info.title || '',
      createdAt: info.createdAt,
      updatedAt: info.updatedAt || info.createdAt,
      projectId: info.projectId || projectMap.get(info.sessionId) || null,
      sessionType: info.sessionType,
      isPinned: info.isPinned,
      isCurrent: false,
      credits: null,
      creditsEstimated: false,
      source: 'trae'
    });
  }

  for (const current of state.currentSessions) {
    const existing = sessions.get(current.sessionId) || {};
    sessions.set(current.sessionId, {
      ...existing,
      id: current.sessionId,
      title: current.title || existing.title || '',
      createdAt: existing.createdAt || (current.createdAt ? new Date(current.createdAt).toISOString() : null),
      updatedAt: current.updatedAt ? new Date(current.updatedAt).toISOString() : existing.updatedAt,
      projectId: current.projectId || existing.projectId || projectMap.get(current.sessionId) || null,
      isCurrent: true,
      credits: existing.credits ?? null,
      source: existing.source || 'local'
    });
  }

  for (const agentSession of state.agentSessions || []) {
    const existing = sessions.get(agentSession.sessionId);
    const updatedAt = new Date(agentSession.updatedAt).toISOString();
    if (existing) {
      if (!existing.updatedAt || existing.updatedAt < updatedAt) existing.updatedAt = updatedAt;
      continue;
    }
    const projectId = projectMap.get(agentSession.sessionId);
    if (!projectId) continue;
    sessions.set(agentSession.sessionId, {
      id: agentSession.sessionId,
      title: '',
      createdAt: updatedAt,
      updatedAt,
      projectId,
      sessionType: null,
      isPinned: false,
      isCurrent: false,
      credits: null,
      creditsEstimated: false,
      source: `agent-${agentSession.source}`
    });
  }

  const sessionList = [...sessions.values()].filter((session) => session.createdAt || session.updatedAt);
  const turnRows = usageRecords.map((record) => ({
    id: record.sessionId,
    title: record.title,
    createdAt: record.createdAt,
    credits: record.credits,
    model: record.payload?.model_name || '',
    mode: record.payload?.mode || '',
    projectId: null,
    projectName: ''
  }));
  const turnById = new Map(turnRows.map((row) => [row.id, row]));

  // 日志 metadata 提供 turn_id -> chat_session_id 的精确映射
  const turnSessionMap = new Map(listTurnSessions().map((row) => [row.turnId, row.sessionId]));
  const exactTurns = new Set();
  for (const turn of usageRecords) {
    const sessionId = turnSessionMap.get(turn.sessionId);
    if (!sessionId) continue;
    const session = sessions.get(sessionId);
    if (!session) continue;
    session.credits = round((Number(session.credits) || 0) + (Number(turn.credits) || 0));
    exactTurns.add(turn.sessionId);
    const turnRow = turnById.get(turn.sessionId);
    if (turnRow) turnRow.projectId = session.projectId || projectMap.get(session.id) || null;
  }

  // 未能精确匹配的轮次，按会话时间窗口保守估算
  for (const turn of usageRecords) {
    if (exactTurns.has(turn.sessionId)) continue;
    const turnMs = Date.parse(turn.createdAt || '');
    if (!Number.isFinite(turnMs)) continue;
    const matches = sessionList.filter((session) => {
      const start = Date.parse(session.createdAt || session.updatedAt || '') || 0;
      const end = Date.parse(session.updatedAt || session.createdAt || '') || 0;
      return turnMs >= start - 60 * 1000 && turnMs <= end + 60 * 1000;
    });
    if (matches.length === 0) continue;
    // 多个会话时间窗重叠时，优先归给时间窗最窄（最精确）的会话
    matches.sort((a, b) => {
      const leftStart = Date.parse(a.createdAt || a.updatedAt || '') || 0;
      const leftEnd = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const rightStart = Date.parse(b.createdAt || b.updatedAt || '') || 0;
      const rightEnd = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const leftSpan = Math.abs(leftEnd - leftStart);
      const rightSpan = Math.abs(rightEnd - rightStart);
      if (leftSpan !== rightSpan) return leftSpan - rightSpan;
      return rightStart - leftStart;
    });
    const candidate = matches[0];
    candidate.credits = round((Number(candidate.credits) || 0) + (Number(turn.credits) || 0));
    candidate.creditsEstimated = true;
    const turnRow = turnById.get(turn.sessionId);
    if (turnRow) turnRow.projectId = candidate.projectId || projectMap.get(candidate.id) || null;
  }

  for (const row of turnRows) {
    const project = row.projectId ? projectById.get(row.projectId) : null;
    row.projectName = project?.name || '未归属';
  }

  const unmatched = [];
  for (const session of sessions.values()) {
    const projectId = session.projectId || projectMap.get(session.id) || null;
    if (projectId && projectById.has(projectId)) {
      projectById.get(projectId).sessions.push({ ...session, projectId });
    } else {
      unmatched.push(session);
    }
  }

  for (const project of projects) {
    project.sessions.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0);
    });
    project.sessionCount = project.sessions.length;
    project.credits = round(project.sessions.reduce((sum, session) => sum + (Number(session.credits) || 0), 0));
    project.creditsEstimated = project.sessions.some(
      (session) => session.creditsEstimated && Number(session.credits) > 0
    );
    const latestSessionMs = project.sessions.reduce(
      (max, session) => Math.max(max, Date.parse(session.updatedAt || session.createdAt || 0) || 0),
      0
    );
    project.exists = project.folder ? fs.existsSync(project.folder) : false;
    project.lastActivityMs = Math.max(
      latestSessionMs,
      Date.parse(project.officialUpdatedAt || '') || 0,
      project.createdMs || 0
    );
  }

  // Trae 官方项目列表按最近活动排序；本地日志里的 project_updated / session_updated 作为依据
  projects.sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    const diff = (b.lastActivityMs || 0) - (a.lastActivityMs || 0);
    if (diff !== 0) return diff;
    return (b.createdMs || 0) - (a.createdMs || 0);
  });
  projects.forEach((project, index) => {
    project.order = index;
  });

  unmatched.sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0));

  const todayMs = cnMidnight(0);
  const sevenMs = cnMidnight(6);
  const thirtyMs = cnMidnight(29);
  const totalCredits = round(usageRecords.reduce((sum, record) => sum + (Number(record.credits) || 0), 0));
  const todayCredits = round(
    usageRecords
      .filter((record) => record.createdAt && Date.parse(record.createdAt) >= todayMs)
      .reduce((sum, record) => sum + (Number(record.credits) || 0), 0)
  );
  const sevenCredits = round(
    usageRecords
      .filter((record) => record.createdAt && Date.parse(record.createdAt) >= sevenMs)
      .reduce((sum, record) => sum + (Number(record.credits) || 0), 0)
  );
  const thirtyCredits = round(
    usageRecords
      .filter((record) => record.createdAt && Date.parse(record.createdAt) >= thirtyMs)
      .reduce((sum, record) => sum + (Number(record.credits) || 0), 0)
  );

  const seriesMap = new Map();
  for (const record of usageRecords) {
    const key = cnDateKey(record.createdAt);
    if (!key) continue;
    if (Date.parse(record.createdAt) < cnMidnight(13)) continue;
    seriesMap.set(key, round((seriesMap.get(key) || 0) + (Number(record.credits) || 0)));
  }
  const series = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const key = cnDateKey(new Date(cnMidnight(offset)).toISOString());
    series.push({ date: key, credits: seriesMap.get(key) || 0 });
  }

  // 每个项目近 14 天的每日积分，供前端按项目切换趋势图
  const projectSeriesMap = new Map();
  for (const record of usageRecords) {
    const key = cnDateKey(record.createdAt);
    if (!key) continue;
    if (Date.parse(record.createdAt) < cnMidnight(13)) continue;
    const turn = turnById.get(record.sessionId);
    const projectId = turn?.projectId || '__none';
    let dayMap = projectSeriesMap.get(projectId);
    if (!dayMap) {
      dayMap = new Map();
      projectSeriesMap.set(projectId, dayMap);
    }
    dayMap.set(key, round((dayMap.get(key) || 0) + (Number(record.credits) || 0)));
  }
  const seriesByProject = {};
  for (const [projectId, dayMap] of projectSeriesMap) {
    seriesByProject[projectId] = [];
    for (let offset = 13; offset >= 0; offset -= 1) {
      const key = cnDateKey(new Date(cnMidnight(offset)).toISOString());
      seriesByProject[projectId].push({ date: key, credits: dayMap.get(key) || 0 });
    }
  }

  const snapshot = latestSnapshot();
  const plan = getKv('trae_plan', null);
  const syncMeta = getKv('sync_meta', {});

  return {
    user: getKv('trae_user_info', null),
    userFetchedAt: getKv('trae_user_info_at', null),
    plan,
    credits: {
      today: todayCredits,
      last7: sevenCredits,
      last30: thirtyCredits,
      total: totalCredits,
      sessionCount: sessions.size,
      turnCount: usageRecords.length,
      series,
      seriesByProject,
      lastSyncedAt: syncMeta.collectedAt || snapshot?.collectedAt || null,
      lastSyncError: syncMeta.error || null,
      needLogin: Boolean(syncMeta.needLogin)
    },
    projects,
    unmatchedSessions: unmatched,
    usageTurns: turnRows.slice(0, 2000),
    meta: {
      stateAvailable: state.available,
      stateError: state.error,
      stateFile: state.stateFile || null,
      projectCount: projects.length,
      mappedSessionCount: projectMap.size,
      sessionInfoCount: sessionInfoRows.length,
      projectInfoCount: projectInfoRows.length,
      currentSessionCount: state.currentSessions.length,
      logStats: getKv('log_scan_stats', null),
      usageDb: DB_FILE,
      lookbackDays: LOOKBACK_DAYS,
      autoSync: Boolean(getKv('auto_sync_enabled', true))
    },
    sync: syncJob
  };
}

function saveSyncSuccess(result) {
  replaceUsageRecords(result.records);
  if (result.plan) setKv('trae_plan', result.plan);
  saveSnapshot({
    collectedAt: result.collectedAt,
    lookbackDays: result.lookbackDays,
    totalCredits: result.totalCredits,
    recordCount: result.records.length,
    payload: {
      plan: result.plan,
      entitlementRaw: result.entitlementRaw ?? null,
      total: result.total ?? null
    }
  });
  setKv('sync_meta', {
    collectedAt: result.collectedAt,
    recordCount: result.records.length,
    totalCredits: result.totalCredits,
    needLogin: false,
    error: null
  });
  scanRendererLogs();
}

async function runSync({ headless }) {
  if (syncJob.running) return syncJob;
  syncJob = {
    running: true,
    phase: 'starting',
    message: '启动浏览器…',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    needLogin: false,
    error: null,
    progress: null
  };
  try {
    const result = await collectUsage({
      headless,
      lookbackDays: LOOKBACK_DAYS,
      onStatus: (status) => {
        syncJob = { ...syncJob, ...status };
      }
    });
    if (!result.ok) {
      syncJob = {
        ...syncJob,
        running: false,
        phase: result.needLogin ? 'need-login' : 'failed',
        message: result.message || '同步失败',
        needLogin: Boolean(result.needLogin),
        error: result.message || null,
        finishedAt: new Date().toISOString()
      };
      if (result.needLogin) {
        setKv('sync_meta', {
          ...(getKv('sync_meta', {}) || {}),
          needLogin: true,
          error: result.message || '登录已失效'
        });
      }
      return syncJob;
    }

    saveSyncSuccess(result);
    syncJob = {
      ...syncJob,
      running: false,
      phase: 'done',
      message: `已同步 ${result.records.length} 条会话用量`,
      needLogin: false,
      error: null,
      finishedAt: new Date().toISOString(),
      progress: { records: result.records.length, total: result.total ?? result.records.length }
    };
    return syncJob;
  } catch (error) {
    syncJob = {
      ...syncJob,
      running: false,
      phase: 'failed',
      message: error.message,
      error: error.message,
      finishedAt: new Date().toISOString()
    };
    setKv('sync_meta', {
      ...(getKv('sync_meta', {}) || {}),
      error: error.message
    });
    return syncJob;
  }
}

function autoSyncTick() {
  const enabled = getKv('auto_sync_enabled', true);
  if (!enabled || syncJob.running) return;
  const meta = getKv('sync_meta', {}) || {};
  const last = meta.collectedAt ? Date.parse(meta.collectedAt) : 0;
  if (Date.now() - last < 30 * 60 * 1000) return;
  runSync({ headless: true }).catch(() => {});
}

function serveStatic(request, response) {
  let pathname = decodeURIComponent(new URL(request.url, `http://${request.headers.host}`).pathname);

  if (!pathname.endsWith('/')) {
    // 目录路径补斜杠，便于 /dashboard 正确加载 /dashboard/
    const candidate = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^([/\\])+/, ''));
    let isDir = false;
    try {
      isDir = fs.statSync(candidate).isDirectory();
    } catch {
      isDir = false;
    }
    if (isDir) {
      response.writeHead(301, { Location: `${pathname}/` });
      response.end();
      return;
    }
  } else {
    pathname += 'index.html';
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^([/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    response.end(content);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  try {
    if (url.pathname === '/api/health') {
      json(response, 200, { ok: true, time: new Date().toISOString() });
      return;
    }

    if (url.pathname === '/api/overview') {
      if (Date.now() - lastLogScanAt > 30_000) {
        lastLogScanAt = Date.now();
        scanRendererLogs();
      }
      const user = await fetchUserInfo();
      setKv('trae_user_info', user);
      const overview = buildOverview();
      overview.user = user;
      json(response, 200, overview);
      return;
    }

    if (url.pathname === '/api/sync' && request.method === 'POST') {
      const body = await readBody(request);
      if (syncJob.running) {
        json(response, 409, { ok: false, message: '同步正在进行中', sync: syncJob });
        return;
      }
      runSync({ headless: body.headless !== false }).catch(() => {});
      json(response, 202, { ok: true, sync: syncJob });
      return;
    }

    if (url.pathname === '/api/sync/status') {
      json(response, 200, { ok: true, sync: syncJob });
      return;
    }

    if (url.pathname === '/api/login/open' && request.method === 'POST') {
      if (syncJob.running) {
        json(response, 409, { ok: false, message: '已有登录或同步任务正在运行', sync: syncJob });
        return;
      }
      runSync({ headless: false }).catch(() => {});
      json(response, 202, { ok: true, message: '已启动登录窗口', sync: syncJob });
      return;
    }

    if (url.pathname === '/api/login-status') {
      const meta = getKv('sync_meta', {}) || {};
      json(response, 200, { ok: true, loggedIn: Boolean(meta.collectedAt) && !meta.needLogin });
      return;
    }

    if (url.pathname === '/api/settings' && request.method === 'POST') {
      const body = await readBody(request);
      if (typeof body.autoSync === 'boolean') setKv('auto_sync_enabled', body.autoSync);
      json(response, 200, { ok: true, autoSync: Boolean(getKv('auto_sync_enabled', true)) });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      json(response, 404, { ok: false, message: '接口不存在' });
      return;
    }

    serveStatic(request, response);
  } catch (error) {
    json(response, 500, { ok: false, message: error.message });
  }
});

function readBody(request) {
  return new Promise((resolve) => {
    let data = '';
    request.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) request.destroy();
    });
    request.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

fs.mkdirSync(DATA_DIR, { recursive: true });
try {
  if (listSessionInfo().length === 0) {
    const stats = scanRendererLogs({ force: true });
    console.log(`[trae-pm] 首次全量日志扫描：${stats.sessions} 个会话 / ${stats.projects} 个项目`);
  } else {
    scanRendererLogs();
  }
} catch (error) {
  console.error('[trae-pm] 日志扫描失败：', error.message);
}
server.listen(PORT, () => {
  console.log(`[trae-pm] http://127.0.0.1:${PORT}`);
  setTimeout(autoSyncTick, 20_000);
  setInterval(autoSyncTick, 10 * 60 * 1000);
});

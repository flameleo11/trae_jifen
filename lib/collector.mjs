import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const PROFILE_DIR = path.resolve(process.cwd(), 'data', 'browser-profile');
const API_ORIGIN_HEADERS = {
  Origin: 'https://www.trae.cn',
  Referer: 'https://www.trae.cn/dashboard'
};
const USAGE_URL = 'https://api.trae.cn/trae/api/v1/pay/query_user_usage_group_by_session';
const ENTITLEMENT_URL = 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage';
const LOGIN_CHECK_URL = 'https://api.trae.cn/cloudide/api/v3/trae/CheckLogin';
const LOGIN_URL = 'https://www.trae.cn/login?redirect_url=https%3A%2F%2Fwww.trae.cn%2Fdashboard%23usage';
const DASHBOARD_URL = 'https://www.trae.cn/dashboard#usage';

const PRODUCT_NAMES = {
  0: 'Free',
  1: 'Pro',
  2: 'Package',
  3: 'PromoCode',
  4: 'Pro+',
  5: 'Pro+ Pack',
  6: 'Ultra',
  7: 'PayGo',
  8: 'Lite',
  9: 'Solo Invite',
  100: 'Express'
};

function normalizeTime(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    const ms = value > 0 && value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return normalizeTime(Number(value));
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function creditsOf(item) {
  const details = Array.isArray(item?.usage_group_details) ? item.usage_group_details : [];
  if (details.length > 0) {
    let sum = 0;
    for (const detail of details) {
      const value = Number(detail?.credits_float ?? detail?.credits);
      if (Number.isFinite(value)) sum += value;
    }
    return Math.round(sum * 10000) / 10000;
  }
  const direct = Number(item?.credits_float ?? item?.credits);
  return Number.isFinite(direct) ? Math.round(direct * 10000) / 10000 : 0;
}

function titleOf(item) {
  const keys = ['user_input_preview', 'session_title', 'session_name', 'conversation_title', 'chat_title', 'title', 'first_message', 'query'];
  for (const key of keys) {
    const value = item?.[key];
    if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return '';
}

function findSessionArray(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.user_usage_group_by_sessions)) return payload.user_usage_group_by_sessions;
  const queue = [payload];
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object') continue;
    for (const [key, value] of Object.entries(current)) {
      if (key === 'user_usage_group_by_sessions' && Array.isArray(value)) return value;
      if (value && typeof value === 'object') queue.push(value);
    }
  }
  return [];
}

function productName(type) {
  return PRODUCT_NAMES[type] ?? `套餐 ${type ?? '未知'}`;
}

function normalizeEntitlement(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const packs = Array.isArray(payload.user_entitlement_pack_list) ? payload.user_entitlement_pack_list : [];
  const now = Date.now();
  const normalizedPacks = packs.map((pack) => {
    const info = pack?.entitlement_base_info || {};
    const quota = info.quota || {};
    const usage = pack?.usage || {};
    const limit = typeof quota.credits_limit === 'number' ? quota.credits_limit : null;
    const used = Number(usage.credits_amount) || 0;
    return {
      productType: info.product_type,
      name: productName(info.product_type),
      limit,
      unlimited: limit === -1,
      used,
      remaining: limit === -1 ? Infinity : typeof limit === 'number' ? Math.max(limit - used, 0) : null,
      endTime: info.end_time ? normalizeTime(info.end_time) : null,
      active: info.end_time ? timeMs(info.end_time) > now : true,
      source: pack?.source ?? null,
      totalBalance: Number(pack?.total_balance) || null
    };
  });

  const priority = [6, 4, 1, 8, 100, 7, 0, 2, 3, 5, 9];
  const preferred =
    priority
      .map((type) => normalizedPacks.find((pack) => pack.productType === type && pack.active))
      .find(Boolean) ||
    normalizedPacks.find((pack) => pack.active) ||
    normalizedPacks[0] ||
    null;

  const balanceSummary = Array.isArray(payload.balance_summary) ? payload.balance_summary : [];
  const totalBalance =
    Number(payload.total_balance) ||
    balanceSummary.reduce((sum, item) => sum + (Number(item?.total_balance) || 0), 0) ||
    (preferred?.remaining === Infinity ? null : preferred?.remaining ?? null);

  return {
    planName: preferred?.name ?? 'Free',
    expireAt: preferred?.endTime ?? null,
    limit: preferred?.unlimited ? -1 : preferred?.limit ?? null,
    used: preferred?.used ?? null,
    remaining: preferred?.unlimited ? -1 : preferred?.remaining ?? null,
    totalBalance: totalBalance === Infinity ? null : totalBalance,
    packs: normalizedPacks.map(({ remaining, ...rest }) => ({ ...rest, remaining: remaining === Infinity ? -1 : remaining })),
    raw: {
      total_balance: payload.total_balance ?? null,
      balance_summary: balanceSummary,
      is_dollar_usage_billing: payload.is_dollar_usage_billing ?? null
    }
  };
}

function timeMs(value) {
  const iso = normalizeTime(value);
  return iso ? Date.parse(iso) : 0;
}

async function checkLogin(context) {
  try {
    const response = await context.request.post(LOGIN_CHECK_URL, {
      data: {},
      headers: API_ORIGIN_HEADERS,
      timeout: 15_000,
      failOnStatusCode: false
    });
    if (!response.ok()) return false;
    const payload = await response.json().catch(() => null);
    const flag = payload?.Result?.IsLogin ?? payload?.result?.IsLogin;
    return typeof flag === 'boolean' ? flag : null;
  } catch {
    return null;
  }
}

function cleanupProfileBrowsers() {
  const profile = PROFILE_DIR.replace(/'/g, "''");
  const script = `$p='${profile}'; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($p) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      timeout: 20_000,
      stdio: 'ignore',
      windowsHide: true
    });
  } catch {
    // 清理失败时继续尝试启动
  }
}

async function launch(profileDir, headless) {
  cleanupProfileBrowsers();
  fs.mkdirSync(profileDir, { recursive: true });
  const common = {
    headless,
    viewport: headless ? { width: 1440, height: 960 } : null,
    locale: 'zh-CN',
    args: ['--disable-blink-features=AutomationControlled', '--no-first-run']
  };
  try {
    return await chromium.launchPersistentContext(profileDir, { channel: 'chrome', ...common });
  } catch (error) {
    try {
      return await chromium.launchPersistentContext(profileDir, { channel: 'msedge', ...common });
    } catch {
      if (!headless && /ProcessSingleton|SingletonLock|already in use|user data directory/i.test(error.message)) {
        throw new Error('登录浏览器配置目录被占用，请先关闭之前打开的登录浏览器窗口后重试');
      }
      throw error;
    }
  }
}

async function acquireContext(headless) {
  return { context: await launch(PROFILE_DIR, headless), external: false };
}

async function fetchEntitlement(context, page) {
  try {
    const response = await context.request.post(ENTITLEMENT_URL, {
      data: { require_usage: true, req_source: 2 },
      headers: API_ORIGIN_HEADERS,
      timeout: 25_000,
      failOnStatusCode: false
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    if (response.status() === 200 && payload) {
      const codeOk = payload.code == null || payload.code === 0;
      const data = payload.Result ?? payload.result ?? payload;
      if (codeOk && data && typeof data === 'object') return { ok: true, payload: data };
    }
  } catch {
    // 继续尝试页面内请求
  }

  try {
    const result = await page.evaluate(async (url) => {
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ require_usage: true, req_source: 2 })
      });
      const text = await response.text();
      return { status: response.status, text };
    }, ENTITLEMENT_URL);
    if (result.status === 200) {
      const payload = JSON.parse(result.text);
      const codeOk = payload?.code == null || payload?.code === 0;
      const data = payload?.Result ?? payload?.result ?? payload;
      if (codeOk && data && typeof data === 'object') return { ok: true, payload: data };
    }
  } catch {
    // ignore
  }

  return { ok: false, payload: null };
}

export async function collectUsage({ headless = true, lookbackDays = 90, loginWaitMs = 15 * 60 * 1000, onStatus = () => {} } = {}) {
  const { context, external } = await acquireContext(headless);
  let page;
  let ownPage = false;
  let browserClosed = false;
  if (!external) context.on('close', () => { browserClosed = true; });
  try {
    onStatus({ phase: 'checking-login', message: '检查 Trae 网页登录状态…' });
    let login = await checkLogin(context);

    if (login !== true) {
      if (headless) {
        return { ok: false, needLogin: true, message: '登录状态已失效，请在管理台点击「打开登录窗口」完成登录' };
      }
      page = await context.newPage();
      ownPage = true;
      onStatus({ phase: 'waiting-login', message: '登录窗口已打开，请完成 Trae 登录；关闭窗口即取消' });
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
      const deadline = Date.now() + loginWaitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (browserClosed || !context.browser()?.isConnected()) break;
        login = await checkLogin(context);
        if (login === true) break;
      }
      if (browserClosed || !context.browser()?.isConnected()) {
        return { ok: false, needLogin: true, message: '登录窗口已关闭，如需登录请重新点击「打开登录窗口」' };
      }
      if (login !== true) {
        return { ok: false, needLogin: true, message: '等待登录超时，请重试' };
      }
      await page.close().catch(() => {});
      page = null;
      onStatus({ phase: 'login-ok', message: '登录成功，开始读取用量…' });
    } else {
      onStatus({ phase: 'login-ok', message: '已复用登录状态' });
    }

    if (!page) {
      page = await context.newPage();
      ownPage = true;
    }
    await page.goto(DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});

    const endTime = Math.floor(Date.now() / 1000);
    const startTime = endTime - lookbackDays * 86400;
    const pageSize = 50;
    const maxPages = 60;
    const records = [];
    const seen = new Set();
    let total = null;

    for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
      onStatus({
        phase: 'fetching-usage',
        message: `读取积分用量（第 ${pageNum} 页）…`,
        progress: { page: pageNum, records: records.length, total }
      });
      const response = await context.request.post(USAGE_URL, {
        data: {
          start_time: startTime,
          end_time: endTime,
          page_size: pageSize,
          page_num: pageNum,
          usage_type: [7]
        },
        headers: API_ORIGIN_HEADERS,
        timeout: 30_000,
        failOnStatusCode: false
      });
      const text = await response.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`用量接口返回非 JSON（HTTP ${response.status()}）`);
      }
      if (response.status() === 401 || payload?.code === 1001) {
        return { ok: false, needLogin: true, message: '登录已失效，请重新登录' };
      }
      if (payload?.code != null && payload.code !== 0) {
        throw new Error(payload.message || `用量接口返回 code=${payload.code}`);
      }
      const items = findSessionArray(payload);
      if (total == null) {
        const value = Number(payload?.total ?? payload?.data?.total);
        total = Number.isFinite(value) ? value : null;
      }
      if (items.length === 0) break;

      for (const item of items) {
        const sessionId = String(item?.session_id ?? item?.sessionId ?? item?.conversation_id ?? '');
        if (!sessionId || seen.has(sessionId)) continue;
        seen.add(sessionId);
        records.push({
          sessionId,
          title: titleOf(item),
          createdAt: normalizeTime(
            item?.usage_time ?? item?.created_at ?? item?.create_time ?? item?.updated_at ?? item?.time
          ),
          credits: creditsOf(item),
          source: 'trae-usage-api',
          payload: item
        });
      }

      if (Number.isFinite(total) && records.length >= total) break;
      if (items.length < pageSize) break;
    }

    onStatus({ phase: 'fetching-plan', message: '读取套餐与积分余额…' });
    const entitlement = await fetchEntitlement(context, page);
    const plan = entitlement.ok ? normalizeEntitlement(entitlement.payload) : null;

    const totalCredits = Math.round(records.reduce((sum, record) => sum + (Number(record.credits) || 0), 0) * 10000) / 10000;
    onStatus({ phase: 'saving', message: '写入本地 SQLite 缓存…', progress: { records: records.length, total } });

    return {
      ok: true,
      records,
      plan,
      entitlementRaw: entitlement.payload,
      lookbackDays,
      collectedAt: new Date().toISOString(),
      totalCredits,
      total
    };
  } finally {
    if (ownPage) await page?.close().catch(() => {});
    if (!external) await context.close().catch(() => {});
  }
}

export async function hasValidLogin() {
  let context;
  let external = false;
  try {
    const acquired = await acquireContext(true);
    context = acquired.context;
    external = acquired.external;
    return (await checkLogin(context)) === true;
  } catch {
    return false;
  } finally {
    if (!external) await context?.close().catch(() => {});
  }
}

export { PROFILE_DIR, PRODUCT_NAMES, normalizeEntitlement };

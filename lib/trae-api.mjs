import fs from 'node:fs';
import { TRAE_TOKEN_FILE } from './paths.mjs';
import { getKv, setKv } from './store.mjs';

const CACHE_KEY = 'trae_user_info';
const CACHE_TTL_MS = 10 * 60 * 1000;

function readToken() {
  try {
    return fs.readFileSync(TRAE_TOKEN_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

function normalize(result) {
  const fusion = result?.UIDFusionInfo || {};
  return {
    userId: result?.UserID ?? fusion.NewUID ?? '',
    oldUserId: fusion.OldUID ?? '',
    name: result?.ScreenName ?? '未登录',
    avatar: result?.AvatarUrl ?? '',
    mobile: result?.NonPlainTextMobile ?? '',
    email: result?.NonPlainTextEmail ?? '',
    region: result?.Region ?? result?.AIRegion ?? '',
    registerTime: result?.RegisterTime ?? '',
    lastLogin: result?.LastLoginTime ?? '',
    tenantId: result?.TenantID ?? '',
    raw: result ?? null
  };
}

export async function fetchUserInfo({ force = false } = {}) {
  const cached = getKv(CACHE_KEY, null);
  const cachedAt = getKv('trae_user_info_at', 0);
  if (!force && cached && Date.now() - cachedAt < CACHE_TTL_MS) {
    return { ...cached, cached: true, error: null };
  }

  const token = readToken();
  if (!token) {
    return {
      ...(cached || {}),
      cached: Boolean(cached),
      error: '未找到 Trae 登录令牌，请保持 Trae 正在运行'
    };
  }

  try {
    const response = await fetch('https://api.trae.cn/cloudide/api/v3/trae/GetUserInfo', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-cloudide-token': token
      },
      body: JSON.stringify({ ReqSource: 'Lite', IDEVersion: '3.3.0', GetUIDFusionInfo: true }),
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.Result) {
      throw new Error(payload?.Message || `账号接口返回 HTTP ${response.status}`);
    }
    const info = normalize(payload.Result);
    setKv(CACHE_KEY, info);
    setKv('trae_user_info_at', Date.now());
    return { ...info, cached: false, error: null };
  } catch (error) {
    if (cached) return { ...cached, cached: true, error: error.message };
    return { error: error.message };
  }
}

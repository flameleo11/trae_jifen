import { collectUsage } from '../lib/collector.mjs';
import { replaceUsageRecords, saveSnapshot, setKv, getKv } from '../lib/store.mjs';
import { scanRendererLogs } from '../lib/logs.mjs';

const login = process.argv.includes('--login');
const lookbackDays = Number(process.env.LOOKBACK_DAYS || 90);

console.log(login ? '开始登录并同步积分用量…' : '开始同步积分用量…');
const result = await collectUsage({
  headless: !login,
  lookbackDays,
  onStatus: (status) => {
    const progress = status.progress?.records != null ? ` (${status.progress.records} 条)` : '';
    console.log(`[${status.phase}] ${status.message}${progress}`);
  }
});

if (!result.ok) {
  console.error(result.message || '同步失败');
  if (result.needLogin) {
    setKv('sync_meta', { ...(getKv('sync_meta', {}) || {}), needLogin: true, error: result.message });
  }
  process.exit(1);
}

replaceUsageRecords(result.records);
if (result.plan) setKv('trae_plan', result.plan);
saveSnapshot({
  collectedAt: result.collectedAt,
  lookbackDays: result.lookbackDays,
  totalCredits: result.totalCredits,
  recordCount: result.records.length,
  payload: { plan: result.plan, entitlementRaw: result.entitlementRaw ?? null, total: result.total ?? null }
});
setKv('sync_meta', {
  collectedAt: result.collectedAt,
  recordCount: result.records.length,
  totalCredits: result.totalCredits,
  needLogin: false,
  error: null
});
scanRendererLogs();
console.log(`同步完成：${result.records.length} 条会话，累计 ${result.totalCredits} 积分`);
if (result.plan) console.log(`套餐：${result.plan.planName}，余额：${result.plan.totalBalance ?? result.plan.remaining ?? '-'}`);

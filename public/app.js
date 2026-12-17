const $ = (selector) => document.querySelector(selector);

const state = {
  data: null,
  query: '',
  expanded: new Set(),
  selectedProjectId: null,
  polling: null,
  selectedSessionId: null
};

const UNMATCHED_ID = '__unmatched__';

const els = {
  search: $('#searchInput'),
  clearSearch: $('#clearSearch'),
  summary: $('#searchSummary'),
  expandAll: $('#expandAll'),
  collapseAll: $('#collapseAll'),
  projectList: $('#projectList'),
  stateStatus: $('#stateStatus'),
  brandSub: $('#brandSub'),
  syncBtn: $('#syncBtn'),
  loginBtn: $('#loginBtn'),
  syncHint: $('#syncHint'),
  syncBanner: $('#syncBanner'),
  toast: $('#toast'),
  pageTitle: $('#pageTitle'),
  pageSub: $('#pageSub'),
  usageProjectFilter: $('#usageProjectFilter'),
  usageReset: $('#usageReset'),
  focusBar: $('#focusBar'),
  focusName: $('#focusName'),
  focusReset: $('#focusReset')
};

/* ---------------- 工具函数 ---------------- */

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlight(text, query) {
  const value = String(text ?? '');
  if (!query) return escapeHtml(value);
  const regex = new RegExp(escapeRegExp(query), 'gi');
  let out = '';
  let last = 0;
  let match;
  while ((match = regex.exec(value))) {
    out += escapeHtml(value.slice(last, match.index));
    out += `<mark>${escapeHtml(match[0])}</mark>`;
    last = match.index + match[0].length;
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  out += escapeHtml(value.slice(last));
  return out;
}

function formatCredits(value) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  if (number === -1) return '不限';
  return number.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

// 项目积分汇总：向上取整为整数，避免小数位造成误读
function formatCreditsCeil(value) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  if (number === -1) return '不限';
  return Math.ceil(number).toLocaleString('zh-CN');
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const pad = (n) => String(n).padStart(2, '0');
  if (sameDay) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sessionTitle(session) {
  return session.title?.trim() || `会话 ${String(session.id || '').slice(0, 8)}`;
}

function matchesQuery(text, query) {
  if (!query) return false;
  return String(text ?? '').toLowerCase().includes(query.toLowerCase());
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    els.toast.hidden = true;
  }, 1600);
}

async function copyText(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast('已复制');
}

/* ---------------- 数据加载 ---------------- */

async function loadOverview() {
  try {
    const response = await fetch('/api/overview', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.data = await response.json();
    renderAll();
    if (state.data.sync?.running) startPolling();
  } catch (error) {
    els.stateStatus.textContent = `读取失败：${error.message}`;
    showBanner('error', `无法读取后台数据：${error.message}`);
  }
}

function allProjects() {
  const projects = state.data?.projects ?? [];
  if ((state.data?.unmatchedSessions ?? []).length > 0) {
    return [
      ...projects,
      {
        id: UNMATCHED_ID,
        name: '未归属会话',
        folder: '这些会话暂时无法映射到本地项目',
        available: true,
        sessions: state.data.unmatchedSessions,
        sessionCount: state.data.unmatchedSessions.length,
        credits: Math.round(state.data.unmatchedSessions.reduce((sum, item) => sum + (Number(item.credits) || 0), 0) * 100) / 100,
        isPseudo: true
      }
    ];
  }
  return projects;
}

function focusedProject() {
  return allProjects().find((project) => project.id === state.selectedProjectId) || null;
}

// 积分明细中的项目键：未归属会话用 __none 与 usageTurns 对齐
function usageScopeId() {
  if (!state.selectedProjectId) return '';
  return state.selectedProjectId === UNMATCHED_ID ? '__none' : state.selectedProjectId;
}

function renderFocusBar() {
  const project = focusedProject();
  if (project) {
    els.focusBar.classList.add('is-active');
    els.focusName.textContent = `项目「${project.name}」`;
    els.focusReset.hidden = false;
    els.pageTitle.textContent = project.name;
    els.pageSub.textContent = `${project.sessions?.length || 0} 条讨论 · 积分统计已切换到该项目`;
  } else {
    els.focusBar.classList.remove('is-active');
    els.focusName.textContent = '全部项目';
    els.focusReset.hidden = true;
    els.pageTitle.textContent = '概览';
    els.pageSub.textContent = 'Trae 账号与积分使用情况';
  }
}

function setProjectFocus(projectId) {
  state.selectedProjectId = projectId || null;
  renderFocusBar();
  renderProjects();
  renderDetail();
  renderChart();
  renderUsage();
}

function clearProjectFocus() {
  state.selectedSessionId = null;
  setProjectFocus(null);
}

/* ---------------- 渲染 ---------------- */

function renderAll() {
  renderUser();
  renderSummary();
  renderFocusBar();
  renderChart();
  renderPlan();
  renderProjects();
  renderDetail();
  renderUsage();
  renderFooter();
  renderSyncMeta();
}

function renderUser() {
  const user = state.data?.user || {};
  const plan = state.data?.plan;
  $('#userName').textContent = user.name || '—';
  const fallback = $('.avatar-wrap #avatarFallback');
  const avatar = $('#avatar');
  fallback.textContent = (user.name || 'T').slice(0, 1).toUpperCase();
  if (user.avatar) {
    avatar.src = user.avatar;
    avatar.alt = user.name || '';
    avatar.onload = () => avatar.classList.add('ok');
    avatar.onerror = () => avatar.classList.remove('ok');
  } else {
    avatar.classList.remove('ok');
    avatar.removeAttribute('src');
  }

  const metaParts = [];
  if (user.mobile) metaParts.push(user.mobile);
  else if (user.email) metaParts.push(user.email);
  if (user.region) metaParts.push(user.region);
  if (user.registerTime) metaParts.push(`注册于 ${formatDate(user.registerTime)}`);
  $('#userMeta').textContent = metaParts.join(' · ') || '账号信息暂不可用';

  const copyUser = $('#copyUserId');
  if (user.userId) {
    copyUser.hidden = false;
    copyUser.dataset.copy = user.userId;
    copyUser.title = `User ID：${user.userId}`;
  } else {
    copyUser.hidden = true;
  }

  const badge = $('#planBadge');
  badge.textContent = plan?.planName || (user.name ? '未同步套餐' : '未同步');
  badge.classList.toggle('free', !plan || plan.planName === 'Free');
}

function renderSummary() {
  const credits = state.data?.credits || {};
  const plan = state.data?.plan;
  $('#todayCredits').textContent = formatCredits(credits.today ?? 0);
  $('#weekCredits').textContent = formatCredits(credits.last7 ?? 0);
  const balance = plan?.totalBalance ?? (plan?.remaining === -1 ? -1 : plan?.remaining);
  $('#balanceCredits').textContent = balance == null ? '—' : formatCredits(balance);
  $('#todaySessions').textContent = `${credits.sessionCount ?? 0} 个会话 · ${credits.turnCount ?? 0} 轮消耗 · 累计 ${formatCredits(
    credits.total ?? 0
  )} 积分`;
  $('#weekFoot').textContent = credits.last30 ? `近 30 天消耗 ${formatCredits(credits.last30)} 积分` : '暂无 30 天数据';
  $('#balanceFoot').textContent = plan
    ? plan.limit === -1
      ? '当前套餐额度不限量'
      : plan.limit
        ? `套餐额度 ${formatCredits(plan.limit)} · 已用 ${formatCredits(plan.used)}`
        : '已同步官方套餐数据'
    : '同步后显示套餐余额';
}

function renderChart() {
  const scope = usageScopeId();
  const project = focusedProject();
  const globalSeries = state.data?.credits?.series ?? [];
  const projectSeries = scope ? state.data?.credits?.seriesByProject?.[scope] : null;
  let series = globalSeries;
  if (scope) {
    const byDate = new Map((projectSeries || []).map((item) => [item.date, Number(item.credits) || 0]));
    series = globalSeries.map((item) => ({ date: item.date, credits: byDate.get(item.date) || 0 }));
  }
  const chart = $('#chart');
  const values = series.map((item) => Number(item.credits) || 0);
  const max = Math.max(...values, 0);
  const scopeLabel = scope ? `项目「${project?.name || '未归属'}」` : '全部项目';
  if (!series.length || max === 0) {
    chart.innerHTML = `<div class="chart-empty">${
      scope ? `「${escapeHtml(project?.name || '未归属')}」近 14 天暂无积分消耗` : '暂无积分消耗数据，同步后自动生成趋势'
    }</div>`;
    $('#chartSub').textContent = scope ? `近 14 天共 0 积分 · ${scopeLabel}` : '数据来自本地 SQLite 缓存';
    return;
  }

  const width = 760;
  const height = 190;
  const pad = { top: 18, right: 18, bottom: 30, left: 46 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
  const stepUnit = magnitude / 2;
  const niceMax = Math.max(Math.ceil(max / stepUnit) * stepUnit, 1);

  const points = values.map((value, index) => ({
    x: pad.left + (series.length === 1 ? innerW / 2 : (index * innerW) / (series.length - 1)),
    y: pad.top + innerH - (value / niceMax) * innerH,
    value,
    date: series[index].date
  }));

  let line = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let index = 1; index < points.length; index += 1) {
    const prev = points[index - 1];
    const current = points[index];
    const midX = (prev.x + current.x) / 2;
    line += ` C ${midX.toFixed(2)} ${prev.y.toFixed(2)} ${midX.toFixed(2)} ${current.y.toFixed(
      2
    )} ${current.x.toFixed(2)} ${current.y.toFixed(2)}`;
  }
  const baseline = pad.top + innerH;
  const area = `${line} L ${points[points.length - 1].x.toFixed(2)} ${baseline} L ${points[0].x.toFixed(
    2
  )} ${baseline} Z`;

  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((ratio) => {
      const y = pad.top + innerH - ratio * innerH;
      const label = niceMax * ratio;
      return `
        <line x1="${pad.left}" y1="${y.toFixed(2)}" x2="${width - pad.right}" y2="${y.toFixed(2)}" class="chart-grid-line"/>
        <text x="${pad.left - 8}" y="${(y + 3.5).toFixed(2)}" text-anchor="end" class="chart-axis-label">${formatCredits(label)}</text>`;
    })
    .join('');

  const labelIndexes = new Set([0, points.length - 1]);
  for (let index = 3; index < points.length - 1; index += 3) labelIndexes.add(index);
  if (points.length - 1 - Math.max(...[...labelIndexes].filter((i) => i < points.length - 1)) < 2) {
    labelIndexes.delete(points.length - 1);
  }
  const xLabels = points
    .map((point, index) => {
      if (!labelIndexes.has(index)) return '';
      return `<text x="${point.x.toFixed(2)}" y="${height - 9}" text-anchor="middle" class="chart-axis-label">${escapeHtml(
        point.date.slice(5)
      )}</text>`;
    })
    .join('');

  const nodes = points
    .map(
      (point) => `
      <g class="chart-node-group">
        <circle cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" r="10" class="chart-hit" tabindex="0"
          aria-label="${escapeHtml(point.date)}：${formatCredits(point.value)} 积分"></circle>
        <circle cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" r="${point.value > 0 ? 3.6 : 2.4}" class="chart-node ${
        point.value > 0 ? '' : 'empty'
      }"></circle>
      </g>`
    )
    .join('');

  chart.innerHTML = `
    <svg class="line-chart" viewBox="0 0 ${width} ${height}" role="group" aria-label="近 14 天积分趋势 · ${escapeHtml(scopeLabel)}">
      <defs>
        <linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2f6bff" stop-opacity="0.20"/>
          <stop offset="100%" stop-color="#2f6bff" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      ${grid}
      <path d="${area}" fill="url(#chartFill)"/>
      <path d="${line}" class="chart-line"/>
      ${nodes}
      ${xLabels}
    </svg>
    <div class="chart-guide" id="chartGuide" hidden></div>
    <div class="chart-tip" id="chartTip" hidden></div>`;

  const tip = chart.querySelector('#chartTip');
  const guide = chart.querySelector('#chartGuide');
  const nodeEls = chart.querySelectorAll('.chart-node');
  const hits = chart.querySelectorAll('.chart-hit');

  const hideTip = () => {
    tip.hidden = true;
    guide.hidden = true;
    nodeEls.forEach((node) => node.classList.remove('active'));
  };

  const showTip = (index) => {
    const point = points[index];
    const box = chart.getBoundingClientRect();
    const left = (point.x / width) * box.width;
    const top = (point.y / height) * box.height;
    const bottom = (baseline / height) * box.height;

    nodeEls.forEach((node) => node.classList.remove('active'));
    nodeEls[index]?.classList.add('active');

    guide.hidden = false;
    guide.style.left = `${left}px`;
    guide.style.top = `${top}px`;
    guide.style.height = `${Math.max(0, bottom - top)}px`;

    tip.hidden = false;
    tip.innerHTML = `<b>${formatCredits(point.value)}</b> 积分<span class="tip-date">${escapeHtml(point.date)}</span>`;
    const below = top < 52;
    tip.classList.toggle('below', below);
    tip.style.top = `${top + (below ? 12 : -10)}px`;
    const half = tip.offsetWidth / 2;
    const maxLeft = Math.max(half + 4, box.width - half - 4);
    tip.style.left = `${Math.min(Math.max(left, half + 4), maxLeft)}px`;
  };

  hits.forEach((hit, index) => {
    hit.addEventListener('mouseenter', () => showTip(index));
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('focus', () => showTip(index));
    hit.addEventListener('blur', hideTip);
    hit.addEventListener('click', () => showTip(index));
  });
  chart.onmouseleave = hideTip;

  const total = values.reduce((sum, value) => sum + value, 0);
  $('#chartSub').textContent = `近 14 天共 ${formatCredits(total)} 积分 · ${scopeLabel}`;
}

function renderPlan() {
  const plan = state.data?.plan;
  const body = $('#planBody');
  const expire = $('#planExpire');
  if (!plan) {
    body.innerHTML = '<div class="empty">暂无套餐数据，点击右上角「同步积分」</div>';
    expire.textContent = '—';
    expire.className = 'pill muted';
    return;
  }
  const rows = [];
  rows.push({ label: '当前套餐', value: plan.planName || '—' });
  if (plan.limit === -1) {
    rows.push({ label: '套餐额度', value: '不限量' });
  } else if (plan.limit != null) {
    rows.push({ label: '套餐额度', value: `${formatCredits(plan.limit)} 积分` });
  }
  if (plan.used != null) rows.push({ label: '套餐已用', value: `${formatCredits(plan.used)} 积分` });
  if (plan.remaining != null && plan.remaining !== -1) rows.push({ label: '套餐剩余', value: `${formatCredits(plan.remaining)} 积分` });
  if (plan.totalBalance != null) rows.push({ label: '账户余额', value: `${formatCredits(plan.totalBalance)} 积分` });
  if (plan.expireAt) rows.push({ label: '到期时间', value: formatDate(plan.expireAt) });

  const progress =
    plan.limit > 0 && plan.used != null
      ? Math.min((Number(plan.used) / Number(plan.limit)) * 100, 100)
      : null;

  const packGroups = new Map();
  for (const pack of plan.packs || []) {
    if (!pack?.name || pack.name === 'Free' || pack.name === plan.planName) continue;
    const group = packGroups.get(pack.name) || { count: 0, limit: 0, remaining: 0, hasLimit: false };
    group.count += 1;
    if (Number.isFinite(Number(pack.limit)) && Number(pack.limit) > 0) {
      group.limit += Number(pack.limit);
      group.hasLimit = true;
    }
    if (Number.isFinite(Number(pack.remaining)) && Number(pack.remaining) > 0) {
      group.remaining += Number(pack.remaining);
    }
    packGroups.set(pack.name, group);
  }
  const benefitText = [...packGroups.entries()]
    .map(([name, group]) => {
      const parts = [`${name} ×${group.count}`];
      if (group.hasLimit) parts.push(`额度 ${formatCredits(group.limit)}`);
      if (group.remaining > 0) parts.push(`剩余 ${formatCredits(group.remaining)}`);
      return `${parts[0]}（${parts.slice(1).join(' · ')}）`;
    })
    .join(' / ');

  body.innerHTML = `
    ${rows
      .map(
        (row) => `<div class="plan-row"><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.value)}</strong></div>`
      )
      .join('')}
    ${progress != null ? `<div class="plan-progress" title="已用 ${progress.toFixed(1)}%"><i style="width:${progress}%"></i></div>` : ''}
    ${
      benefitText
        ? `<div class="plan-row"><span>附加权益</span><strong>${escapeHtml(benefitText)}</strong></div>`
        : ''
    }
  `;
  expire.textContent = plan.expireAt ? `到期 ${formatDate(plan.expireAt)}` : '长期有效';
  expire.className = 'pill ok';
}

function renderProjects() {
  const projects = allProjects();
  const query = state.query;
  const list = els.projectList;
  let matchedProjectCount = 0;
  let matchedSessionCount = 0;

  const visible = [];
  for (const project of projects) {
    const projectMatch = matchesQuery(project.name, query);
    const sessionMatches = (project.sessions || []).filter(
      (session) => matchesQuery(sessionTitle(session), query)
    );
    if (query && !projectMatch && sessionMatches.length === 0) continue;
    matchedProjectCount += 1;
    matchedSessionCount += query && !projectMatch ? sessionMatches.length : project.sessions.length;
    visible.push({ project, projectMatch, sessionMatches });
  }

  els.summary.textContent = query
    ? `${matchedProjectCount} 个项目 · ${matchedSessionCount} 条讨论匹配`
    : `${projects.length} 个项目 · ${projects.reduce((sum, item) => sum + (item.sessions?.length || 0), 0)} 条讨论`;

  if (visible.length === 0) {
    list.innerHTML = `<div class="empty">没有匹配「${escapeHtml(query)}」的项目或讨论</div>`;
    return;
  }

  list.innerHTML = visible
    .map(({ project, projectMatch, sessionMatches }) => {
      // 搜索时临时展开匹配项，但不写入 expanded，退出搜索后保持原有展开状态
      const open = query ? true : state.expanded.has(project.id);
      const active = state.selectedProjectId === project.id;
      const sessions =
        query && !projectMatch ? sessionMatches : project.sessions || [];
      const showSessions = open ? sessions : [];
      return `
        <div class="project-item ${open ? 'open' : ''} ${active ? 'active' : ''}" data-project-id="${project.id}" role="listitem">
          <button class="project-row" type="button" data-project-toggle="${project.id}">
            <svg class="caret" viewBox="0 0 20 20"><path d="M7 4.6 12.4 10 7 15.4 5.9 14.3 10.2 10 5.9 5.7 7 4.6Z"/></svg>
            <span class="project-name">${highlight(project.name, query)}</span>
            <span class="project-badges">
              <span class="badge session">${project.sessions?.length || 0} 讨论</span>
              ${project.credits ? `<span class="badge credit" title="${project.creditsEstimated ? '项目累计积分（向上取整），部分轮次按会话时间窗口估算' : '项目累计积分（向上取整），按日志 turn 映射精确统计'}">${project.creditsEstimated ? '≈' : ''}${formatCreditsCeil(project.credits)} 积分</span>` : ''}
            </span>
          </button>
          <div class="project-meta">
            <span class="${project.exists === false ? 'folder-missing' : ''}" title="${escapeHtml(project.folder)}">${escapeHtml(project.folder || '—')}</span>
            <button class="mini-copy" type="button" data-copy="${escapeHtml(project.folder || '')}" title="复制路径">
              <svg viewBox="0 0 20 20"><path d="M7 3h8a2 2 0 0 1 2 2v8h-2V5H7V3Zm-2 4h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm0 2v8h8V9H5Z"/></svg>
            </button>
          </div>
          <div class="session-list">
            ${
              showSessions.length === 0
                ? `<div class="session-empty">${project.sessions?.length ? '没有匹配的讨论' : '暂无讨论记录'}</div>`
                : showSessions
                    .map(
                      (session) => `
                <button class="session-row ${session.isCurrent ? 'current' : ''}" type="button" data-project-id="${project.id}" data-session-id="${session.id}">
                  <span class="session-title">${session.isCurrent ? '<span class="dot"></span>' : ''}${highlight(sessionTitle(session), query)}</span>
                  <span class="session-credit ${Number(session.credits) ? '' : 'zero'}" title="${
                    session.creditsEstimated ? '按会话时间窗口估算' : ''
                  }">${session.creditsEstimated && Number(session.credits) ? '≈' : ''}${
                    session.credits == null ? '—' : formatCredits(session.credits)
                  }</span>
                </button>`
                    )
                    .join('')
            }
          </div>
        </div>`;
    })
    .join('');
}

function renderDetail() {
  const projects = allProjects();
  const project = projects.find((item) => item.id === state.selectedProjectId);
  const nameEl = $('#detailName');
  const pathEl = $('#detailPath');
  const body = $('#detailBody');
  const badge = $('#detailBadge');
  const copyPath = $('#copyPathBtn');

  if (!project) {
    nameEl.textContent = '项目详情';
    pathEl.textContent = '从左侧选择项目查看讨论贴';
    body.innerHTML = '<div class="empty">左侧项目按最近活动排序展示，点击即可展开会话。</div>';
    badge.hidden = true;
    copyPath.hidden = true;
    return;
  }

  nameEl.textContent = project.name;
  pathEl.textContent = project.folder || '—';
  badge.hidden = false;
  badge.textContent = `${project.sessions?.length || 0} 条讨论 · ${project.creditsEstimated ? '≈' : ''}${formatCreditsCeil(project.credits || 0)} 积分`;
  if (project.isPseudo || !project.folder) {
    copyPath.hidden = true;
  } else {
    copyPath.hidden = false;
    copyPath.dataset.copy = project.folder;
  }

  if (!project.sessions || project.sessions.length === 0) {
    body.innerHTML = '<div class="empty">这个项目还没有可展示的讨论记录。同步积分后会自动归集。</div>';
    return;
  }

  const rows = project.sessions
    .map(
      (session) => `
      <tr data-session-row="${session.id}">
        <td class="title-cell">${session.isCurrent ? '<span class="current-tag">当前</span>' : ''}${escapeHtml(
          sessionTitle(session)
        )}</td>
        <td class="time">${escapeHtml(formatTime(session.createdAt || session.updatedAt))}</td>
        <td class="credits" title="${session.creditsEstimated ? '按会话时间窗口估算' : ''}">${
          session.creditsEstimated && Number(session.credits) ? '≈' : ''
        }${session.credits == null ? '—' : formatCredits(session.credits)}</td>
        <td class="id-cell">
          <span>${escapeHtml(session.id)}</span>
          <button class="mini-copy" type="button" data-copy="${escapeHtml(session.id)}" title="复制 Session ID">
            <svg viewBox="0 0 20 20"><path d="M7 3h8a2 2 0 0 1 2 2v8h-2V5H7V3Zm-2 4h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm0 2v8h8V9H5Z"/></svg>
          </button>
        </td>
      </tr>`
    )
    .join('');

  body.innerHTML = `
    ${project.isPseudo ? '<p class="muted" style="margin:0 0 10px;font-size:12px">这些会话暂时没有关联到本地项目；在 Trae 里打开对应项目后会自动补全。</p>' : ''}
    <div class="table-wrap">
      <table>
        <thead><tr><th>讨论贴</th><th>时间</th><th>积分</th><th>Session ID</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderUsage() {
  const rows = state.data?.usageTurns || [];
  const body = $('#usageBody');
  const count = $('#usageCount');
  const filter = els.usageProjectFilter;
  const scope = usageScopeId();

  if (!rows.length) {
    filter.innerHTML = '<option value="">全部项目</option>';
    filter.disabled = true;
    filter.value = '';
    els.usageReset.hidden = true;
    body.innerHTML = '<div class="empty">暂无积分明细，点击「同步积分」后加载。</div>';
    count.textContent = '—';
    count.className = 'pill muted';
    return;
  }

  const projects = new Map();
  for (const row of rows) {
    const key = row.projectId || '__none';
    if (!projects.has(key)) projects.set(key, row.projectId ? row.projectName || '未命名项目' : '未归属');
  }
  const selected = focusedProject();
  if (scope && !projects.has(scope)) projects.set(scope, selected?.name || '未归属');
  const options = [...projects.entries()].sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'));

  filter.innerHTML =
    '<option value="">全部项目</option>' +
    options
      .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
      .join('');
  filter.value = scope;
  filter.disabled = false;
  els.usageReset.hidden = !scope;

  const filtered = scope
    ? rows.filter((row) => (row.projectId || '__none') === scope)
    : rows;
  const total = filtered.reduce((sum, row) => sum + (Number(row.credits) || 0), 0);
  count.textContent = `${filtered.length} 轮 · ${formatCredits(total)} 积分`;
  count.className = 'pill ok';

  if (scope) {
    $('#usageSub').textContent = `项目「${projects.get(scope) || '未归属'}」· 共 ${filtered.length} 轮 · 已联动上方趋势图`;
  } else {
    $('#usageSub').textContent = `按轮次统计，共 ${rows.length} 轮；点击左侧项目可联动筛选`;
  }

  if (!filtered.length) {
    body.innerHTML = '<div class="empty">该项目暂无积分记录。</div>';
    return;
  }

  body.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>时间</th><th>项目</th><th>内容</th><th>模型</th><th>积分</th><th>轮次 ID</th></tr></thead>
        <tbody>
          ${filtered
            .map(
              (row) => `
            <tr>
              <td class="time">${escapeHtml(formatTime(row.createdAt))}</td>
              <td class="project-cell" title="${escapeHtml(row.projectName || '未归属')}">${escapeHtml(row.projectName || '未归属')}</td>
              <td class="title-cell" title="${escapeHtml(row.title || '')}">${escapeHtml(row.title || '—')}</td>
              <td class="time">${escapeHtml(row.model || '—')}</td>
              <td class="credits">${formatCredits(row.credits)}</td>
              <td class="id-cell">
                <span>${escapeHtml(row.id)}</span>
                <button class="mini-copy" type="button" data-copy="${escapeHtml(row.id)}" title="复制轮次 ID">
                  <svg viewBox="0 0 20 20"><path d="M7 3h8a2 2 0 0 1 2 2v8h-2V5H7V3Zm-2 4h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm0 2v8h8V9H5Z"/></svg>
                </button>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function renderFooter() {
  const meta = state.data?.meta;
  if (!meta) return;
  els.stateStatus.textContent = meta.stateAvailable
    ? `本地项目 ${meta.projectCount} 个 · 会话 ${meta.sessionInfoCount || 0} 个`
    : meta.stateError || '未找到 Trae 本地状态';
  els.brandSub.textContent = meta.stateAvailable
    ? `本地项目 ${meta.projectCount} 个 · 会话 ${meta.sessionInfoCount || 0} 个`
    : '未找到 Trae 状态库';
  $('#dataPath').textContent = meta.usageDb || 'data/trae_pm.sqlite';
  $('#copyDbPath').dataset.copy = meta.usageDb || '';
}

function renderSyncMeta() {
  const credits = state.data?.credits;
  if (!credits) return;
  const last = credits.lastSyncedAt;
  const lastEl = $('#lastSync');
  if (last) {
    lastEl.textContent = `最近同步 ${formatTime(last)}`;
    lastEl.className = 'pill ok';
  } else {
    lastEl.textContent = '尚未同步';
    lastEl.className = 'pill muted';
  }
  els.syncHint.textContent = credits.needLogin
    ? '登录状态已失效，请打开登录窗口'
    : last
      ? `积分数据同步于 ${formatTime(last)}`
      : '尚未同步积分数据';

  if (state.data.sync?.running) {
    showBanner('info', state.data.sync.message || '同步中…', true);
  } else if (credits.needLogin) {
    showBanner('warn', 'Trae 网页登录状态已失效，请点击「打开登录窗口」完成登录后自动同步。');
  } else if (credits.lastSyncError) {
    showBanner('error', `上次同步失败：${credits.lastSyncError}`);
  } else {
    els.syncBanner.hidden = true;
  }
}

function showBanner(type, message, spinner = false) {
  els.syncBanner.hidden = false;
  els.syncBanner.className = `sync-banner ${type === 'info' ? '' : type}`;
  els.syncBanner.innerHTML = `${spinner ? '<span class="spinner"></span>' : ''}<span>${escapeHtml(message)}</span>`;
}

/* ---------------- 交互 ---------------- */

function toggleProject(projectId) {
  if (state.expanded.has(projectId)) state.expanded.delete(projectId);
  else state.expanded.add(projectId);
  setProjectFocus(projectId);
}

function revealProject(projectId) {
  state.query = '';
  els.search.value = '';
  els.clearSearch.hidden = true;
  state.expanded.add(projectId);
  setProjectFocus(projectId);
  requestAnimationFrame(() => {
    const item = els.projectList.querySelector(`.project-item[data-project-id="${projectId}"]`);
    if (!item) return;
    item.scrollIntoView({ block: 'center', behavior: 'smooth' });
    item.style.transition = 'background .3s';
    item.style.background = '#fff8e1';
    setTimeout(() => {
      item.style.background = '';
    }, 1200);
  });
}

function selectSession(projectId, sessionId) {
  state.selectedSessionId = sessionId;
  state.expanded.add(projectId);
  setProjectFocus(projectId);
  requestAnimationFrame(() => {
    const row = document.querySelector(`[data-session-row="${sessionId}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.style.transition = 'background .3s';
      row.style.background = '#fff8e1';
      setTimeout(() => {
        row.style.background = '';
      }, 1200);
    }
  });
}

function bindEvents() {
  els.search.addEventListener('input', () => {
    state.query = els.search.value.trim();
    els.clearSearch.hidden = !els.search.value;
    renderProjects();
  });

  els.search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const first = els.projectList.querySelector('.project-row');
      if (first) first.click();
    }
    if (event.key === 'Escape') {
      els.search.value = '';
      state.query = '';
      els.clearSearch.hidden = true;
      renderProjects();
      els.search.blur();
    }
  });

  els.clearSearch.addEventListener('click', () => {
    els.search.value = '';
    state.query = '';
    els.clearSearch.hidden = true;
    renderProjects();
    els.search.focus();
  });

  els.expandAll.addEventListener('click', () => {
    for (const project of allProjects()) state.expanded.add(project.id);
    renderProjects();
  });

  els.collapseAll.addEventListener('click', () => {
    state.expanded.clear();
    renderProjects();
  });

  els.usageProjectFilter.addEventListener('change', () => {
    const value = els.usageProjectFilter.value;
    if (!value) clearProjectFocus();
    else setProjectFocus(value === '__none' ? UNMATCHED_ID : value);
  });

  els.focusReset.addEventListener('click', clearProjectFocus);
  els.usageReset.addEventListener('click', clearProjectFocus);

  els.projectList.addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy) {
      event.stopPropagation();
      copyText(copy.dataset.copy);
      return;
    }
    const session = event.target.closest('.session-row');
    if (session) {
      event.stopPropagation();
      selectSession(session.dataset.projectId, session.dataset.sessionId);
      return;
    }
    const row = event.target.closest('.project-row');
    if (row) {
      if (state.query) revealProject(row.dataset.projectToggle);
      else toggleProject(row.dataset.projectToggle);
    }
  });

  els.projectList.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const session = event.target.closest('.session-row');
    if (session) {
      event.preventDefault();
      selectSession(session.dataset.projectId, session.dataset.sessionId);
    }
  });

  document.addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy && !els.projectList.contains(copy)) {
      copyText(copy.dataset.copy);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== els.search && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
      event.preventDefault();
      els.search.focus();
    }
  });

  $('#refreshBtn').addEventListener('click', () => {
    els.stateStatus.textContent = '刷新中…';
    loadOverview();
  });

  els.syncBtn.addEventListener('click', () => startSync(true));
  els.loginBtn.addEventListener('click', () => openLogin());
}

async function openLogin() {
  if (state.data?.sync?.running) return;
  els.loginBtn.disabled = true;
  showBanner('info', '正在打开浏览器登录窗口，请稍候…', true);
  try {
    const response = await fetch('/api/login/open', { method: 'POST' });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.message || `HTTP ${response.status}`);
    showBanner(
      'warn',
      '登录窗口已打开，请在浏览器中完成登录；关闭该窗口即取消登录，登录成功后会自动同步积分。'
    );
    startPolling();
  } catch (error) {
    els.loginBtn.disabled = false;
    showBanner('error', `打开登录窗口失败：${error.message}`);
  }
}

async function startSync(headless) {
  if (state.data?.sync?.running) return;
  els.syncBtn.disabled = true;
  showBanner('info', headless ? '正在启动浏览器同步积分…' : '正在打开登录窗口…', true);
  try {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ headless })
    });
    if (!response.ok && response.status !== 202) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.message || `HTTP ${response.status}`);
    }
    startPolling();
  } catch (error) {
    els.syncBtn.disabled = false;
    showBanner('error', `同步启动失败：${error.message}`);
  }
}

function startPolling() {
  if (state.polling) return;
  els.syncBtn.disabled = true;
  state.polling = setInterval(async () => {
    try {
      const response = await fetch('/api/sync/status', { cache: 'no-store' });
      const payload = await response.json();
      const sync = payload.sync || {};
      if (sync.running) {
        showBanner('info', sync.message || '同步中…', true);
        return;
      }
      clearInterval(state.polling);
      state.polling = null;
      els.syncBtn.disabled = false;
      els.loginBtn.disabled = false;
      if (sync.phase === 'done') {
        toast(sync.message || '同步完成');
      } else if (sync.needLogin) {
        els.loginBtn.hidden = false;
      } else if (sync.error) {
        toast(`同步失败：${sync.error}`);
      }
      await loadOverview();
    } catch {
      clearInterval(state.polling);
      state.polling = null;
      els.syncBtn.disabled = false;
      els.loginBtn.disabled = false;
    }
  }, 1500);
}

bindEvents();
loadOverview();

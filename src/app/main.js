import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Context Meter', version: '0.3.2' }, {});

let currentData = null;
let recentConversationsCache = [];
let groupedConversationsCache = { projects: [], conversations: [] };
let hasUncachedTitles = false;
let sidecarSyncState = { active: false, hasCredentials: false, lastSyncAt: null, pending: false };
let pendingSyncFollowUpTimer = null;
let pendingSyncRetries = 0;
let canSendMessage = false;
let lockedConversationId = '';
let isLocked = false;
let isExpanded = false;
let isSwitcherOpen = false;
let switcherSearchQuery = '';
let collapsedProjects = new Set();
let selectedLimitOverride = 0; // 0 = Auto
let selectedSweetSpot = 200_000;
let settingsHydrated = false;
let autoRefreshTimer = null;
let pollTickCount = 0;
let inFlightCount = 0;
let latestRequestSeq = 0;
let preferredRefreshTool = 'app_refresh_usage';

const POLL_INTERVAL_MS = 3000;

const els = {
  errorBanner: document.getElementById('error-banner'),
  mainContent: document.getElementById('main-content'),
  emptyState: document.getElementById('empty-state'),

  sessionPill: document.getElementById('session-pill'),
  liveDot: document.getElementById('live-dot'),
  sessionTitle: document.getElementById('session-title'),
  lockBtn: document.getElementById('lock-btn'),
  expandBtn: document.getElementById('expand-btn'),
  detailsPanel: document.getElementById('details-panel'),

  switcherDrawer: document.getElementById('switcher-drawer'),
  switcherSearch: document.getElementById('switcher-search'),
  switcherSearchClear: document.getElementById('switcher-search-clear'),
  switcherList: document.getElementById('switcher-list'),
  switchConvBtn: document.getElementById('switch-conv-btn'),

  statusBadge: document.getElementById('status-badge'),
  speedPill: document.getElementById('speed-pill'),
  percentValue: document.getElementById('percent-value'),
  ratioText: document.getElementById('ratio-text'),
  modelChip: document.getElementById('model-chip'),
  barCached: document.getElementById('bar-cached'),
  barUncached: document.getElementById('bar-uncached'),
  sweetspotMarker: document.getElementById('sweetspot-marker'),

  compactAlert: document.getElementById('compact-alert'),
  compactAlertText: document.getElementById('compact-alert-text'),
  copyCompactBtn: document.getElementById('copy-compact-btn'),

  miniCache: document.getElementById('mini-cache'),
  miniBurnWrap: document.getElementById('mini-burn-wrap'),
  miniBurn: document.getElementById('mini-burn'),
  miniRunwayWrap: document.getElementById('mini-runway-wrap'),
  miniRunwayLabel: document.getElementById('mini-runway-label'),
  miniRunway: document.getElementById('mini-runway'),
  miniTurns: document.getElementById('mini-turns'),
  miniOutput: document.getElementById('mini-output'),

  autoToggle: document.getElementById('auto-toggle'),
  refreshBtn: document.getElementById('refresh-btn'),
  exportBtn: document.getElementById('export-btn'),
  modeHint: document.getElementById('mode-hint'),
  updatedAt: document.getElementById('updated-at'),

  sweetspotSelect: document.getElementById('sweetspot-select'),
  limitSelect: document.getElementById('limit-select'),

  kpiCurrent: document.getElementById('kpi-current'),
  kpiRemaining: document.getElementById('kpi-remaining'),
  kpiCacheLatest: document.getElementById('kpi-cache-latest'),
  kpiCacheSaved: document.getElementById('kpi-cache-saved'),
  kpiBurn: document.getElementById('kpi-burn'),
  kpiRunway: document.getElementById('kpi-runway'),
  kpiSpeed: document.getElementById('kpi-speed'),
  kpiSpeedSub: document.getElementById('kpi-speed-sub'),
  kpiTotalOutput: document.getElementById('kpi-total-output'),
  kpiTurns: document.getElementById('kpi-turns'),

  chartContainer: document.getElementById('chart-container'),
  chartTooltip: document.getElementById('chart-tooltip'),
  attributionList: document.getElementById('attribution-list'),
  attributionEmpty: document.getElementById('attribution-empty'),
  spikesBody: document.getElementById('spikes-body'),
  spikesEmpty: document.getElementById('spikes-empty'),
  modelCountHint: document.getElementById('model-count-hint'),
  modelsBody: document.getElementById('models-body'),
  cacheBreaksOk: document.getElementById('cache-breaks-ok'),
  cacheBreaksTable: document.getElementById('cache-breaks-table'),
  cacheBreaksBody: document.getElementById('cache-breaks-body'),
};

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtCompact(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function fmtRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return `${Math.floor(diffDay / 30)}mo`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function setBusyLabel(label) {
  els.refreshBtn.textContent = label || '刷新';
}

function showError(msg) {
  if (!msg) {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = '';
  } else {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = msg;
  }
}

function hydrateSettings(settings) {
  if (!settings || settingsHydrated) return;
  settingsHydrated = true;

  if (typeof settings.sweetSpotTokens === 'number') {
    selectedSweetSpot = settings.sweetSpotTokens;
    els.sweetspotSelect.value = String(selectedSweetSpot);
  }
  if (typeof settings.contextLimitOverride === 'number') {
    selectedLimitOverride = settings.contextLimitOverride;
    els.limitSelect.value = String(selectedLimitOverride);
  }
  if (typeof settings.autoRefresh === 'boolean') {
    els.autoToggle.checked = settings.autoRefresh;
    if (settings.autoRefresh) startAutoRefresh();
    else stopAutoRefresh();
  }
  if (Array.isArray(settings.collapsedProjects)) {
    collapsedProjects = new Set(settings.collapsedProjects);
  }
}

async function persistSettingsPatch(patch) {
  try {
    await app.callServerTool({
      name: 'app_save_settings',
      arguments: patch,
    });
  } catch {
    // Non-fatal if settings save fails
  }
}

function syncExpandedUI() {
  els.detailsPanel.hidden = !isExpanded;
  els.expandBtn.textContent = isExpanded ? '精简模式 ▴' : '展开明细 ▾';
}

function syncSwitcherUI() {
  els.switcherDrawer.hidden = !isSwitcherOpen;
  if (isSwitcherOpen) {
    renderSwitcherList(
      groupedConversationsCache,
      recentConversationsCache,
      currentData?.conversationId || '',
    );
  }
}

function syncLockUI() {
  els.sessionPill.classList.toggle('locked', isLocked);
  els.lockBtn.classList.toggle('locked', isLocked);
  els.lockBtn.textContent = isLocked ? '🔒' : '🔄';
  els.modeHint.textContent = isLocked ? '已锁定' : '跟随最新';
  if (currentData?.found) {
    const shortId = currentData.conversationId.slice(0, 8);
    const projectPrefix = currentData.projectName ? `${currentData.projectName} / ` : '';
    els.sessionTitle.textContent = currentData.title || shortId;
    els.sessionPill.title = `${projectPrefix}${currentData.title || shortId} — 点击展开切换会话`;
    els.lockBtn.title = isLocked
      ? `已锁定会话 ${shortId}（点击解锁并跟随最新活跃会话）`
      : `当前跟随最新活跃会话（点击锁定到 ${shortId}）`;
  }
}

function syncLiveDot() {
  const active = Boolean(autoRefreshTimer);
  els.liveDot.classList.toggle('pulsing', active);
  els.liveDot.classList.toggle('paused', !active);
}

function startAutoRefresh() {
  stopAutoRefresh();
  autoRefreshTimer = setInterval(() => {
    pollTickCount += 1;
    const includeRecent = isSwitcherOpen && pollTickCount % 3 === 0;
    fetchUsage({ includeRecent, silent: true, force: false });
  }, POLL_INTERVAL_MS);
  syncLiveDot();
}

function stopAutoRefresh() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  syncLiveDot();
}

const FOLDER_SVG = `<svg class="folder-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2A1.2 1.2 0 0 1 3 3h3.1l1.4 1.5H13a1.2 1.2 0 0 1 1.2 1.2v6.1A1.2 1.2 0 0 1 13 13H3a1.2 1.2 0 0 1-1.2-1.2V4.2z"/></svg>`;

function renderConvRow(c, activeId) {
  const isCurrent = c.id === activeId;
  const label = c.title || c.id.slice(0, 8);
  const relTime = fmtRelativeTime(c.updatedAt);
  const pct = `${Number(c.utilizationPercent || 0).toFixed(1)}%`;
  const usageTip = `${fmtCompact(c.currentContextTokens)} / ${fmtCompact(c.contextLimit)} (${pct}) · ${c.turnCount} turns`;
  return `
    <button type="button" class="switcher-item ${isCurrent ? 'active' : ''}" data-conv-id="${escapeHtml(c.id)}" title="${escapeHtml(label)}&#10;${escapeHtml(usageTip)}">
      <span class="switcher-item-title">${escapeHtml(label)}</span>
      <span class="switcher-item-right">
        <span class="switcher-usage-tag">${escapeHtml(pct)}</span>
        <span class="switcher-time">${escapeHtml(relTime)}</span>
      </span>
    </button>
  `;
}

function renderSwitcherList(grouped, fallbackList, activeId) {
  const query = switcherSearchQuery.trim().toLowerCase();
  const rawProjects = Array.isArray(grouped?.projects) ? grouped.projects : [];
  const rawStandalone = Array.isArray(grouped?.conversations)
    ? grouped.conversations
    : Array.isArray(fallbackList)
      ? fallbackList
      : [];

  const projects = rawProjects
    .map((proj) => {
      if (!query) return proj;
      const projMatches = (proj.projectName || '').toLowerCase().includes(query);
      const filteredConvs = projMatches
        ? proj.conversations
        : proj.conversations.filter((c) => (c.title || '').toLowerCase().includes(query));
      return { ...proj, conversations: filteredConvs };
    })
    .filter((proj) => proj.conversations.length > 0);

  const standalone = query
    ? rawStandalone.filter((c) => (c.title || '').toLowerCase().includes(query))
    : rawStandalone;

  let html = '';

  if (projects.length > 0) {
    html += `<div class="sidebar-section-header"><span>Projects</span></div>`;
    for (const proj of projects) {
      const isCollapsed = !query && collapsedProjects.has(proj.projectId);
      const chevron = isCollapsed ? '▸' : '▾';
      html += `
        <div class="sidebar-group">
          <button type="button" class="project-row-btn" data-toggle-project="${escapeHtml(proj.projectId)}">
            <span class="project-row-left">
              <span class="project-chevron">${chevron}</span>
              ${FOLDER_SVG}
              <span>${escapeHtml(proj.projectName || proj.projectId.slice(0, 8))}</span>
            </span>
            <span class="project-count">${proj.conversations.length}</span>
          </button>
          ${
            isCollapsed
              ? ''
              : `<div class="project-children">${proj.conversations.map((c) => renderConvRow(c, activeId)).join('')}</div>`
          }
        </div>
      `;
    }
  }

  if (standalone.length > 0 || projects.length === 0) {
    html += `<div class="sidebar-section-header"><span>Conversations</span></div>`;
    if (standalone.length === 0) {
      html += `<div class="muted-center">${query ? '没有匹配的会话' : '暂无本地会话'}</div>`;
    } else {
      html += `<div class="sidebar-group">${standalone.map((c) => renderConvRow(c, activeId)).join('')}</div>`;
    }
  }

  const followActiveClass = !isLocked ? 'active' : '';
  const sidecarWorking = Boolean(sidecarSyncState.active && sidecarSyncState.hasCredentials);
  let syncRow = '';
  if (sidecarWorking && (sidecarSyncState.pending || hasUncachedTitles)) {
    syncRow = `
      <div class="switcher-item switcher-follow-btn" style="cursor: default; opacity: 0.78;">
        <span class="switcher-item-title">⏳ 正在后台同步官方侧边栏标题…</span>
        <span class="switcher-time">自动</span>
      </div>
    `;
  } else if (!sidecarWorking && hasUncachedTitles && canSendMessage) {
    syncRow = `
      <button type="button" class="switcher-item switcher-follow-btn" data-action="sync-titles" title="后台同步服务未就绪，可手动调用当前会话 Agent 拉取精确侧边栏标题">
        <span class="switcher-item-title">✨ 同步官方侧边栏标题</span>
        <span class="switcher-time">手动</span>
      </button>
    `;
  }
  html += `
    <div class="switcher-footer">
      <button type="button" class="switcher-item switcher-follow-btn ${followActiveClass}" data-action="follow">
        <span class="switcher-item-title">🔄 自动跟随最新活跃会话</span>
        <span class="switcher-time">${!isLocked ? '当前' : ''}</span>
      </button>
      ${syncRow}
    </div>
  `;

  els.switcherList.innerHTML = html;
}

function renderChart(turns) {
  if (!Array.isArray(turns) || turns.length === 0) {
    els.chartContainer.innerHTML = '<div class="muted-center">暂无模型轮次数据</div>';
    return;
  }

  const containerW = els.chartContainer.clientWidth || 600;
  const width = Math.max(420, Math.min(1100, Math.round(containerW)));
  const height = 180;
  const padLeft = 48;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxTokens = Math.max(1, ...turns.map((t) => t.inputTokens));
  const barSlot = plotW / turns.length;
  const barW = Math.max(4, Math.min(26, barSlot * 0.68));

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
    const y = padTop + plotH * (1 - frac);
    const val = fmtCompact(Math.round(maxTokens * frac));
    return `
      <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="chart-grid" />
      <text x="${padLeft - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="chart-axis-text">${val}</text>
    `;
  });

  const labelStep = Math.max(1, Math.ceil(turns.length / 8));
  const bars = turns.map((t, idx) => {
    const x = padLeft + idx * barSlot + (barSlot - barW) / 2;
    const totalH = (t.inputTokens / maxTokens) * plotH;
    const cachedH = (t.cacheReadTokens / maxTokens) * plotH;
    const uncachedH = Math.max(0, totalH - cachedH);

    const yTotal = padTop + plotH - totalH;
    const yCached = padTop + plotH - cachedH;

    const showXLabel = idx === 0 || idx === turns.length - 1 || (idx + 1) % labelStep === 0;
    const xLabel = showXLabel
      ? `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle" class="chart-axis-text">T${t.turnIndex}</text>`
      : '';

    return `
      <g class="chart-bar-group" data-idx="${idx}">
        <rect x="${(padLeft + idx * barSlot).toFixed(1)}" y="${padTop}" width="${barSlot.toFixed(1)}" height="${plotH}" fill="transparent" />
        <rect x="${x.toFixed(1)}" y="${yTotal.toFixed(1)}" width="${barW.toFixed(1)}" height="${uncachedH.toFixed(1)}" rx="2" class="bar-uncached-fill" />
        <rect x="${x.toFixed(1)}" y="${yCached.toFixed(1)}" width="${barW.toFixed(1)}" height="${cachedH.toFixed(1)}" rx="2" class="bar-cached-fill" />
        ${xLabel}
      </g>
    `;
  });

  els.chartContainer.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="Per-turn context growth chart">
      ${gridLines.join('')}
      ${bars.join('')}
    </svg>
  `;

  const groups = els.chartContainer.querySelectorAll('.chart-bar-group');
  groups.forEach((g) => {
    g.addEventListener('mouseenter', (ev) => {
      const idx = Number(g.getAttribute('data-idx'));
      const t = turns[idx];
      if (!t) return;
      const deltaSign = t.deltaInputTokens >= 0 ? '+' : '';
      const toolsStr =
        t.triggeredByTools && t.triggeredByTools.length > 0
          ? `<div class="tt-row"><span>触发工具</span><span>${escapeHtml(t.triggeredByTools.join(', '))}</span></div>`
          : '';
      const speedStr =
        t.tokensPerSec !== null && t.tokensPerSec !== undefined
          ? `<div class="tt-row"><span>生成速率</span><strong>${t.tokensPerSec} t/s (${t.durationSec}s)</strong></div>`
          : '';
      els.chartTooltip.innerHTML = `
        <div class="tt-title">Turn ${t.turnIndex} · ${escapeHtml(t.model)}</div>
        <div class="tt-row"><span>Context</span><strong>${fmtNum(t.inputTokens)}</strong></div>
        <div class="tt-row"><span>Cache Hit</span><span>${fmtNum(t.cacheReadTokens)} (${t.cacheHitRate}%)</span></div>
        <div class="tt-row"><span>Uncached</span><span>${fmtNum(t.uncachedInputTokens)}</span></div>
        <div class="tt-row"><span>Output</span><span>${fmtNum(t.outputTokens)}</span></div>
        ${speedStr}
        <div class="tt-row"><span>Δ Context</span><span>${deltaSign}${fmtNum(t.deltaInputTokens)}</span></div>
        ${toolsStr}
      `;
      els.chartTooltip.hidden = false;
      positionTooltip(ev);
    });
    g.addEventListener('mousemove', positionTooltip);
    g.addEventListener('mouseleave', () => {
      els.chartTooltip.hidden = true;
    });
  });
}

function positionTooltip(ev) {
  const wrap = els.chartContainer.getBoundingClientRect();
  const tt = els.chartTooltip;
  let left = ev.clientX - wrap.left + 10;
  let top = ev.clientY - wrap.top - 10;
  if (left + tt.offsetWidth > wrap.width) {
    left = Math.max(4, ev.clientX - wrap.left - tt.offsetWidth - 10);
  }
  if (top + tt.offsetHeight > wrap.height) {
    top = Math.max(4, wrap.height - tt.offsetHeight - 4);
  }
  tt.style.left = `${left}px`;
  tt.style.top = `${Math.max(4, top)}px`;
}

function renderToolAttribution(items) {
  if (!Array.isArray(items) || items.length === 0) {
    els.attributionList.innerHTML = '';
    els.attributionEmpty.hidden = false;
    return;
  }
  els.attributionEmpty.hidden = true;
  const maxPct = Math.max(1, items[0].percent || 1);
  els.attributionList.innerHTML = items
    .map((item) => {
      const barWidth = Math.max(4, Math.min(100, (item.percent / maxPct) * 100));
      return `
        <div class="attr-row">
          <div class="attr-head">
            <span class="tool-pill">${escapeHtml(item.tool)}</span>
            <span class="attr-meta">+${fmtCompact(item.tokens)} (${item.percent}%) · ${item.callCount} 次</span>
          </div>
          <div class="attr-track">
            <div class="attr-fill" style="width: ${barWidth.toFixed(1)}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderSpikes(spikes) {
  if (!Array.isArray(spikes) || spikes.length === 0) {
    els.spikesBody.innerHTML = '';
    els.spikesEmpty.hidden = false;
    return;
  }
  els.spikesEmpty.hidden = true;
  els.spikesBody.innerHTML = spikes
    .map((s) => {
      const tools =
        s.triggeredByTools && s.triggeredByTools.length > 0
          ? s.triggeredByTools.map((t) => `<span class="tool-pill">${escapeHtml(t)}</span>`).join(' ')
          : '<span class="muted">用户输入</span>';
      return `
        <tr>
          <td><strong>T${s.turnIndex}</strong></td>
          <td class="num spike-delta">+${fmtNum(s.deltaInputTokens)}</td>
          <td class="num">${fmtNum(s.inputTokens)}</td>
          <td>${tools}</td>
        </tr>
      `;
    })
    .join('');
}

function renderModelsAndCacheBreaks(models, breaks) {
  const mList = Array.isArray(models) ? models : [];
  els.modelCountHint.textContent = mList.length > 1 ? `已使用 ${mList.length} 个模型` : '';
  els.modelsBody.innerHTML = mList
    .map(
      (m) => `
      <tr>
        <td><span class="tool-pill">${escapeHtml(m.model)}</span></td>
        <td class="num">${m.turns}</td>
        <td class="num">${m.avgTokensPerSec !== null && m.avgTokensPerSec !== undefined ? `${m.avgTokensPerSec} t/s` : '—'}</td>
        <td class="num">${m.cacheHitRate}%</td>
        <td class="num">${fmtCompact(m.outputTokens)}</td>
      </tr>
    `,
    )
    .join('');

  const bList = Array.isArray(breaks) ? breaks : [];
  if (bList.length === 0) {
    els.cacheBreaksOk.hidden = false;
    els.cacheBreaksTable.hidden = true;
    els.cacheBreaksBody.innerHTML = '';
  } else {
    els.cacheBreaksOk.hidden = true;
    els.cacheBreaksTable.hidden = false;
    els.cacheBreaksBody.innerHTML = bList
      .map(
        (b) => `
        <tr>
          <td><strong>T${b.turnIndex}</strong></td>
          <td class="num"><span class="break-badge">${b.prevHitRate}% → ${b.currHitRate}%</span></td>
          <td>${escapeHtml(b.reason)}</td>
        </tr>
      `,
      )
      .join('');
  }
}

function buildMarkdownReport(data) {
  if (!data?.found) return 'No context usage data available.';
  const projectPrefix = data.projectName ? `[${data.projectName}] ` : '';
  const lines = [
    `## Context Meter Report — ${projectPrefix}${data.title}`,
    `- **Conversation ID**: \`${data.conversationId}\``,
    `- **Current Context**: ${fmtNum(data.currentContextTokens)} / ${fmtNum(data.contextLimit)} tokens (${data.utilizationPercent}% · ${data.healthStatus})`,
    `- **Model**: \`${data.latestModel}\` | **Turns**: ${data.turnCount}`,
    `- **Prompt Cache**: ${data.latestCacheHitRate}% latest / ${data.overallCacheHitRate}% overall (saved ${fmtCompact(data.totalCacheReadTokens)} input tokens)`,
    data.tokenSpeed?.latestTps != null
      ? `- **Token Speed**: ${data.tokenSpeed.latestTps} t/s latest (avg ${data.tokenSpeed.overallAvgTps ?? '—'} t/s, peak ${data.tokenSpeed.peakTps ?? '—'} t/s)`
      : null,
    `- **Burn Rate**: +${fmtCompact(data.burnRate?.avgDeltaRecent || 0)}/turn`,
    `- **Cumulative**: ${fmtNum(data.totalInputTokens)} input + ${fmtNum(data.totalOutputTokens)} output`,
  ].filter(Boolean);
  if (data.toolAttribution?.length) {
    lines.push('', '### Tool Context Attribution');
    for (const item of data.toolAttribution.slice(0, 5)) {
      lines.push(`- \`${item.tool}\`: +${fmtNum(item.tokens)} tokens (${item.percent}%, ${item.callCount} calls)`);
    }
  }
  return lines.join('\n');
}

function render(data, { fromToolPush = false } = {}) {
  if (!data) return;
  currentData = data;

  if (data.settings) {
    hydrateSettings(data.settings);
  }

  if (fromToolPush) {
    if (data.viewMode === 'expanded') {
      isExpanded = true;
    } else if (data.viewMode === 'compact') {
      isExpanded = false;
    }
    syncExpandedUI();

    if (data.bindingMode === 'locked' && data.conversationId) {
      isLocked = true;
      lockedConversationId = data.conversationId;
    }
  }

  if (typeof data.hasUncachedTitles === 'boolean') {
    hasUncachedTitles = data.hasUncachedTitles;
  }
  if (data.sidecarSync && typeof data.sidecarSync === 'object') {
    sidecarSyncState = {
      active: Boolean(data.sidecarSync.active),
      hasCredentials: Boolean(data.sidecarSync.hasCredentials),
      lastSyncAt: data.sidecarSync.lastSyncAt || null,
      pending: Boolean(data.sidecarSync.pending),
    };
  }
  if (fromToolPush) {
    pendingSyncRetries = 0;
  }
  if (
    sidecarSyncState.active &&
    sidecarSyncState.hasCredentials &&
    (sidecarSyncState.pending || hasUncachedTitles) &&
    pendingSyncRetries < 2
  ) {
    if (!pendingSyncFollowUpTimer) {
      pendingSyncRetries += 1;
      pendingSyncFollowUpTimer = setTimeout(() => {
        pendingSyncFollowUpTimer = null;
        fetchUsage({ includeRecent: true, silent: true, force: false });
      }, 950);
    }
  } else if (!hasUncachedTitles && !sidecarSyncState.pending && pendingSyncFollowUpTimer) {
    clearTimeout(pendingSyncFollowUpTimer);
    pendingSyncFollowUpTimer = null;
  }
  if (Array.isArray(data.recentConversations)) {
    recentConversationsCache = data.recentConversations;
  }
  if (data.groupedConversations) {
    groupedConversationsCache = data.groupedConversations;
  }
  if (isSwitcherOpen && (Array.isArray(data.recentConversations) || data.groupedConversations)) {
    renderSwitcherList(
      groupedConversationsCache,
      recentConversationsCache,
      data.conversationId || '',
    );
  }

  if (!data.found) {
    showError(data.error || '未找到当前会话的 transcript 日志。');
    els.mainContent.hidden = true;
    els.emptyState.hidden = false;
    return;
  }

  showError('');
  els.mainContent.hidden = false;
  els.emptyState.hidden = true;
  syncLockUI();

  const statusLabels = {
    healthy: 'Healthy',
    moderate: 'Moderate',
    sweetspot: '超甜点区',
    high: 'High',
    critical: 'Critical',
  };
  els.statusBadge.textContent = statusLabels[data.healthStatus] || data.healthStatus;
  els.statusBadge.className = `badge badge-${data.healthStatus}`;

  els.percentValue.textContent = `${data.utilizationPercent.toFixed(1)}%`;
  els.ratioText.textContent = `${fmtCompact(data.currentContextTokens)} / ${fmtCompact(data.contextLimit)}`;
  els.modelChip.textContent = data.latestModel || 'unknown';
  els.modelChip.title = data.latestModel || 'unknown';

  const spd = data.tokenSpeed || {};
  if (spd.latestTps !== null && spd.latestTps !== undefined) {
    els.speedPill.hidden = false;
    els.speedPill.textContent = `⚡ ${spd.latestTps} t/s`;
    els.speedPill.title = `最新 T${spd.latestTurnIndex}: ${spd.latestTps} t/s (${fmtNum(spd.latestOutputTokens)} tok / ${spd.latestDurationSec}s)\n近5轮均速: ${spd.recentAvgTps ?? '—'} t/s · 全程均速: ${spd.overallAvgTps ?? '—'} t/s · 峰值: ${spd.peakTps ?? '—'} t/s`;
  } else {
    els.speedPill.hidden = true;
  }

  const latestTurn = data.turns?.[data.turns.length - 1];
  const latestCached = latestTurn ? latestTurn.cacheReadTokens : 0;
  const latestUncached = latestTurn ? latestTurn.uncachedInputTokens : data.currentContextTokens;

  const cachedPct = Math.min(100, (latestCached / data.contextLimit) * 100);
  const uncachedPct = Math.min(100 - cachedPct, (latestUncached / data.contextLimit) * 100);
  els.barCached.style.width = `${cachedPct.toFixed(2)}%`;
  els.barUncached.style.width = `${uncachedPct.toFixed(2)}%`;

  // Sweet-spot marker on progress track
  if (data.sweetSpotTokens > 0 && data.sweetSpotPercent > 0 && data.sweetSpotPercent < 100) {
    els.sweetspotMarker.hidden = false;
    els.sweetspotMarker.style.left = `${data.sweetSpotPercent.toFixed(2)}%`;
    els.sweetspotMarker.title = `有效上下文甜点区: ${fmtCompact(data.sweetSpotTokens)} (${data.sweetSpotPercent}%)`;
  } else {
    els.sweetspotMarker.hidden = true;
  }

  // Compact inline telemetry
  els.miniCache.textContent = `${data.latestCacheHitRate}%`;
  els.miniTurns.textContent = String(data.turnCount);
  els.miniOutput.textContent = fmtCompact(data.totalOutputTokens);

  const burn = data.burnRate || {};
  if (burn.avgDeltaRecent > 0) {
    els.miniBurnWrap.hidden = false;
    els.miniBurn.textContent = `+${fmtCompact(burn.avgDeltaRecent)}/轮`;
  } else {
    els.miniBurnWrap.hidden = true;
  }

  if (data.sweetSpotTokens > 0 && !data.pastSweetSpot && burn.estTurnsToSweetSpot !== null) {
    els.miniRunwayWrap.hidden = false;
    els.miniRunwayLabel.textContent = `距${fmtCompact(data.sweetSpotTokens)}`;
    els.miniRunway.textContent = `约 ${burn.estTurnsToSweetSpot} 轮`;
  } else if (burn.estTurnsToLimit !== null) {
    els.miniRunwayWrap.hidden = false;
    els.miniRunwayLabel.textContent = '距上限';
    els.miniRunway.textContent = `约 ${burn.estTurnsToLimit} 轮`;
  } else {
    els.miniRunwayWrap.hidden = true;
  }

  if (
    data.healthStatus === 'sweetspot' ||
    data.healthStatus === 'high' ||
    data.healthStatus === 'critical'
  ) {
    els.compactAlert.hidden = false;
    els.compactAlert.className = `compact-alert ${data.healthStatus === 'critical' ? 'critical' : ''}`;
    els.compactAlertText.textContent = data.recommendation;
  } else {
    els.compactAlert.hidden = true;
  }

  // Expanded details KPIs
  els.kpiCurrent.textContent = fmtCompact(data.currentContextTokens);
  els.kpiRemaining.textContent = `剩余 ${fmtCompact(data.remainingTokens)}`;
  els.kpiCacheLatest.textContent = `${data.latestCacheHitRate}%`;
  els.kpiCacheSaved.textContent = `累计省 ${fmtCompact(data.totalCacheReadTokens)} 输入`;
  els.kpiBurn.textContent = burn.avgDeltaRecent > 0 ? `+${fmtCompact(burn.avgDeltaRecent)}` : '—';
  els.kpiRunway.textContent =
    data.sweetSpotTokens > 0 && !data.pastSweetSpot && burn.estTurnsToSweetSpot !== null
      ? `距 ${fmtCompact(data.sweetSpotTokens)} 约 ${burn.estTurnsToSweetSpot} 轮`
      : burn.estTurnsToLimit !== null
        ? `距上限约 ${burn.estTurnsToLimit} 轮`
        : '按最近 5 轮估算';
  els.kpiSpeed.textContent =
    spd.latestTps !== null && spd.latestTps !== undefined ? `${spd.latestTps} t/s` : '—';
  els.kpiSpeedSub.textContent =
    spd.overallAvgTps !== null && spd.overallAvgTps !== undefined
      ? `均速 ${spd.overallAvgTps} · 峰值 ${spd.peakTps ?? '—'}`
      : '等待可计时轮次';
  els.kpiTotalOutput.textContent = fmtCompact(data.totalOutputTokens);
  els.kpiTurns.textContent = `${data.turnCount} 轮 · Input ${fmtCompact(data.totalInputTokens)}`;

  renderChart(data.turns || []);
  renderToolAttribution(data.toolAttribution || []);
  renderSpikes(data.topSpikes || []);
  renderModelsAndCacheBreaks(data.modelBreakdown || [], data.cacheBreaks || []);
  els.updatedAt.textContent = fmtTime(data.updatedAt);
}

async function invokeRefreshTool(args) {
  try {
    const res = await app.callServerTool({
      name: preferredRefreshTool,
      arguments: args,
    });
    if (res?.isError && preferredRefreshTool === 'app_refresh_usage') {
      preferredRefreshTool = 'get_context_usage';
      return await app.callServerTool({
        name: preferredRefreshTool,
        arguments: args,
      });
    }
    return res;
  } catch (err) {
    if (preferredRefreshTool === 'app_refresh_usage') {
      preferredRefreshTool = 'get_context_usage';
      return await app.callServerTool({
        name: preferredRefreshTool,
        arguments: args,
      });
    }
    throw err;
  }
}

async function fetchUsage({
  includeRecent = true,
  silent = false,
  force = false,
  syncSidebar = false,
} = {}) {
  if (!force && inFlightCount > 0) return;

  const seq = ++latestRequestSeq;
  inFlightCount += 1;
  if (!silent) setBusyLabel('同步中…');

  try {
    const args = {
      include_recent: includeRecent,
      follow_latest: !isLocked,
      sweet_spot_tokens: selectedSweetSpot,
    };
    if (syncSidebar) {
      args.sync_sidebar = true;
    }
    if (isLocked && lockedConversationId) {
      args.conversation_id = lockedConversationId;
    }
    if (selectedLimitOverride > 0) {
      args.context_limit = selectedLimitOverride;
    }

    const result = await invokeRefreshTool(args);
    if (seq !== latestRequestSeq) return;

    if (result?.isError) {
      const errMsg = result.content?.[0]?.text || '服务器返回错误';
      if (!silent) showError(`切换/刷新失败: ${errMsg}`);
      return;
    }

    if (result?.structuredContent) {
      render(result.structuredContent);
    } else if (!silent) {
      showError('未收到结构化监控数据，请尝试重启 context-meter_meter MCP 服务。');
    }
  } catch (err) {
    if (seq !== latestRequestSeq) return;
    if (!silent) showError(`刷新失败: ${err?.message || err}`);
  } finally {
    inFlightCount = Math.max(0, inFlightCount - 1);
    if (inFlightCount === 0) setBusyLabel('刷新');
  }
}

function toggleSwitcher() {
  isSwitcherOpen = !isSwitcherOpen;
  syncSwitcherUI();
  if (isSwitcherOpen) {
    pendingSyncRetries = 0;
    fetchUsage({ includeRecent: true, silent: true, force: true, syncSidebar: true });
    setTimeout(() => els.switcherSearch.focus(), 20);
  }
}

els.sessionPill.addEventListener('click', toggleSwitcher);
els.switchConvBtn.addEventListener('click', toggleSwitcher);

els.switcherSearch.addEventListener('input', (e) => {
  switcherSearchQuery = e.target.value || '';
  els.switcherSearchClear.hidden = switcherSearchQuery.length === 0;
  renderSwitcherList(
    groupedConversationsCache,
    recentConversationsCache,
    currentData?.conversationId || '',
  );
});

els.switcherSearchClear.addEventListener('click', () => {
  switcherSearchQuery = '';
  els.switcherSearch.value = '';
  els.switcherSearchClear.hidden = true;
  renderSwitcherList(
    groupedConversationsCache,
    recentConversationsCache,
    currentData?.conversationId || '',
  );
  els.switcherSearch.focus();
});

els.switcherList.addEventListener('click', (e) => {
  // Handle project folder collapse/expand
  const projBtn = e.target.closest('button.project-row-btn');
  if (projBtn) {
    const pid = projBtn.getAttribute('data-toggle-project');
    if (pid) {
      if (collapsedProjects.has(pid)) collapsedProjects.delete(pid);
      else collapsedProjects.add(pid);
      renderSwitcherList(
        groupedConversationsCache,
        recentConversationsCache,
        currentData?.conversationId || '',
      );
      persistSettingsPatch({ collapsedProjects: Array.from(collapsedProjects) });
    }
    return;
  }

  // Handle conversation switch or follow-latest
  const btn = e.target.closest('button.switcher-item');
  if (!btn) return;

  const action = btn.getAttribute('data-action');
  const convId = btn.getAttribute('data-conv-id');

  if (action === 'sync-titles') {
    isSwitcherOpen = false;
    syncSwitcherUI();
    app
      .sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: '请同步 Context Meter 的侧边栏会话标题和项目分组缓存',
          },
        ],
      })
      .catch((err) => {
        showError(`触发同步失败: ${err?.message || err}`);
      });
    return;
  }

  if (action === 'follow') {
    isLocked = false;
    lockedConversationId = '';
  } else if (convId) {
    isLocked = true;
    lockedConversationId = convId;
  }

  isSwitcherOpen = false;
  syncSwitcherUI();
  syncLockUI();
  setBusyLabel('切换中…');
  fetchUsage({ includeRecent: true, silent: false, force: true });
});

els.lockBtn.addEventListener('click', () => {
  if (!currentData?.conversationId) return;
  if (isLocked) {
    isLocked = false;
    lockedConversationId = '';
    syncLockUI();
    fetchUsage({ includeRecent: isSwitcherOpen, silent: false, force: true });
  } else {
    isLocked = true;
    lockedConversationId = currentData.conversationId;
    syncLockUI();
  }
});

els.expandBtn.addEventListener('click', () => {
  isExpanded = !isExpanded;
  syncExpandedUI();
  persistSettingsPatch({ defaultExpanded: isExpanded });
  if (isExpanded) {
    fetchUsage({ includeRecent: true, silent: true, force: false });
  }
});

els.refreshBtn.addEventListener('click', () => {
  pendingSyncRetries = 0;
  fetchUsage({ includeRecent: true, silent: false, force: true, syncSidebar: true });
});

els.copyCompactBtn.addEventListener('click', async () => {
  const ok = await copyText('/compact');
  const prev = els.copyCompactBtn.textContent;
  els.copyCompactBtn.textContent = ok ? '已复制 ✓' : '请手动输入 /compact';
  setTimeout(() => {
    els.copyCompactBtn.textContent = prev;
  }, 1600);
});

els.exportBtn.addEventListener('click', async () => {
  if (!currentData?.found) return;
  const md = buildMarkdownReport(currentData);
  const ok = await copyText(md);
  els.exportBtn.textContent = ok ? '已复制 ✓' : '导出失败';
  setTimeout(() => {
    els.exportBtn.textContent = '导出';
  }, 1600);
});

els.sweetspotSelect.addEventListener('change', (e) => {
  selectedSweetSpot = Number(e.target.value || 0);
  persistSettingsPatch({ sweetSpotTokens: selectedSweetSpot });
  fetchUsage({ includeRecent: false, silent: false, force: true });
});

els.limitSelect.addEventListener('change', (e) => {
  selectedLimitOverride = Number(e.target.value || 0);
  persistSettingsPatch({ contextLimitOverride: selectedLimitOverride });
  fetchUsage({ includeRecent: false, silent: false, force: true });
});

els.autoToggle.addEventListener('change', (e) => {
  const enabled = e.target.checked;
  if (enabled) startAutoRefresh();
  else stopAutoRefresh();
  persistSettingsPatch({ autoRefresh: enabled });
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  setBusyLabel('加载中…');
};

app.ontoolresult = (result) => {
  setBusyLabel('刷新');
  if (result?.structuredContent) {
    render(result.structuredContent, { fromToolPush: true });
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  syncExpandedUI();
  syncSwitcherUI();
  try {
    await app.connect();
    const caps = app.getHostCapabilities();
    canSendMessage = Boolean(caps?.message);
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    if (els.autoToggle.checked) {
      startAutoRefresh();
    }

    setTimeout(() => {
      if (!currentData) {
        fetchUsage({ includeRecent: true, silent: false, force: true, syncSidebar: true });
      }
    }, 300);
  } catch (err) {
    showError(`MCP App 初始化失败: ${err?.message || err}`);
  }
}

init();

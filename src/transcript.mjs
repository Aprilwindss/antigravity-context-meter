import fs from 'node:fs';
import path from 'node:path';
import {
  getAppDataDir,
  getConfigDir,
  getPluginDataDir,
  inferProjectFromTranscriptText,
  loadProjectsCatalog,
} from './projects.mjs';

export { getAppDataDir, getConfigDir, getPluginDataDir };

export function getBrainDir() {
  return path.join(getAppDataDir(), 'brain');
}

/**
 * Infer a default context window size (in tokens) from a model identifier.
 */
export function inferContextLimit(modelName = '') {
  const m = String(modelName).toLowerCase();
  if (!m) return 1_000_000;
  if (m.includes('gemini')) return 1_000_000;
  if (m.includes('claude')) return 200_000;
  if (m.includes('o1') || m.includes('o3') || m.includes('o4')) return 200_000;
  if (m.includes('gpt-4.1') || m.includes('gpt-5')) return 1_000_000;
  if (m.includes('gpt-4')) return 128_000;
  return 1_000_000;
}

/**
 * Extract clean user prompt text from a USER_INPUT content string.
 */
function extractPromptPreview(rawContent = '', maxLen = 96) {
  if (!rawContent || typeof rawContent !== 'string') return '';
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const text = (match ? match[1] : rawContent)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function getTranscriptPath(conversationId) {
  return path.join(
    getBrainDir(),
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

/**
 * Load project ID -> project display name from ~/.gemini/config/projects/*.json.
 */
export function loadProjectNameMap() {
  const catalog = loadProjectsCatalog();
  const map = new Map();
  for (const [id, info] of catalog.byId.entries()) {
    map.set(id, info.name);
  }
  return map;
}

/**
 * Load cached sidebar metadata written by the plugin's background sidecar / sync hook.
 */
function loadCachedSidebarMetadata() {
  const map = new Map();
  let syncedAtMs = 0;
  let syncedViaService = false;
  const cachePath = path.join(getPluginDataDir(), 'sidebar-cache.json');
  if (!fs.existsSync(cachePath)) {
    return { map, syncedAtMs, syncedViaService };
  }
  try {
    const stat = fs.statSync(cachePath);
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    syncedAtMs = parsed?.syncedAt ? Date.parse(parsed.syncedAt) || stat.mtimeMs : stat.mtimeMs;
    syncedViaService = Boolean(parsed?.syncedViaService);
    const convs = parsed?.conversations || {};
    for (const [id, entry] of Object.entries(convs)) {
      if (!entry || typeof entry !== 'object') continue;
      map.set(id, {
        id,
        title: (entry.title || entry.summary || '').trim(),
        summary: (entry.summary || '').trim(),
        projectId: entry.projectId || null,
        projectResolved: Boolean(entry.projectResolved || entry.projectId),
        hasOfficialTitle: Boolean(entry.hasOfficialTitle || entry.title),
        archived: Boolean(entry.archived),
        updateTime: entry.updateTime || null,
        runState: entry.runState || null,
      });
    }
  } catch {
    // ignore corrupted cache
  }
  return { map, syncedAtMs, syncedViaService };
}

/**
 * Fetch sidebar conversation metadata (exact titles, summaries, projectId, updateTime)
 * from Antigravity's documented ConversationService API when available, merged with
 * the plugin sidecar / hook local sidebar-cache.json.
 */
export async function fetchConversationMetadataMap(pageSize = 50) {
  const cached = loadCachedSidebarMetadata();
  const map = cached.map;
  let syncedAtMs = cached.syncedAtMs;
  let syncedViaService = cached.syncedViaService;
  let source = map.size > 0 ? 'hook-cache' : 'local-only';

  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return { map, source, syncedAtMs, syncedViaService };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);

  try {
    const res = await fetch(
      `http://${addr}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize, includeArchived: true }),
        signal: controller.signal,
      },
    );
    if (!res.ok) {
      return { map, source, syncedAtMs, syncedViaService };
    }
    const data = await res.json();
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    for (const c of list) {
      if (!c?.id) continue;
      const rawProjectId = c.metadata?.projectId || '';
      const projectId =
        rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : null;
      const title = (c.annotations?.title || '').trim();
      const summary = (c.state?.summary || '').trim();
      map.set(c.id, {
        id: c.id,
        title: title || summary || '',
        summary,
        projectId,
        projectResolved: true,
        hasOfficialTitle: Boolean(title || summary),
        archived: Boolean(c.annotations?.archived),
        updateTime: c.state?.updateTime || c.metadata?.createTime || null,
        runState: c.state?.runState || null,
      });
    }
    return { map, source: 'conversation-service', syncedAtMs: Date.now(), syncedViaService: true };
  } catch {
    return { map, source, syncedAtMs, syncedViaService };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Group conversations to mirror Antigravity's left sidebar layout:
 * - Projects (grouped by project name)
 * - Conversations (standalone conversations outside projects)
 */
export function groupConversationsForSidebar(conversations) {
  const projectGroupsMap = new Map();
  const standalone = [];

  for (const conv of conversations) {
    if (conv.projectId) {
      if (!projectGroupsMap.has(conv.projectId)) {
        projectGroupsMap.set(conv.projectId, {
          projectId: conv.projectId,
          projectName: conv.projectName || conv.projectId.slice(0, 8),
          latestUpdatedAt: conv.updatedAt,
          conversations: [],
        });
      }
      const group = projectGroupsMap.get(conv.projectId);
      group.conversations.push(conv);
      if (conv.updatedAt && (!group.latestUpdatedAt || conv.updatedAt > group.latestUpdatedAt)) {
        group.latestUpdatedAt = conv.updatedAt;
      }
    } else {
      standalone.push(conv);
    }
  }

  const projects = Array.from(projectGroupsMap.values()).sort((a, b) =>
    String(b.latestUpdatedAt || '').localeCompare(String(a.latestUpdatedAt || '')),
  );

  for (const proj of projects) {
    proj.conversations.sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    );
  }

  standalone.sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
  );

  return { projects, conversations: standalone };
}

/**
 * List recent local Antigravity conversations merged with sidebar titles & project groups.
 */
export async function listRecentConversations(limit = 30) {
  const brainDir = getBrainDir();
  if (!fs.existsSync(brainDir)) {
    return {
      list: [],
      grouped: { projects: [], conversations: [] },
      metadataSource: 'local-only',
    };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return {
      list: [],
      grouped: { projects: [], conversations: [] },
      metadataSource: 'local-only',
    };
  }

  const [
    { map: metaMap, source: metadataSource, syncedAtMs: cacheSyncedAtMs, syncedViaService },
    projectsCatalog,
  ] = await Promise.all([
    fetchConversationMetadataMap(Math.max(limit, 50)),
    Promise.resolve(loadProjectsCatalog()),
  ]);

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transcriptPath = getTranscriptPath(entry.name);
    try {
      const stat = fs.statSync(transcriptPath);
      const meta = metaMap.get(entry.name);
      const updatedAt = meta?.updateTime || stat.mtime.toISOString();
      const sortMs = Date.parse(updatedAt) || stat.mtimeMs;
      candidates.push({
        id: entry.name,
        transcriptPath,
        transcriptMtimeMs: stat.mtimeMs,
        sortMs,
        updatedAt,
        meta,
      });
    } catch {
      // No transcript.jsonl in this directory
    }
  }

  candidates.sort((a, b) => b.sortMs - a.sortMs);
  const sliced = candidates.slice(0, Math.max(1, limit));

  let missingOfficialTitleCount = 0;
  const list = sliced.map((item) => {
    const quick = parseTranscriptFile(
      item.transcriptPath,
      item.id,
      item.updatedAt,
      undefined,
      200_000,
      projectsCatalog,
    );

    let projectId = item.meta?.projectId || null;
    let projectName = projectId
      ? projectsCatalog.byId.get(projectId)?.name || projectId.slice(0, 8)
      : null;

    // Zero-config fallback: if this conversation wasn't explicitly resolved by
    // ConversationService or a project hook, infer its project from transcript paths.
    if (!projectId && !item.meta?.projectResolved && quick.inferredProject) {
      projectId = quick.inferredProject.projectId;
      projectName = quick.inferredProject.projectName;
    }

    const hasOfficialTitle = Boolean(item.meta?.hasOfficialTitle && item.meta?.title);
    // Only flag as needing sync if we have never synced via ConversationService, or
    // this conversation's transcript was updated after the last ConversationService sync.
    if (!hasOfficialTitle && (!syncedViaService || item.transcriptMtimeMs > cacheSyncedAtMs)) {
      missingOfficialTitleCount += 1;
    }

    const displayTitle = item.meta?.title || quick.title || item.id.slice(0, 8);

    return {
      id: item.id,
      title: displayTitle,
      hasOfficialTitle,
      projectId,
      projectName,
      updatedAt: item.updatedAt,
      runState: item.meta?.runState || null,
      latestModel: quick.latestModel,
      currentContextTokens: quick.currentContextTokens,
      contextLimit: quick.contextLimit,
      utilizationPercent: quick.utilizationPercent,
      turnCount: quick.turnCount,
    };
  });

  return {
    list,
    grouped: groupConversationsForSidebar(list),
    metadataSource,
    hasUncachedTitles: missingOfficialTitleCount > 0,
  };
}

/**
 * Parse a transcript.jsonl file into rich context consumption & diagnostics metrics.
 */
export function parseTranscriptFile(
  transcriptPath,
  conversationId,
  updatedAtIso,
  contextLimitOverride,
  sweetSpotTokens = 200_000,
  projectsCatalog = null,
) {
  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch (err) {
    return {
      found: false,
      error: `Failed to read transcript: ${err.message}`,
      conversationId,
      transcriptPath,
    };
  }

  const inferredProject = projectsCatalog
    ? inferProjectFromTranscriptText(raw, projectsCatalog)
    : null;

  const lines = raw.split(/\r?\n/);
  const parsedEntries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      parsedEntries.push(JSON.parse(trimmed));
    } catch {
      continue;
    }
  }

  let fileMtimeMs = updatedAtIso ? Date.parse(updatedAtIso) : 0;
  if (!fileMtimeMs || Number.isNaN(fileMtimeMs)) {
    try {
      fileMtimeMs = fs.statSync(transcriptPath).mtimeMs;
    } catch {
      fileMtimeMs = 0;
    }
  }

  let title = '';
  const turns = [];
  let userMessageCount = 0;

  for (let idx = 0; idx < parsedEntries.length; idx++) {
    const obj = parsedEntries[idx];

    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      userMessageCount += 1;
      if (!title) {
        title = extractPromptPreview(obj.content, 96);
      }
    }

    if (typeof obj.input_tokens === 'number' || typeof obj.output_tokens === 'number') {
      // In Antigravity transcript.jsonl, input_tokens is uncached input and
      // cache_read_tokens is cached input; total context size is their sum.
      const uncachedInputTokens = Number(obj.input_tokens || 0);
      const cacheReadTokens = Number(obj.cache_read_tokens || 0);
      const inputTokens = uncachedInputTokens + cacheReadTokens;
      const outputTokens = Number(obj.output_tokens || 0);
      const toolCalls = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.map((tc) => tc?.name).filter(Boolean)
        : [];
      const cacheHitRate =
        inputTokens > 0 ? Number(((cacheReadTokens / inputTokens) * 100).toFixed(1)) : 0;

      // Measure generation duration (seconds) & output token speed (t/s).
      // created_at on PLANNER_RESPONSE is generation start; the last consecutive
      // GENERIC tool-start entry marks when streaming all tool calls finished.
      let durationSec = null;
      let tokensPerSec = null;
      const startMs = obj.created_at ? Date.parse(obj.created_at) : NaN;
      if (outputTokens > 0 && !Number.isNaN(startMs)) {
        let endMs = NaN;
        if (toolCalls.length > 0) {
          for (
            let j = idx + 1;
            j < parsedEntries.length && j <= idx + toolCalls.length + 2;
            j++
          ) {
            const next = parsedEntries[j];
            if (next.type === 'USER_INPUT' || next.type === 'PLANNER_RESPONSE') break;
            if (next.type === 'GENERIC' && next.created_at) {
              const tMs = Date.parse(next.created_at);
              if (!Number.isNaN(tMs)) endMs = tMs;
            }
          }
        } else if (idx === parsedEntries.length - 1 && fileMtimeMs > startMs) {
          // Final text-only reply: transcript file mtime approximates completion time
          endMs = fileMtimeMs;
        }

        if (!Number.isNaN(endMs)) {
          const dt = (endMs - startMs) / 1000;
          if (dt >= 0.8 && dt <= 600) {
            durationSec = Number(dt.toFixed(1));
            tokensPerSec = Number((outputTokens / dt).toFixed(1));
          }
        }
      }

      const prevTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      const deltaInputTokens = prevTurn ? inputTokens - prevTurn.inputTokens : inputTokens;
      const triggeredByTools = prevTurn ? prevTurn.toolCalls : [];

      turns.push({
        turnIndex: turns.length + 1,
        stepIndex: obj.step_index ?? null,
        createdAt: obj.created_at || null,
        model: obj.model || 'unknown',
        inputTokens,
        cacheReadTokens,
        uncachedInputTokens,
        outputTokens,
        cacheHitRate,
        durationSec,
        tokensPerSec,
        deltaInputTokens,
        toolCalls,
        triggeredByTools,
      });
    }
  }

  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestModel = latestTurn?.model || 'unknown';
  const contextLimit =
    typeof contextLimitOverride === 'number' && contextLimitOverride > 0
      ? contextLimitOverride
      : inferContextLimit(latestModel);

  const effectiveSweetSpot =
    typeof sweetSpotTokens === 'number' && sweetSpotTokens > 0 && sweetSpotTokens < contextLimit
      ? sweetSpotTokens
      : 0;

  const currentContextTokens = latestTurn ? latestTurn.inputTokens : 0;
  const utilizationPercent = Number(
    Math.min(100, (currentContextTokens / contextLimit) * 100).toFixed(2),
  );
  const sweetSpotPercent = effectiveSweetSpot
    ? Number(((effectiveSweetSpot / contextLimit) * 100).toFixed(2))
    : 0;
  const pastSweetSpot = effectiveSweetSpot > 0 && currentContextTokens >= effectiveSweetSpot;

  let healthStatus = 'healthy';
  let recommendation = '上下文空间充裕，无需清理。';
  if (utilizationPercent >= 90) {
    healthStatus = 'critical';
    recommendation = '上下文接近上限，建议立刻运行 /compact 或开启新对话。';
  } else if (utilizationPercent >= 75) {
    healthStatus = 'high';
    recommendation = '上下文占用偏高，建议运行 /compact 保持推理清晰度。';
  } else if (pastSweetSpot) {
    healthStatus = 'sweetspot';
    recommendation = `已超过 ${Math.round(effectiveSweetSpot / 1000)}K 质量甜点区，如感觉响应变慢或注意力稀释，可运行 /compact。`;
  } else if (utilizationPercent >= 50) {
    healthStatus = 'moderate';
    recommendation = '上下文占用适中，仍在健康范围内。';
  }

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let peakContextTokens = 0;

  // Per-model breakdown & cache break detection
  const modelStatsMap = new Map();
  const cacheBreaks = [];

  // Tool attribution breakdown (aggregate positive context growth by triggering tool)
  const toolStatsMap = new Map();
  let totalAttributedGrowth = 0;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    totalInputTokens += t.inputTokens;
    totalCacheReadTokens += t.cacheReadTokens;
    totalOutputTokens += t.outputTokens;
    if (t.inputTokens > peakContextTokens) {
      peakContextTokens = t.inputTokens;
    }

    // Model breakdown
    if (!modelStatsMap.has(t.model)) {
      modelStatsMap.set(t.model, {
        model: t.model,
        turns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        timedDurationSec: 0,
      });
    }
    const ms = modelStatsMap.get(t.model);
    ms.turns += 1;
    ms.inputTokens += t.inputTokens;
    ms.cacheReadTokens += t.cacheReadTokens;
    ms.uncachedInputTokens += t.uncachedInputTokens;
    ms.outputTokens += t.outputTokens;
    if (t.durationSec !== null && t.durationSec > 0) {
      ms.timedOutputTokens += t.outputTokens;
      ms.timedDurationSec += t.durationSec;
    }

    if (i > 0) {
      const prev = turns[i - 1];

      // Cache break detection: cache dropped to 0 or dropped by >= 35 percentage points
      const hitDrop = prev.cacheHitRate - t.cacheHitRate;
      if (t.inputTokens > 5000 && (t.cacheReadTokens === 0 || hitDrop >= 35)) {
        let reason = '缓存过期或上下文重排';
        if (t.model !== prev.model) {
          reason = `切换模型 (${prev.model} → ${t.model})`;
        } else if (t.deltaInputTokens < -5000) {
          reason = '上下文压缩 (/compact) 重建';
        } else if (prev.createdAt && t.createdAt) {
          const gapMin = (Date.parse(t.createdAt) - Date.parse(prev.createdAt)) / 60000;
          if (gapMin >= 5) {
            reason = `空闲间隔 ${Math.round(gapMin)} 分钟导致缓存过期`;
          }
        }
        cacheBreaks.push({
          turnIndex: t.turnIndex,
          prevHitRate: prev.cacheHitRate,
          currHitRate: t.cacheHitRate,
          uncachedTokens: t.uncachedInputTokens,
          reason,
          createdAt: t.createdAt,
        });
      }

      // Tool attribution (for turns with positive context growth)
      if (t.deltaInputTokens > 0) {
        totalAttributedGrowth += t.deltaInputTokens;
        const NOISE_TOOLS = new Set(['update_focus', 'update_steps']);
        const allTools = Array.isArray(t.triggeredByTools) ? t.triggeredByTools : [];
        const substantive = allTools.filter((name) => !NOISE_TOOLS.has(name));
        const rawTools =
          substantive.length > 0
            ? substantive
            : allTools.length > 0
              ? allTools
              : ['用户输入 / 回复'];
        const share = t.deltaInputTokens / rawTools.length;
        for (const toolName of rawTools) {
          if (!toolStatsMap.has(toolName)) {
            toolStatsMap.set(toolName, {
              tool: toolName,
              tokens: 0,
              callCount: 0,
            });
          }
          const ts = toolStatsMap.get(toolName);
          ts.tokens += share;
          ts.callCount += 1;
        }
      }
    }
  }

  const totalUncachedInputTokens = Math.max(0, totalInputTokens - totalCacheReadTokens);
  const latestCacheHitRate = latestTurn ? latestTurn.cacheHitRate : 0;
  const overallCacheHitRate =
    totalInputTokens > 0
      ? Number(((totalCacheReadTokens / totalInputTokens) * 100).toFixed(1))
      : 0;

  // Burn rate & remaining turns estimate (based on recent positive growth turns)
  const growthTurns = turns.slice(1).filter((t) => t.deltaInputTokens > 0);
  const recentGrowthTurns = growthTurns.slice(-5);
  const avgDeltaRecent =
    recentGrowthTurns.length > 0
      ? Math.round(
          recentGrowthTurns.reduce((sum, t) => sum + t.deltaInputTokens, 0) /
            recentGrowthTurns.length,
        )
      : 0;
  const avgDeltaOverall =
    growthTurns.length > 0
      ? Math.round(
          growthTurns.reduce((sum, t) => sum + t.deltaInputTokens, 0) / growthTurns.length,
        )
      : 0;

  const activeBurnRate = avgDeltaRecent || avgDeltaOverall;
  const remainingTokens = Math.max(0, contextLimit - currentContextTokens);
  const remainingToSweetSpot =
    effectiveSweetSpot > 0 ? Math.max(0, effectiveSweetSpot - currentContextTokens) : null;

  const estTurnsToLimit =
    activeBurnRate > 0 ? Math.max(0, Math.floor(remainingTokens / activeBurnRate)) : null;
  const estTurnsToSweetSpot =
    effectiveSweetSpot > 0 && activeBurnRate > 0
      ? Math.max(0, Math.floor(remainingToSweetSpot / activeBurnRate))
      : null;

  const toolAttribution = Array.from(toolStatsMap.values())
    .map((item) => ({
      tool: item.tool,
      tokens: Math.round(item.tokens),
      callCount: item.callCount,
      percent:
        totalAttributedGrowth > 0
          ? Number(((item.tokens / totalAttributedGrowth) * 100).toFixed(1))
          : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  const modelBreakdown = Array.from(modelStatsMap.values())
    .map((m) => ({
      model: m.model,
      turns: m.turns,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      uncachedInputTokens: m.uncachedInputTokens,
      outputTokens: m.outputTokens,
      cacheHitRate:
        m.inputTokens > 0 ? Number(((m.cacheReadTokens / m.inputTokens) * 100).toFixed(1)) : 0,
      avgTokensPerSec:
        m.timedDurationSec > 0
          ? Number((m.timedOutputTokens / m.timedDurationSec).toFixed(1))
          : null,
    }))
    .sort((a, b) => b.inputTokens - a.inputTokens);

  // Token generation speed summary (t/s)
  const timedTurns = turns.filter((t) => t.tokensPerSec !== null && t.durationSec > 0);
  const latestTimedTurn = timedTurns.length > 0 ? timedTurns[timedTurns.length - 1] : null;
  const recentTimed = timedTurns.slice(-5);
  const recentOutSum = recentTimed.reduce((sum, t) => sum + t.outputTokens, 0);
  const recentDurSum = recentTimed.reduce((sum, t) => sum + t.durationSec, 0);
  const allOutSum = timedTurns.reduce((sum, t) => sum + t.outputTokens, 0);
  const allDurSum = timedTurns.reduce((sum, t) => sum + t.durationSec, 0);

  const tokenSpeed = {
    latestTps: latestTimedTurn ? latestTimedTurn.tokensPerSec : null,
    latestTurnIndex: latestTimedTurn ? latestTimedTurn.turnIndex : null,
    latestOutputTokens: latestTimedTurn ? latestTimedTurn.outputTokens : null,
    latestDurationSec: latestTimedTurn ? latestTimedTurn.durationSec : null,
    recentAvgTps: recentDurSum > 0 ? Number((recentOutSum / recentDurSum).toFixed(1)) : null,
    overallAvgTps: allDurSum > 0 ? Number((allOutSum / allDurSum).toFixed(1)) : null,
    peakTps:
      timedTurns.length > 0
        ? Math.max(...timedTurns.map((t) => t.tokensPerSec))
        : null,
    sampleCount: timedTurns.length,
  };

  // Identify biggest context growth spikes (excluding turn 1 initial system prompt baseline)
  const topSpikes = turns
    .slice(1)
    .filter((t) => t.deltaInputTokens > 0)
    .sort((a, b) => b.deltaInputTokens - a.deltaInputTokens)
    .slice(0, 5)
    .map((t) => ({
      turnIndex: t.turnIndex,
      stepIndex: t.stepIndex,
      deltaInputTokens: t.deltaInputTokens,
      inputTokens: t.inputTokens,
      triggeredByTools: t.triggeredByTools,
      createdAt: t.createdAt,
    }));

  return {
    found: true,
    conversationId,
    title: title || conversationId.slice(0, 8),
    updatedAt: updatedAtIso || latestTurn?.createdAt || new Date().toISOString(),
    latestModel,
    contextLimit,
    sweetSpotTokens: effectiveSweetSpot,
    sweetSpotPercent,
    pastSweetSpot,
    currentContextTokens,
    peakContextTokens,
    remainingTokens,
    remainingToSweetSpot,
    utilizationPercent,
    healthStatus,
    recommendation,
    latestCacheHitRate,
    overallCacheHitRate,
    totalInputTokens,
    totalCacheReadTokens,
    totalUncachedInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    turnCount: turns.length,
    userMessageCount,
    burnRate: {
      avgDeltaRecent,
      avgDeltaOverall,
      estTurnsToSweetSpot,
      estTurnsToLimit,
    },
    tokenSpeed,
    toolAttribution,
    modelBreakdown,
    cacheBreaks: cacheBreaks.slice(-5).reverse(),
    inferredProject,
    turns,
    topSpikes,
  };
}

/**
 * Resolve target conversation and return full context usage telemetry.
 */
export async function getContextUsage({
  conversationId,
  contextLimit,
  sweetSpotTokens = 200_000,
  includeRecent = true,
  viewMode = 'compact',
  followLatest = false,
} = {}) {
  const recentPack = includeRecent ? await listRecentConversations(30) : null;

  let bindingMode = 'auto-latest';
  let targetId = '';

  if (conversationId && fs.existsSync(getTranscriptPath(conversationId))) {
    targetId = conversationId;
    bindingMode = 'locked';
  } else if (
    !followLatest &&
    process.env.ANTIGRAVITY_CONVERSATION_ID &&
    fs.existsSync(getTranscriptPath(process.env.ANTIGRAVITY_CONVERSATION_ID))
  ) {
    targetId = process.env.ANTIGRAVITY_CONVERSATION_ID;
    bindingMode = 'locked';
  } else {
    const candidates = recentPack ? recentPack.list : (await listRecentConversations(5)).list;
    if (candidates.length > 0) {
      targetId = candidates[0].id;
      bindingMode = 'auto-latest';
    }
  }

  if (!targetId) {
    return {
      found: false,
      bindingMode,
      viewMode,
      error: `No Antigravity conversation transcripts found under ${getBrainDir()}.`,
      recentConversations: recentPack?.list ?? [],
      groupedConversations: recentPack?.grouped ?? { projects: [], conversations: [] },
    };
  }

  const transcriptPath = getTranscriptPath(targetId);
  let updatedAtIso = new Date().toISOString();
  try {
    updatedAtIso = fs.statSync(transcriptPath).mtime.toISOString();
  } catch {
    // ignore
  }

  const projectsCatalog = loadProjectsCatalog();
  const usage = parseTranscriptFile(
    transcriptPath,
    targetId,
    updatedAtIso,
    contextLimit,
    sweetSpotTokens,
    projectsCatalog,
  );

  // Enrich active conversation with exact sidebar title and project info
  let matchedMeta = recentPack?.list?.find((c) => c.id === targetId) || null;
  if (!matchedMeta) {
    const { map: metaMap } = await fetchConversationMetadataMap(50);
    const meta = metaMap.get(targetId);
    let projectId = meta?.projectId || null;
    let projectName = projectId
      ? projectsCatalog.byId.get(projectId)?.name || projectId.slice(0, 8)
      : null;

    if (!projectId && !meta?.projectResolved && usage.inferredProject) {
      projectId = usage.inferredProject.projectId;
      projectName = usage.inferredProject.projectName;
    }

    matchedMeta = {
      title: meta?.title || '',
      projectId,
      projectName,
      updatedAt: meta?.updateTime || updatedAtIso,
    };
  }

  return {
    ...usage,
    title: matchedMeta?.title || usage.title,
    projectId: matchedMeta?.projectId || null,
    projectName: matchedMeta?.projectName || null,
    updatedAt: matchedMeta?.updatedAt || usage.updatedAt,
    bindingMode,
    viewMode,
    metadataSource: recentPack?.metadataSource || null,
    hasUncachedTitles: recentPack ? Boolean(recentPack.hasUncachedTitles) : false,
    recentConversations: recentPack ? recentPack.list : null,
    groupedConversations: recentPack ? recentPack.grouped : null,
  };
}

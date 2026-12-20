import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getAppDataDir, getPluginDataDir } from './projects.mjs';

export const CACHE_FILENAME = 'sidebar-cache.json';
export const TRIGGER_FILENAME = 'sync-trigger.json';
export const STATUS_FILENAME = 'sidecar-status.json';
export const SIDECAR_HEARTBEAT_TTL_MS = 120_000;

export function getSidebarCachePath() {
  return path.join(getPluginDataDir(), CACHE_FILENAME);
}

export function getSyncTriggerPath() {
  return path.join(getPluginDataDir(), TRIGGER_FILENAME);
}

export function getSidecarStatusPath() {
  return path.join(getPluginDataDir(), STATUS_FILENAME);
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, content, 'utf8');
    } catch {
      // Best-effort write
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
  }
}

export function readSidebarCacheInfo() {
  const cachePath = getSidebarCachePath();
  if (!fs.existsSync(cachePath)) {
    return {
      exists: false,
      mtimeMs: 0,
      syncedAtMs: 0,
      syncedViaService: false,
      syncedBy: null,
      conversations: {},
    };
  }
  try {
    const stat = fs.statSync(cachePath);
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const conversations =
      parsed && typeof parsed.conversations === 'object' && parsed.conversations
        ? parsed.conversations
        : {};
    const syncedAtMs = parsed?.syncedAt ? Date.parse(parsed.syncedAt) || stat.mtimeMs : stat.mtimeMs;
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      syncedAtMs,
      syncedViaService: Boolean(parsed?.syncedViaService),
      syncedBy: parsed?.syncedBy || null,
      conversations,
    };
  } catch {
    return {
      exists: false,
      mtimeMs: 0,
      syncedAtMs: 0,
      syncedViaService: false,
      syncedBy: null,
      conversations: {},
    };
  }
}

export function readSidecarStatus() {
  const statusPath = getSidecarStatusPath();
  if (!fs.existsSync(statusPath)) {
    return {
      active: false,
      hasCredentials: false,
      lastHeartbeatAt: null,
      lastSyncAt: null,
      lastError: null,
      pid: null,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    const hbMs = parsed?.lastHeartbeatAt ? Date.parse(parsed.lastHeartbeatAt) : 0;
    const fresh = Number.isFinite(hbMs) && Date.now() - hbMs < SIDECAR_HEARTBEAT_TTL_MS;
    return {
      active: fresh,
      hasCredentials: Boolean(parsed?.hasCredentials),
      lastHeartbeatAt: parsed?.lastHeartbeatAt || null,
      lastSyncAt: parsed?.lastSyncAt || null,
      lastError: parsed?.lastError || null,
      pid: typeof parsed?.pid === 'number' ? parsed.pid : null,
    };
  } catch {
    return {
      active: false,
      hasCredentials: false,
      lastHeartbeatAt: null,
      lastSyncAt: null,
      lastError: null,
      pid: null,
    };
  }
}

export function writeSidecarStatus(status) {
  atomicWriteJson(getSidecarStatusPath(), status);
}

let lastTriggerWrittenMs = 0;

/**
 * Signal the background sidecar to refresh sidebar-cache.json immediately.
 * Throttled so frequent MCP polling doesn't thrash disk I/O.
 */
export function requestBackgroundSync(reason = 'open', { minIntervalMs = 2500, force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastTriggerWrittenMs < minIntervalMs) {
    return false;
  }
  lastTriggerWrittenMs = now;
  try {
    atomicWriteJson(getSyncTriggerPath(), {
      requestedAt: now,
      requestedAtIso: new Date(now).toISOString(),
      reason,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Briefly wait for sidebar-cache.json to advance past prevMtimeMs after triggering the sidecar.
 */
export async function waitForCacheUpdate(prevMtimeMs, timeoutMs = 450, pollMs = 50) {
  const cachePath = getSidebarCachePath();
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      const stat = fs.statSync(cachePath);
      if (stat.mtimeMs > prevMtimeMs) {
        return true;
      }
    } catch {
      // Cache not written yet
    }
  }
  return false;
}

/**
 * Fetch sidebar conversation metadata from Antigravity's documented ConversationService API.
 */
export async function fetchConversationsViaService({
  pageSize = 100,
  maxPages = 2,
  timeoutMs = 2500,
} = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return { ok: false, conversations: null, reason: 'missing-credentials' };
  }

  const all = [];
  let pageToken = '';

  for (let page = 0; page < maxPages; page++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = { pageSize, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;

      const res = await fetch(
        `http://${addr}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        return {
          ok: false,
          conversations: page > 0 ? all : null,
          reason: `http-${res.status}`,
        };
      }
      const data = await res.json();
      const batch = Array.isArray(data?.conversations) ? data.conversations : [];
      all.push(...batch);
      pageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : '';
      if (!pageToken || batch.length === 0) break;
    } catch (err) {
      return {
        ok: false,
        conversations: page > 0 ? all : null,
        reason: err?.name === 'AbortError' ? 'timeout' : err?.message || 'fetch-failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: true, conversations: all, reason: null };
}

function execAgentApiMetadata(exe, conversationId, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const args = ['agentapi', 'get-conversation-metadata', conversationId];
    execFile(exe, args, { encoding: 'utf8', timeout: timeoutMs }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        const md = JSON.parse(stdout);
        if (!md || typeof md !== 'object') return resolve(null);
        const title = (
          md.title ||
          md.annotations?.title ||
          md.conversation?.annotations?.title ||
          md.metadata?.title ||
          ''
        ).trim();
        const summary = (
          md.summary ||
          md.state?.summary ||
          md.conversation?.state?.summary ||
          md.name ||
          ''
        ).trim();
        const rawProjectId =
          md.projectId ||
          md.metadata?.projectId ||
          md.conversation?.metadata?.projectId ||
          '';
        const projectId =
          rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : null;
        return resolve({
          id: conversationId,
          title: title || summary,
          summary,
          projectId,
          projectResolved: Boolean(rawProjectId),
          hasOfficialTitle: Boolean(title || summary),
          updateTime: md.updateTime || md.state?.updateTime || null,
          runState: md.runState || md.state?.runState || null,
        });
      } catch {
        return resolve(null);
      }
    });
  });
}

function listRecentBrainIds(limit = 25) {
  const brainDir = path.join(getAppDataDir(), 'brain');
  if (!fs.existsSync(brainDir)) return [];
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const stat = fs.statSync(tPath);
        items.push({ id: entry.name, mtimeMs: stat.mtimeMs });
      } catch {
        // skip
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, limit).map((x) => x.id);
  } catch {
    return [];
  }
}

/**
 * Sync official sidebar titles and project groups into PLUGIN_DATA/sidebar-cache.json.
 * Uses ConversationService/ListConversations first, falling back to ANTIGRAVITY_AGENTAPI_EXE
 * metadata lookup when available.
 */
export async function syncSidebarCache({ syncedBy = 'sidecar' } = {}) {
  const existingInfo = readSidebarCacheInfo();
  const merged = { ...existingInfo.conversations };

  const svc = await fetchConversationsViaService({ pageSize: 100, maxPages: 2, timeoutMs: 2500 });
  if (svc.ok && Array.isArray(svc.conversations)) {
    for (const c of svc.conversations) {
      if (!c?.id) continue;
      const rawProjectId = c.metadata?.projectId || '';
      const projectId =
        rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : null;
      const title = (c.annotations?.title || '').trim();
      const summary = (c.state?.summary || '').trim();
      merged[c.id] = {
        id: c.id,
        title: title || summary || merged[c.id]?.title || '',
        summary: summary || merged[c.id]?.summary || '',
        projectId,
        projectResolved: true,
        hasOfficialTitle: Boolean(title || summary),
        archived: Boolean(c.annotations?.archived),
        updateTime:
          c.state?.updateTime || c.metadata?.createTime || merged[c.id]?.updateTime || null,
        runState: c.state?.runState || null,
      };
    }

    atomicWriteJson(getSidebarCachePath(), {
      syncedAt: new Date().toISOString(),
      syncedViaService: true,
      syncedBy,
      conversations: merged,
    });

    return {
      ok: true,
      viaService: true,
      viaAgentApi: false,
      count: Object.keys(merged).length,
      error: null,
    };
  }

  // Fallback: query ANTIGRAVITY_AGENTAPI_EXE for recent conversations lacking official titles
  const agentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (agentApiExe) {
    const recentIds = listRecentBrainIds(25);
    const missingIds = recentIds.filter((id) => !merged[id]?.hasOfficialTitle).slice(0, 15);
    let updatedCount = 0;

    for (const cid of missingIds) {
      const meta = await execAgentApiMetadata(agentApiExe, cid);
      if (meta && (meta.hasOfficialTitle || meta.projectResolved)) {
        merged[cid] = {
          ...(merged[cid] || { id: cid }),
          ...meta,
          title: meta.title || merged[cid]?.title || '',
          summary: meta.summary || merged[cid]?.summary || '',
          projectId: meta.projectResolved ? meta.projectId : merged[cid]?.projectId ?? null,
          projectResolved: Boolean(meta.projectResolved || merged[cid]?.projectResolved),
          hasOfficialTitle: Boolean(meta.hasOfficialTitle || merged[cid]?.hasOfficialTitle),
          updateTime: meta.updateTime || merged[cid]?.updateTime || null,
          runState: meta.runState || merged[cid]?.runState || null,
        };
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      atomicWriteJson(getSidebarCachePath(), {
        syncedAt: new Date().toISOString(),
        syncedViaService: true,
        syncedBy: `${syncedBy}-agentapi`,
        conversations: merged,
      });
      return {
        ok: true,
        viaService: false,
        viaAgentApi: true,
        count: Object.keys(merged).length,
        error: null,
      };
    }
  }

  return {
    ok: false,
    viaService: false,
    viaAgentApi: false,
    count: Object.keys(merged).length,
    error: svc.reason || 'unavailable',
  };
}

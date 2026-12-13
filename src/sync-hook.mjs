import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function getAppDataDir() {
  return process.env.ANTIGRAVITY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function getConfigDir() {
  return process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
}

function getPluginDataDir() {
  return (
    process.env.PLUGIN_DATA ||
    process.env.CONTEXT_METER_DATA_DIR ||
    path.join(getAppDataDir(), 'plugin_data', 'context-meter')
  );
}

function normalizePath(p = '') {
  return String(p)
    .replace(/^file:\/\/\//i, '')
    .replace(/%3A/gi, ':')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function loadProjectsByFolder() {
  const byFolder = new Map();
  const projectsDir = path.join(getConfigDir(), 'projects');
  if (!fs.existsSync(projectsDir)) return byFolder;
  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(projectsDir, entry.name), 'utf8'));
        const resources = obj?.projectResources?.resources || [];
        for (const r of resources) {
          if (r?.folderUri && obj.id) {
            byFolder.set(normalizePath(decodeURIComponent(r.folderUri)), {
              id: obj.id,
              name: obj.name || obj.id.slice(0, 8),
            });
          }
        }
      } catch {
        // ignore malformed project file
      }
    }
  } catch {
    // ignore
  }
  return byFolder;
}

async function readStdinJson(timeoutMs = 200) {
  if (process.stdin.isTTY) return null;
  return await new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        done(raw.trim() ? JSON.parse(raw) : null);
      } catch {
        done(null);
      }
    }, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => {
      try {
        done(raw.trim() ? JSON.parse(raw) : null);
      } catch {
        done(null);
      }
    });
    process.stdin.on('error', () => done(null));
  });
}

async function fetchFromConversationService() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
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
        body: JSON.stringify({ pageSize: 100, includeArchived: false }),
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.conversations) ? data.conversations : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const isManual = process.argv.includes('--manual');
  const payload = isManual ? null : await readStdinJson(150);

  // Fast exit for mid-turn PreInvocation calls (only sync at start of user turn)
  if (!isManual && payload?.hookEventName === 'PreInvocation') {
    if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
      process.stdout.write('{}\n');
      return;
    }
  }

  const dataDir = getPluginDataDir();
  const cachePath = path.join(dataDir, 'sidebar-cache.json');

  let existing = {};
  let lastSyncedMs = 0;
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && typeof parsed.conversations === 'object') {
        existing = parsed.conversations;
      }
      if (parsed?.syncedAt) {
        lastSyncedMs = Date.parse(parsed.syncedAt) || 0;
      }
    }
  } catch {
    existing = {};
  }

  // Debounce PreInvocation syncs to at most once every 10 seconds
  if (
    !isManual &&
    payload?.hookEventName === 'PreInvocation' &&
    lastSyncedMs > 0 &&
    Date.now() - lastSyncedMs < 10_000
  ) {
    process.stdout.write('{}\n');
    return;
  }

  let updated = false;

  // 1. Primary: sync full sidebar metadata from documented ConversationService API
  const liveList = await fetchFromConversationService();
  if (Array.isArray(liveList)) {
    for (const c of liveList) {
      if (!c?.id) continue;
      const rawProjectId = c.metadata?.projectId || '';
      const projectId =
        rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : null;
      const title = (c.annotations?.title || '').trim();
      const summary = (c.state?.summary || '').trim();
      existing[c.id] = {
        id: c.id,
        title: title || summary || existing[c.id]?.title || '',
        summary: summary || existing[c.id]?.summary || '',
        projectId,
        updateTime: c.state?.updateTime || c.metadata?.createTime || existing[c.id]?.updateTime || null,
        runState: c.state?.runState || null,
      };
    }
    updated = true;
  }

  // 2. Fallback: enrich current conversation from hook stdin payload if available
  if (payload?.conversationId) {
    const cid = payload.conversationId;
    const prev = existing[cid] || { id: cid };
    let projectId = prev.projectId ?? null;
    if (!projectId && Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
      const byFolder = loadProjectsByFolder();
      for (const wp of payload.workspacePaths) {
        const hit = byFolder.get(normalizePath(wp));
        if (hit) {
          projectId = hit.id;
          break;
        }
      }
    }
    existing[cid] = {
      ...prev,
      id: cid,
      projectId,
      updateTime: new Date().toISOString(),
    };
    updated = true;
  }

  if (updated) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmpPath = `${cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify(
          {
            syncedAt: new Date().toISOString(),
            conversations: existing,
          },
          null,
          2,
        ),
        'utf8',
      );
      fs.renameSync(tmpPath, cachePath);
    } catch {
      // Never fail hook execution
    }
  }

  if (isManual) {
    console.log(
      `[sync-hook] Synced ${Object.keys(existing).length} conversations to ${cachePath}`,
    );
  } else {
    // Emit empty valid protojson object per Antigravity hooks contract
    process.stdout.write('{}\n');
  }
}

main().catch(() => {
  if (!process.argv.includes('--manual')) {
    process.stdout.write('{}\n');
  }
  process.exit(0);
});

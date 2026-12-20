import {
  getPluginDataDir,
  loadProjectsCatalog,
  matchWorkspacePathToProject,
} from './projects.mjs';
import {
  atomicWriteJson,
  fetchConversationsViaService,
  getSidebarCachePath,
  readSidebarCacheInfo,
} from './sidebar-sync.mjs';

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

  const cachePath = getSidebarCachePath();
  const cacheInfo = readSidebarCacheInfo();
  const existing = { ...cacheInfo.conversations };
  const lastSyncedMs = cacheInfo.syncedAtMs || 0;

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
  let syncedViaService = false;

  // 1. Primary: sync full sidebar metadata from documented ConversationService API
  const svc = await fetchConversationsViaService({ pageSize: 100, maxPages: 2, timeoutMs: 2000 });
  if (svc.ok && Array.isArray(svc.conversations)) {
    syncedViaService = true;
    for (const c of svc.conversations) {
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
        projectResolved: true,
        hasOfficialTitle: Boolean(title || summary),
        updateTime:
          c.state?.updateTime || c.metadata?.createTime || existing[c.id]?.updateTime || null,
        runState: c.state?.runState || null,
      };
    }
    updated = true;
  }

  // 2. Fallback: enrich current conversation from hook stdin payload (workspacePaths / cwd)
  if (payload?.conversationId) {
    const cid = payload.conversationId;
    const prev = existing[cid] || { id: cid };
    let projectId = prev.projectId ?? null;
    let projectResolved = Boolean(prev.projectResolved);

    if (!projectId) {
      const catalog = loadProjectsCatalog();
      const candidatePaths = [];
      if (Array.isArray(payload.workspacePaths)) {
        candidatePaths.push(...payload.workspacePaths);
      }
      if (typeof payload.cwd === 'string' && payload.cwd) {
        candidatePaths.push(payload.cwd);
      }
      for (const wp of candidatePaths) {
        const hit = matchWorkspacePathToProject(wp, catalog);
        if (hit) {
          projectId = hit.projectId;
          projectResolved = true;
          break;
        }
      }
    }

    existing[cid] = {
      ...prev,
      id: cid,
      projectId,
      projectResolved,
      updateTime: new Date().toISOString(),
    };
    updated = true;
  }

  if (updated) {
    atomicWriteJson(cachePath, {
      syncedAt: new Date().toISOString(),
      syncedViaService: syncedViaService || cacheInfo.syncedViaService,
      syncedBy: isManual ? 'manual' : 'hook',
      conversations: existing,
    });
  }

  if (isManual) {
    console.log(
      `[sync-hook] Synced ${Object.keys(existing).length} conversations (viaService=${syncedViaService}) to ${cachePath}`,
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

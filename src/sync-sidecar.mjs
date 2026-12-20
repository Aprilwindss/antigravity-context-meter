import fs from 'node:fs';
import { getPluginDataDir } from './projects.mjs';
import {
  TRIGGER_FILENAME,
  getSyncTriggerPath,
  syncSidebarCache,
  writeSidecarStatus,
} from './sidebar-sync.mjs';

const PERIODIC_SYNC_MS = 45_000;
const TRIGGER_POLL_MS = 1_500;
const MIN_SYNC_GAP_MS = 1_200;

const startedAt = new Date().toISOString();
const hasCredentials = Boolean(
  (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) ||
    process.env.ANTIGRAVITY_AGENTAPI_EXE,
);

let syncInFlight = false;
let pendingReason = null;
let lastSyncMs = 0;
let lastSyncAt = null;
let lastError = null;
let lastSyncedCount = 0;
let lastSeenTriggerMtimeMs = 0;
let watcher = null;
let periodicTimer = null;
let triggerPollTimer = null;
let debounceTimer = null;

function publishStatus() {
  try {
    writeSidecarStatus({
      pid: process.pid,
      startedAt,
      lastHeartbeatAt: new Date().toISOString(),
      lastSyncAt,
      lastError,
      syncedCount: lastSyncedCount,
      hasCredentials,
    });
  } catch {
    // Non-fatal
  }
}

async function runSync(reason) {
  if (syncInFlight) {
    pendingReason = reason;
    return;
  }
  const sinceLast = Date.now() - lastSyncMs;
  if (reason !== 'startup' && sinceLast < MIN_SYNC_GAP_MS) {
    return;
  }

  syncInFlight = true;
  try {
    const res = await syncSidebarCache({ syncedBy: 'sidecar' });
    lastSyncMs = Date.now();
    if (res.ok) {
      const countChanged = res.count !== lastSyncedCount;
      const recovered = Boolean(lastError);
      lastSyncAt = new Date(lastSyncMs).toISOString();
      lastSyncedCount = res.count;
      lastError = null;
      if (reason !== 'periodic' || countChanged || recovered) {
        console.log(
          `[context-meter-sidecar] synced ${res.count} conversations (${reason}, viaService=${res.viaService}, viaAgentApi=${res.viaAgentApi})`,
        );
      }
    } else {
      lastError = res.error || 'sync-failed';
      if (reason === 'startup') {
        console.log(`[context-meter-sidecar] startup sync skipped/failed: ${lastError}`);
      }
    }
  } catch (err) {
    lastError = err?.message || String(err);
  } finally {
    syncInFlight = false;
    publishStatus();
    if (pendingReason) {
      const next = pendingReason;
      pendingReason = null;
      setTimeout(() => runSync(next), 250);
    }
  }
}

function scheduleTriggerSync(reason) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runSync(reason);
  }, 120);
}

function checkTriggerFile() {
  try {
    const triggerPath = getSyncTriggerPath();
    if (!fs.existsSync(triggerPath)) return;
    const stat = fs.statSync(triggerPath);
    if (stat.mtimeMs > lastSeenTriggerMtimeMs) {
      lastSeenTriggerMtimeMs = stat.mtimeMs;
      scheduleTriggerSync('trigger');
    }
  } catch {
    // Ignore transient stat races
  }
}

function startWatcher() {
  const dataDir = getPluginDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  checkTriggerFile();

  try {
    watcher = fs.watch(dataDir, { persistent: true }, (_eventType, filename) => {
      if (!filename || String(filename) === TRIGGER_FILENAME) {
        checkTriggerFile();
      }
    });
    watcher.on('error', () => {
      // Fallback polling timer keeps working even if fs.watch fails
    });
  } catch {
    // Fallback polling timer keeps working
  }
}

function shutdown() {
  if (debounceTimer) clearTimeout(debounceTimer);
  if (periodicTimer) clearInterval(periodicTimer);
  if (triggerPollTimer) clearInterval(triggerPollTimer);
  if (watcher) {
    try {
      watcher.close();
    } catch {
      // ignore
    }
  }
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

async function main() {
  console.log(
    `[context-meter-sidecar] starting (pid=${process.pid}, hasCredentials=${hasCredentials}, dataDir=${getPluginDataDir()})`,
  );
  publishStatus();
  startWatcher();

  // Initial sync immediately on startup (with one short retry if LS is still warming up)
  await runSync('startup');
  if (!lastSyncAt && hasCredentials) {
    setTimeout(() => runSync('startup-retry'), 3000);
  }

  triggerPollTimer = setInterval(checkTriggerFile, TRIGGER_POLL_MS);
  periodicTimer = setInterval(() => {
    publishStatus();
    runSync('periodic');
  }, PERIODIC_SYNC_MS);
}

main().catch((err) => {
  console.error('[context-meter-sidecar] fatal:', err);
  process.exit(1);
});

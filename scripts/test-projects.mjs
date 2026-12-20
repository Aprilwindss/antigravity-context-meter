import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractResourceFolderUris,
  getAppDataDir,
  inferProjectFromTranscriptText,
  loadProjectsCatalog,
  matchWorkspacePathToProject,
  normalizeFolderPath,
} from '../src/projects.mjs';
import {
  atomicWriteJson,
  getSidebarCachePath,
  readSidebarCacheInfo,
  readSidecarStatus,
  requestBackgroundSync,
  waitForCacheUpdate,
  writeSidecarStatus,
} from '../src/sidebar-sync.mjs';

// 1. normalizeFolderPath across Windows / POSIX / URL encoding
assert.equal(
  normalizeFolderPath('file:///c%3A/Users/Alice/Desktop/vibe-coding/'),
  'c:/users/alice/desktop/vibe-coding',
);
assert.equal(
  normalizeFolderPath('C:\\Users\\Alice\\Desktop\\vibe-coding\\'),
  'c:/users/alice/desktop/vibe-coding',
);
assert.equal(
  normalizeFolderPath('file:///Users/alice/my%20repo/'),
  '/users/alice/my repo',
);

// 2. extractResourceFolderUris for flat & nested resource shapes (gitFolder, localFolder, etc.)
assert.deepEqual(extractResourceFolderUris({ folderUri: 'file:///c%3A/work/flat' }), [
  'file:///c%3A/work/flat',
]);
assert.deepEqual(
  extractResourceFolderUris({ gitFolder: { folderUri: 'file:///c%3A/work/git-repo' } }),
  ['file:///c%3A/work/git-repo'],
);
assert.deepEqual(
  extractResourceFolderUris({ localFolder: { folderUri: 'file:///Users/dev/local-repo' } }),
  ['file:///Users/dev/local-repo'],
);

// 3. loadProjectsCatalog + workspace matching + boundary safety
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-meter-proj-test-'));
try {
  fs.writeFileSync(
    path.join(tmpDir, 'proj-git.json'),
    JSON.stringify({
      id: '64364c4b-264c-4d9d-a561-969da76734b2',
      name: 'my-git-project',
      projectResources: {
        resources: [
          {
            gitFolder: {
              folderUri: 'file:///c%3A/Users/Dev/vibe-coding',
            },
          },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(tmpDir, 'proj-sub.json'),
    JSON.stringify({
      id: 'sub-proj-id',
      name: 'nested-subproject',
      projectResources: {
        resources: [
          {
            localFolder: {
              folderUri: 'file:///c%3A/Users/Dev/vibe-coding/sub-app',
            },
          },
        ],
      },
    }),
  );

  const catalog = loadProjectsCatalog(tmpDir);
  assert.equal(catalog.byId.get('64364c4b-264c-4d9d-a561-969da76734b2')?.name, 'my-git-project');

  // Exact match
  assert.equal(
    matchWorkspacePathToProject('C:\\Users\\Dev\\vibe-coding', catalog)?.projectName,
    'my-git-project',
  );
  // Longest-prefix match wins for nested subproject
  assert.equal(
    matchWorkspacePathToProject('C:\\Users\\Dev\\vibe-coding\\sub-app\\src', catalog)?.projectName,
    'nested-subproject',
  );
  // Strict path boundary: "vibe-coding-2" must NOT match "vibe-coding"
  assert.equal(
    matchWorkspacePathToProject('C:\\Users\\Dev\\vibe-coding-2', catalog),
    null,
  );

  // 4. Historical transcript inference (no sidebar-cache.json needed!)
  const fakeTranscriptGit = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    tool_calls: [{ name: 'read_file', args: { Path: 'C:\\Users\\Dev\\vibe-coding\\README.md' } }],
  });
  assert.equal(
    inferProjectFromTranscriptText(fakeTranscriptGit, catalog)?.projectName,
    'my-git-project',
  );

  const fakeTranscriptBoundary = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    tool_calls: [{ name: 'read_file', args: { Path: 'C:\\Users\\Dev\\vibe-coding-other\\index.js' } }],
  });
  assert.equal(inferProjectFromTranscriptText(fakeTranscriptBoundary, catalog), null);

  // 5. Sidecar appData resolution + trigger/cache-wait protocol
  const fakeAppData = path.join(tmpDir, 'fake-app-data');
  const fakeExecData = path.join(fakeAppData, 'sidecar_data', 'context-meter', 'sidebar-sync', 'data');
  const prevEnv = {
    ANTIGRAVITY_DATA_DIR: process.env.ANTIGRAVITY_DATA_DIR,
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
    CONTEXT_METER_DATA_DIR: process.env.CONTEXT_METER_DATA_DIR,
  };
  try {
    delete process.env.ANTIGRAVITY_DATA_DIR;
    delete process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = fakeExecData;
    assert.equal(getAppDataDir(), fakeAppData);

    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = fakeAppData;
    assert.equal(getAppDataDir(), fakeAppData);

    const fakePluginData = path.join(tmpDir, 'plugin-data');
    process.env.CONTEXT_METER_DATA_DIR = fakePluginData;

    assert.equal(readSidecarStatus().active, false);
    writeSidecarStatus({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      lastHeartbeatAt: new Date().toISOString(),
      lastSyncAt: new Date().toISOString(),
      lastError: null,
      hasCredentials: true,
    });
    const status = readSidecarStatus();
    assert.equal(status.active, true);
    assert.equal(status.hasCredentials, true);

    assert.equal(requestBackgroundSync('unit-test', { force: true }), true);
    const cacheBefore = readSidebarCacheInfo();
    assert.equal(cacheBefore.exists, false);

    setTimeout(() => {
      atomicWriteJson(getSidebarCachePath(), {
        syncedAt: new Date().toISOString(),
        syncedViaService: true,
        syncedBy: 'sidecar',
        conversations: { 'conv-1': { id: 'conv-1', title: 'Official Title', hasOfficialTitle: true } },
      });
    }, 60);

    const updated = await waitForCacheUpdate(cacheBefore.mtimeMs, 600, 25);
    assert.equal(updated, true);
    const cacheAfter = readSidebarCacheInfo();
    assert.equal(cacheAfter.exists, true);
    assert.equal(cacheAfter.conversations['conv-1']?.title, 'Official Title');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log('[test-projects] All project resolution, inference & sidecar-sync tests passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

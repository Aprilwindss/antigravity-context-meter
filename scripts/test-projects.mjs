import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractResourceFolderUris,
  inferProjectFromTranscriptText,
  loadProjectsCatalog,
  matchWorkspacePathToProject,
  normalizeFolderPath,
} from '../src/projects.mjs';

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

  console.log('[test-projects] All project resolution & inference tests passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

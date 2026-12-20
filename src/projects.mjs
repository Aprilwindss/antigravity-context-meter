import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getAppDataDir() {
  if (process.env.ANTIGRAVITY_DATA_DIR) {
    return process.env.ANTIGRAVITY_DATA_DIR;
  }
  const sidecarAppData = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (sidecarAppData && path.isAbsolute(sidecarAppData)) {
    return sidecarAppData;
  }
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir && path.isAbsolute(execDataDir)) {
    let cur = execDataDir;
    while (cur && cur !== path.dirname(cur)) {
      if (path.basename(cur) === 'sidecar_data') {
        return path.dirname(cur);
      }
      cur = path.dirname(cur);
    }
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getConfigDir() {
  return process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
}

export function getPluginDataDir() {
  return (
    process.env.CONTEXT_METER_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(getAppDataDir(), 'plugin_data', 'context-meter')
  );
}

/**
 * Normalize a file URI or OS path into a canonical forward-slash form for matching.
 * Examples:
 *   "file:///c%3A/Users/Foo/Repo/" -> "c:/users/foo/repo"
 *   "C:\\Users\\Foo\\Repo\\"       -> "c:/users/foo/repo"
 *   "file:///Users/foo/my%20repo"  -> "/users/foo/my repo"
 */
export function normalizeFolderPath(raw = '') {
  if (!raw || typeof raw !== 'string') return '';
  let str = raw.trim();
  if (!str) return '';

  // Decode URI percent-encoding safely (e.g., %3A -> :, %20 -> space)
  try {
    if (str.includes('%')) {
      str = decodeURIComponent(str);
    }
  } catch {
    // Keep original if malformed percent sequence
  }

  // Strip file:// scheme while preserving leading "/" on POSIX paths
  if (/^file:\/\//i.test(str)) {
    str = str.replace(/^file:\/\//i, '');
    // Windows file URIs look like "/c:/Users/..." -> strip leading "/" before drive letter
    if (/^\/[a-zA-Z]:/.test(str)) {
      str = str.slice(1);
    }
  }

  // Normalize slashes and collapse repeated separators
  str = str.replace(/\\+/g, '/').replace(/\/+/g, '/');

  // Remove trailing slash (except root "/" or "c:/")
  if (str.length > 1 && !/^[a-zA-Z]:\/$/.test(str)) {
    str = str.replace(/\/+$/, '');
  }

  // Lowercase for case-insensitive matching (Windows drive paths & cross-casing resilience)
  return str.toLowerCase();
}

/**
 * Extract all folder URIs from a projectResources.resources[] entry.
 * Supports flat and nested Antigravity project JSON shapes:
 *   - r.folderUri
 *   - r.gitFolder.folderUri
 *   - r.localFolder.folderUri
 *   - r.gitRepo.folderUri
 *   - r.workspaceUri / r.uri
 *   - Any nested object containing folderUri / workspaceUri / rootUri
 */
export function extractResourceFolderUris(resource) {
  const uris = [];
  if (!resource || typeof resource !== 'object') return uris;

  const directCandidates = [
    resource.gitFolder?.folderUri,
    resource.localFolder?.folderUri,
    resource.gitRepo?.folderUri,
    resource.remoteFolder?.folderUri,
    resource.folderUri,
    resource.workspaceUri,
    resource.rootUri,
    resource.uri,
    resource.path,
  ];

  for (const val of directCandidates) {
    if (typeof val === 'string' && val.trim()) {
      uris.push(val.trim());
    }
  }

  // Defensive 1-level nested scan for future Antigravity resource wrappers
  for (const val of Object.values(resource)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const key of ['folderUri', 'workspaceUri', 'rootUri', 'uri', 'path']) {
        if (typeof val[key] === 'string' && val[key].trim()) {
          uris.push(val[key].trim());
        }
      }
    }
  }

  return [...new Set(uris)];
}

/**
 * Derive a display name for a project JSON entry.
 */
function deriveProjectName(obj, folderUris) {
  if (typeof obj?.name === 'string' && obj.name.trim()) {
    return obj.name.trim();
  }
  if (folderUris.length > 0) {
    const norm = normalizeFolderPath(folderUris[0]);
    const base = norm.split('/').filter(Boolean).pop();
    if (base) return base;
  }
  return obj?.id ? obj.id.slice(0, 8) : 'project';
}

/**
 * Load all local Antigravity projects from ~/.gemini/config/projects/*.json.
 * Returns:
 *   - byId: Map<projectId, { id, name, folderPaths: string[] }>
 *   - folders: Array<{ normalizedPath, projectId, projectName }> sorted longest-first
 */
export function loadProjectsCatalog(projectsDir = path.join(getConfigDir(), 'projects')) {
  const byId = new Map();
  const folders = [];

  if (!fs.existsSync(projectsDir)) {
    return { byId, folders };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return { byId, folders };
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(projectsDir, entry.name), 'utf8');
      const obj = JSON.parse(raw);
      if (!obj?.id) continue;

      const resources = Array.isArray(obj.projectResources?.resources)
        ? obj.projectResources.resources
        : [];
      const rawUris = [];
      for (const r of resources) {
        rawUris.push(...extractResourceFolderUris(r));
      }

      const normalizedPaths = [...new Set(rawUris.map(normalizeFolderPath).filter(Boolean))];
      const name = deriveProjectName(obj, rawUris);

      byId.set(obj.id, {
        id: obj.id,
        name,
        folderPaths: normalizedPaths,
      });

      for (const normPath of normalizedPaths) {
        folders.push({
          normalizedPath: normPath,
          projectId: obj.id,
          projectName: name,
        });
      }
    } catch {
      // Ignore malformed project JSON
    }
  }

  // Sort longest folder path first so nested sub-projects win over parent directories
  folders.sort((a, b) => b.normalizedPath.length - a.normalizedPath.length);
  return { byId, folders };
}

/**
 * Match a workspace path (e.g. from hook stdin workspacePaths) to a known project.
 * Matches exact folder path OR any child path inside the project folder.
 */
export function matchWorkspacePathToProject(workspacePath, catalog) {
  const norm = normalizeFolderPath(workspacePath);
  if (!norm || !catalog?.folders?.length) return null;

  for (const entry of catalog.folders) {
    const p = entry.normalizedPath;
    if (norm === p || norm.startsWith(`${p}/`)) {
      return {
        projectId: entry.projectId,
        projectName: entry.projectName,
      };
    }
  }
  return null;
}

const PATH_BOUNDARY_AFTER = new Set(['', '/', '"', "'", ' ', '\t', '\r', '\n', ',', ')', ']', '}', ';']);
const PATH_BOUNDARY_BEFORE = new Set(['', '/', '"', "'", ' ', '\t', '\r', '\n', ':', '(', '[', '{', '=']);

/**
 * Infer a historical conversation's project by checking whether tool call paths or
 * workspace references inside its transcript.jsonl belong to any known project folder.
 *
 * Uses normalized forward-slash matching with strict path-boundary checks so "/foo"
 * never falsely matches "/foobar". Picks the project with the strongest match
 * (most occurrences, breaking ties by longest/most-specific project path).
 */
export function inferProjectFromTranscriptText(rawTranscript, catalog) {
  if (!rawTranscript || !catalog?.folders?.length) return null;

  // Normalize JSON-escaped backslashes ("\\\\" -> "/") and single backslashes ("\\" -> "/")
  const normalized = rawTranscript
    .toLowerCase()
    .replace(/\\+/g, '/')
    .replace(/%3a/g, ':')
    .replace(/%20/g, ' ');

  let bestMatch = null;
  let bestScore = 0;

  for (const entry of catalog.folders) {
    const needle = entry.normalizedPath;
    if (!needle || needle.length < 3) continue;

    let count = 0;
    let searchFrom = 0;
    while (count < 20) {
      const idx = normalized.indexOf(needle, searchFrom);
      if (idx === -1) break;
      searchFrom = idx + needle.length;

      const beforeCh = idx > 0 ? normalized[idx - 1] : '';
      const afterCh = idx + needle.length < normalized.length ? normalized[idx + needle.length] : '';

      // Must start at a delimiter (or after "file:///" which ends with "/")
      // and end at a path boundary (not mid-folder-name like "/vibe-coding-2").
      const validBefore =
        PATH_BOUNDARY_BEFORE.has(beforeCh) ||
        (needle.startsWith('/') && beforeCh === '');
      const validAfter = PATH_BOUNDARY_AFTER.has(afterCh);

      if (validBefore && validAfter) {
        count += 1;
      }
    }

    if (count > 0) {
      // Favor more frequent hits; break ties by longer (more specific) project path
      const score = count * 1000 + needle.length;
      if (score > bestScore) {
        bestScore = score;
        bestMatch = {
          projectId: entry.projectId,
          projectName: entry.projectName,
        };
      }
    }
  }

  return bestMatch;
}

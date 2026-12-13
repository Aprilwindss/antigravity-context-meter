import fs from 'node:fs';
import path from 'node:path';
import { getPluginDataDir } from './transcript.mjs';

export const DEFAULT_SETTINGS = {
  sweetSpotTokens: 200_000,
  contextLimitOverride: 0,
  autoRefresh: true,
  defaultExpanded: false,
  collapsedProjects: [],
};

function getSettingsPath() {
  return path.join(getPluginDataDir(), 'settings.json');
}

export function loadSettings() {
  const filePath = getSettingsPath();
  if (!fs.existsSync(filePath)) {
    return { ...DEFAULT_SETTINGS, collapsedProjects: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return sanitizeSettings(raw);
  } catch {
    return { ...DEFAULT_SETTINGS, collapsedProjects: [] };
  }
}

export function sanitizeSettings(input = {}) {
  const prev = typeof input === 'object' && input !== null ? input : {};
  const sweetSpotTokens =
    typeof prev.sweetSpotTokens === 'number' && Number.isFinite(prev.sweetSpotTokens) && prev.sweetSpotTokens >= 0
      ? Math.round(prev.sweetSpotTokens)
      : DEFAULT_SETTINGS.sweetSpotTokens;

  const contextLimitOverride =
    typeof prev.contextLimitOverride === 'number' &&
    Number.isFinite(prev.contextLimitOverride) &&
    prev.contextLimitOverride >= 0
      ? Math.round(prev.contextLimitOverride)
      : DEFAULT_SETTINGS.contextLimitOverride;

  const autoRefresh =
    typeof prev.autoRefresh === 'boolean' ? prev.autoRefresh : DEFAULT_SETTINGS.autoRefresh;

  const defaultExpanded =
    typeof prev.defaultExpanded === 'boolean'
      ? prev.defaultExpanded
      : DEFAULT_SETTINGS.defaultExpanded;

  const collapsedProjects = Array.isArray(prev.collapsedProjects)
    ? [...new Set(prev.collapsedProjects.filter((x) => typeof x === 'string' && x.length > 0))]
    : [];

  return {
    sweetSpotTokens,
    contextLimitOverride,
    autoRefresh,
    defaultExpanded,
    collapsedProjects,
  };
}

export function saveSettings(patch = {}) {
  const current = loadSettings();
  const merged = sanitizeSettings({ ...current, ...patch });
  const dataDir = getPluginDataDir();
  const filePath = getSettingsPath();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Best-effort persistence
  }
  return merged;
}

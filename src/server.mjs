import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { getContextUsage, listRecentConversations } from './transcript.mjs';
import { loadSettings, saveSettings } from './settings.mjs';
import {
  readSidebarCacheInfo,
  readSidecarStatus,
  requestBackgroundSync,
  waitForCacheUpdate,
} from './sidebar-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--data_dir=')) {
    process.env.CONTEXT_METER_DATA_DIR = arg.slice('--data_dir='.length);
  }
}

const APP_URI = 'ui://context-meter/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function loadAppHtml() {
  const candidates = [
    process.env.CONTEXT_METER_APP_HTML,
    path.resolve(__dirname, 'app.html'),
    path.resolve(__dirname, '..', 'dist', 'app.html'),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8');
    }
  }

  return `<!doctype html><html><body style="font-family:system-ui;padding:16px;">
    <h3>Context Meter UI not built</h3>
    <p>Run <code>npm run build</code> to generate <code>dist/app.html</code>.</p>
  </body></html>`;
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function buildTextSummary(data) {
  if (!data.found) {
    return data.error || 'Unable to locate conversation transcript.';
  }

  const projectPrefix = data.projectName ? `[${data.projectName}] ` : '';
  const lines = [
    `Context Usage — ${projectPrefix}${data.title} (${data.conversationId.slice(0, 8)})`,
    `- Current Context: ${formatNumber(data.currentContextTokens)} / ${formatNumber(data.contextLimit)} tokens (${data.utilizationPercent}% — ${data.healthStatus})`,
    `- Model: ${data.latestModel} | Turns: ${data.turnCount}`,
    `- Prompt Cache Hit Rate: ${data.latestCacheHitRate}% (latest turn) / ${data.overallCacheHitRate}% (overall)`,
    `- Cumulative Tokens: ${formatNumber(data.totalInputTokens)} input (${formatNumber(data.totalCacheReadTokens)} cached) + ${formatNumber(data.totalOutputTokens)} output`,
    `- Status: ${data.recommendation}`,
  ];

  if (data.tokenSpeed?.latestTps !== null && data.tokenSpeed?.latestTps !== undefined) {
    lines.push(
      `- Token Speed: ${data.tokenSpeed.latestTps} t/s (recent avg ${data.tokenSpeed.recentAvgTps ?? '—'} t/s, peak ${data.tokenSpeed.peakTps ?? '—'} t/s)`,
    );
  }

  if (data.burnRate?.avgDeltaRecent > 0) {
    const sweetStr =
      data.burnRate.estTurnsToSweetSpot !== null
        ? ` | ~${data.burnRate.estTurnsToSweetSpot} turns to sweet-spot`
        : '';
    lines.push(
      `- Burn Rate: +${formatNumber(data.burnRate.avgDeltaRecent)} tokens/turn (recent 5)${sweetStr}`,
    );
  }

  if (data.topSpikes && data.topSpikes.length > 0) {
    const top = data.topSpikes[0];
    const tools = top.triggeredByTools?.length ? ` via ${top.triggeredByTools.join(', ')}` : '';
    lines.push(
      `- Largest Context Spike: +${formatNumber(top.deltaInputTokens)} tokens at Turn ${top.turnIndex}${tools}`,
    );
  }

  return lines.join('\n');
}

const server = new Server(
  {
    name: 'antigravity-context-meter',
    version: '0.3.2',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'open_context_meter',
        title: 'Context Meter',
        description:
          'Open the interactive Context Meter dashboard in the side pane or sidebar to inspect real-time context window consumption, per-turn token growth, and prompt cache hit rate.',
        inputSchema: {
          type: 'object',
          properties: {
            conversation_id: {
              type: 'string',
              description:
                'Optional Antigravity conversation ID. Defaults to the current or most recently active conversation.',
            },
            context_limit: {
              type: 'number',
              description:
                'Optional override for the model context window size in tokens (e.g., 1000000 or 200000).',
            },
            view_mode: {
              type: 'string',
              enum: ['compact', 'expanded'],
              description:
                'Initial UI density. Defaults to "compact" for a slim persistent side-pane meter; use "expanded" for full charts and spikes.',
            },
          },
        },
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'aux_pane', title: 'Context Meter' },
              { type: 'global', title: 'Context Meter' },
            ],
          },
        },
      },
      {
        name: 'get_context_usage',
        title: 'Get Context Usage',
        description:
          'Inspect current conversation context window consumption, prompt cache hit rate, cumulative token counts, and largest context spikes, rendering an inline visual meter.',
        inputSchema: {
          type: 'object',
          properties: {
            conversation_id: {
              type: 'string',
              description:
                'Optional Antigravity conversation ID. Defaults to the current or most recently active conversation.',
            },
            context_limit: {
              type: 'number',
              description:
                'Optional override for the model context window size in tokens.',
            },
            view_mode: {
              type: 'string',
              enum: ['compact', 'expanded'],
              description:
                'Initial UI density ("compact" or "expanded"). Defaults to "compact".',
            },
          },
        },
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
        },
      },
      {
        name: 'app_refresh_usage',
        title: 'Refresh Context Usage (App Only)',
        description: 'Internal tool called by the Context Meter UI to refresh metrics or switch conversations.',
        inputSchema: {
          type: 'object',
          properties: {
            conversation_id: { type: 'string' },
            context_limit: { type: 'number' },
            sweet_spot_tokens: { type: 'number' },
            include_recent: { type: 'boolean' },
            follow_latest: { type: 'boolean' },
            sync_sidebar: { type: 'boolean' },
          },
        },
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
      {
        name: 'app_save_settings',
        title: 'Save Context Meter Settings (App Only)',
        description: 'Internal tool called by the Context Meter UI to persist preferences in PLUGIN_DATA/settings.json.',
        inputSchema: {
          type: 'object',
          properties: {
            sweetSpotTokens: { type: 'number' },
            contextLimitOverride: { type: 'number' },
            autoRefresh: { type: 'boolean' },
            defaultExpanded: { type: 'boolean' },
            collapsedProjects: {
              type: 'array',
              items: { type: 'string' },
            },
          },
        },
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
      {
        name: 'app_list_conversations',
        title: 'List Recent Conversations (App Only)',
        description: 'Internal tool called by the Context Meter UI to list recent local conversations.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number' },
          },
        },
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === 'open_context_meter' || name === 'get_context_usage' || name === 'app_refresh_usage') {
    const settings = loadSettings();
    const isLightRefresh = name === 'app_refresh_usage' && args.include_recent === false;
    const isEntryOpen = name === 'open_context_meter' || name === 'get_context_usage';
    const explicitSidebarSync = args.sync_sidebar === true;

    const sidecarStatus = readSidecarStatus();
    const cacheBefore = readSidebarCacheInfo();
    const cacheAgeMs = cacheBefore.syncedAtMs ? Date.now() - cacheBefore.syncedAtMs : Infinity;

    let triggeredSync = false;
    let cacheUpdated = false;
    const shouldTriggerBefore =
      !isLightRefresh &&
      (explicitSidebarSync ||
        (isEntryOpen && (!cacheBefore.exists || cacheAgeMs > 8_000)) ||
        (!isEntryOpen && (!cacheBefore.exists || cacheAgeMs > 25_000)));

    if (shouldTriggerBefore) {
      triggeredSync = requestBackgroundSync(explicitSidebarSync ? 'drawer-open' : name, {
        minIntervalMs: explicitSidebarSync || isEntryOpen ? 2_000 : 8_000,
        force: explicitSidebarSync,
      });
      if (triggeredSync && sidecarStatus.active && sidecarStatus.hasCredentials) {
        cacheUpdated = await waitForCacheUpdate(cacheBefore.mtimeMs, isEntryOpen ? 450 : 350);
      }
    }

    const effectiveLimit =
      typeof args.context_limit === 'number' && args.context_limit > 0
        ? args.context_limit
        : settings.contextLimitOverride > 0
          ? settings.contextLimitOverride
          : undefined;
    const effectiveSweetSpot =
      typeof args.sweet_spot_tokens === 'number' && args.sweet_spot_tokens >= 0
        ? args.sweet_spot_tokens
        : settings.sweetSpotTokens;

    const usageQuery = {
      conversationId: typeof args.conversation_id === 'string' && args.conversation_id ? args.conversation_id : undefined,
      contextLimit: effectiveLimit,
      sweetSpotTokens: effectiveSweetSpot,
      includeRecent: !isLightRefresh,
      viewMode:
        args.view_mode === 'expanded'
          ? 'expanded'
          : args.view_mode === 'compact'
            ? 'compact'
            : settings.defaultExpanded
              ? 'expanded'
              : 'compact',
      followLatest: args.follow_latest === true,
    };

    let data = await getContextUsage(usageQuery);

    // If new conversations appeared since the last sync, wake the background sidecar
    // immediately and briefly wait once so the user gets official titles automatically.
    if (!isLightRefresh && data.hasUncachedTitles && !triggeredSync) {
      const mtimeSnap = readSidebarCacheInfo().mtimeMs;
      triggeredSync = requestBackgroundSync('uncached-titles', { minIntervalMs: 3_000 });
      if (triggeredSync && sidecarStatus.active && sidecarStatus.hasCredentials) {
        cacheUpdated = await waitForCacheUpdate(mtimeSnap, 400);
        if (cacheUpdated) {
          data = await getContextUsage(usageQuery);
        }
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: buildTextSummary(data),
        },
      ],
      structuredContent: {
        ...data,
        settings,
        sidecarSync: {
          active: sidecarStatus.active,
          hasCredentials: sidecarStatus.hasCredentials,
          lastSyncAt: sidecarStatus.lastSyncAt,
          pending: Boolean(triggeredSync && !cacheUpdated && sidecarStatus.active),
        },
      },
    };
  }

  if (name === 'app_save_settings') {
    const saved = saveSettings(args);
    return {
      content: [{ type: 'text', text: 'Settings saved.' }],
      structuredContent: { settings: saved },
    };
  }

  if (name === 'app_list_conversations') {
    const limit = typeof args.limit === 'number' ? args.limit : 30;
    const pack = await listRecentConversations(limit);
    return {
      content: [
        {
          type: 'text',
          text: `Found ${pack.list.length} recent conversations.`,
        },
      ],
      structuredContent: {
        conversations: pack.list,
        groupedConversations: pack.grouped,
      },
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: APP_URI,
        name: 'Context Meter UI',
        description: 'Interactive context consumption and token telemetry dashboard.',
        mimeType: APP_MIME_TYPE,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }

  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[context-meter] fatal error:', err);
  process.exit(1);
});

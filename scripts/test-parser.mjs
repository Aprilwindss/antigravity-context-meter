import { getContextUsage } from '../src/transcript.mjs';

const usage = await getContextUsage();
if (!usage.found) {
  console.log('No transcript found:', usage.error);
  process.exit(0);
}

console.log(
  JSON.stringify(
    {
      conversationId: usage.conversationId,
      title: usage.title,
      latestModel: usage.latestModel,
      currentContextTokens: usage.currentContextTokens,
      contextLimit: usage.contextLimit,
      utilizationPercent: usage.utilizationPercent,
      healthStatus: usage.healthStatus,
      latestCacheHitRate: usage.latestCacheHitRate,
      overallCacheHitRate: usage.overallCacheHitRate,
      totalInputTokens: usage.totalInputTokens,
      totalOutputTokens: usage.totalOutputTokens,
      turnCount: usage.turnCount,
      topSpikes: usage.topSpikes,
      recentConversationCount: usage.recentConversations.length,
    },
    null,
    2,
  ),
);

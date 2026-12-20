import { loadConfig } from './lib/config.mjs';
import { configureNetwork } from './lib/network.mjs';
import { modeFor } from './lib/store.mjs';
import { createRouter } from './brain/unified-router.mjs';
import { createQQ } from './adapters/qq.mjs';
import { runWechat } from './adapters/wechat.mjs';
import { createDelivery } from './lib/delivery.mjs';
import { agyInstalled, agyModel, closeAgyPools, createAgyReadiness, runAgyText } from './brain/agy.mjs';
import { resolveAuxBackend, runAuxText } from './brain/aux-llm.mjs';
import { createAgyTools } from './plugins/agy/tools.mjs';
import { createSchedules } from './lib/schedules.mjs';
import { createScheduledDelivery } from './lib/scheduled-delivery.mjs';
import { scheduledTask } from './lib/scheduled-turn.mjs';
import { registerTimelySearchPlans } from './lib/timely-search-plans.mjs';
import { createNewsAccess } from './lib/news-context.mjs';
import { createWake } from './lib/wake.mjs';
import { wakeMessage } from './lib/wake-turn.mjs';
import { createPluginAdmin } from './lib/plugin-admin.mjs';
import { createGroupModerationSettings } from './lib/group-moderation-settings.mjs';
import { createGroupReplySettings } from './lib/group-reply-settings.mjs';
import { createPrivateContacts } from './lib/private-contacts.mjs';
import { createLivingMemory, livingMemoryActive } from './lib/livingmemory.mjs';
import { createMemoryForgetManager } from './lib/memory-forget.mjs';
import { createStickerManager } from './lib/stickers.mjs';
import { createBilibot } from './lib/bilibili-ai-bot.mjs';
import { createWorkFiles } from './lib/local-files.mjs';
import { createSessionCompacts } from './lib/session-compacts.mjs';
import { createGroupTopicSettings } from './lib/group-topic-settings.mjs';
import { createTopicManager } from './lib/topic-threads.mjs';

const config = loadConfig();
const moderationSettings = await createGroupModerationSettings(config).catch(() => {
  console.error('[plugins] group moderation settings unavailable; using startup configuration');
});
const groupReplySettings = await createGroupReplySettings(config).catch(() => {
  console.error('[plugins] group reply settings unavailable; using startup configuration');
});
const livingMemory = livingMemoryActive(config.root) ? createLivingMemory(config.root) : undefined;
const status = { startedAt: new Date().toISOString(), brain: config.brain, workBackend: 'agy-cli', brainReady: false, wechat: 'disabled', completed: 0, failed: 0 };
let agyTools;
const agyReadiness = createAgyReadiness(() => agyInstalled(config), () => Boolean(agyTools));
const refreshBrain = async () => {
  status.brainReady = await agyReadiness.refresh();
  status.model = agyModel(config);
};
const refreshMemory = async () => {
  if (!livingMemory) return;
  try { status.memory = await livingMemory.status(); }
  catch { status.memory = { backend: 'LivingMemory', unavailable: true }; }
};
await refreshMemory();
const abort = new AbortController();
const memoryForget = livingMemory ? await createMemoryForgetManager(config, { livingMemory, lifetime: abort.signal }).catch(() => {
  console.error('[memory-forget] settings unavailable; auto-forget disabled');
}) : undefined;
let qq;
let schedules;
try {
  schedules = await createSchedules(config, { ready: task => status.brainReady && (task.origin.channel === 'qq' ? qq?.connected() : status.wechat === 'polling') });
  status.schedule = 'ready';
} catch {
  status.schedule = 'unavailable';
  console.error('[schedule] state unavailable; preserved without repair. Chat remains available.');
}
if (schedules) {
  try { await registerTimelySearchPlans(schedules, config); }
  catch { console.error('[timely-search] plan registration failed; existing plans remain available.'); }
}
const news = createNewsAccess(config);
const bilibot = createBilibot(config, livingMemory, runAgyText, { getTools: () => agyTools });
let wake;
try {
  wake = await createWake(config, { livingMemory, biliActivity: bilibot?.recentActivity,
    ready: () => status.brainReady && qq?.connected(), friends: () => qq.wakeFriends() });
  status.wake = 'ready';
} catch { status.wake = 'unavailable'; console.error('[wake] state unavailable; preserved without repair. Chat remains available.'); }
let stickers;
if (config.qqEnabled !== false || config.wechatEnabled !== false) {
  stickers = await createStickerManager(config).catch(() => console.error('[stickers] library unavailable; chat continues'));
  status.stickers = stickers ? 'ready' : 'unavailable';
}
const topicSettings = await createGroupTopicSettings(config).catch(() => {
  console.error('[topics] settings unavailable; using defaults');
});
const summarizeText = ({ instructions, prompt, signal }) => runAuxText({ system: instructions, prompt, maxTokens: 512, signal }, { ...config, maxTurnMs: 30000 });
const sessionCompacts = createSessionCompacts(config, {
  lifetime: abort.signal,
  summarize: summarizeText,
});
const topicManager = createTopicManager(config, {
  settings: topicSettings,
  livingMemory,
  summarize: summarizeText,
  sessionCompacts,
  lifetime: abort.signal,
});
const runtimeStatus = () => ({ ...status, auxBackend: resolveAuxBackend(config), guestBrain: config.guestBrain, qqEnabled: config.qqEnabled, groupModerationEnabled: config.groupModerationEnabled, topics: topicSettings?.enabled === false ? 'disabled' : 'ready', qqConnected: Boolean(qq?.connected()) });
const privateContacts = await createPrivateContacts(config).catch(() => {
  console.error('[contacts] private contact store unavailable; chat continues');
});
const admin = await createPluginAdmin(config, { wake, livingMemory, memoryForget, stickers, bilibot, runtimeStatus, privateContacts, moderationSettings, groupReplySettings, topicSettings, topicManager,
  qqFriends: () => qq?.connected() ? qq.wakeFriends() : Promise.reject(new Error('QQ offline')),
  qqGroups: () => qq?.connected() ? qq.groupList() : Promise.reject(new Error('QQ offline')) }).catch(() => {
  console.error('[plugins] local management unavailable');
});
const observe = async message => { await schedules?.observe(message); await wake?.observe(message); };
await configureNetwork(config);
agyTools = await createAgyTools(config, { schedules, news, wake, getBilibot: () => bilibot }).catch(() => console.error('[agy] tool setup unavailable'));
await refreshBrain();
const brainCheck = setInterval(() => { void refreshBrain(); void refreshMemory(); }, 30000); brainCheck.unref();
const workFiles = createWorkFiles(config);
const router = createRouter(config, { schedules, news, wake, workFiles, sessionCompacts, topicManager, topicSettings, livingMemory, stickers, privateContacts, agyTools,
  chatHistory: (message, options) => qq?.connected() ? qq.chatHistory(message, options) : undefined });
const deliver = createDelivery(config, async (message, options) => {
  if (!status.brainReady && scheduledTask(message)) throw new Error('Scheduled model unavailable');
  if (!status.brainReady && modeFor(message, config) !== 'work') return { bubbles: ['目前无法连接 Antigravity CLI 或初始化聊天工具。'], textOnly: true };
  try {
    return await router(message, options);
  } catch (error) {
    if (!agyReadiness.markStale(error)) status.brainReady = false;
    throw error;
  }
}, status);
{
  qq = createQQ(config, deliver, runtimeStatus, { schedule: schedules?.request, observe, observeGroup: message => topicManager.observe(message), news: news.request, wake: wake?.request, workFile: body => workFiles.request(body), workContext: () => workFiles.active(), admin, stickers, bilibotMemory: bilibot?.memory, bilibotInfer: bilibot?.infer });
  await qq.start();
  console.log(`[Harmonia] OneBot reverse WS: ws://127.0.0.1:${config.port}/ws`);
}
if (bilibot) void bilibot.call('harmonia/status').then(result => { status.bilibot = result.status === 200 ? 'ready' : 'unavailable'; })
  .catch(() => { status.bilibot = 'unavailable'; });
if (config.wechatEnabled) {
  runWechat(config, deliver, status, abort.signal, undefined, observe, stickers).catch(error => {
    if (abort.signal.aborted) return;
    status.wechat = error.code === 'WECHAT_AUTH_REQUIRED' ? 'login-required' : 'unavailable';
    console.error(status.wechat === 'login-required'
      ? '[WeChat] login required: run start-wechat-login.bat, then restart this service. QQ remains available.'
      : '[WeChat] unavailable: check local state, network and service configuration. QQ remains available.');
  });
}
memoryForget?.start();
schedules?.start(createScheduledDelivery(config, { deliver, schedules, qq, topicManager }));
wake?.start(createScheduledDelivery(config, { deliver, schedules: wake, qq, topicManager, messageFactory: wakeMessage }), bilibot?.tick);
console.log('[Harmonia] chat persona: config/PERSONA.md; backend: Antigravity CLI');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { abort.abort(); agyTools?.close(); void closeAgyPools(); void topicManager?.close(); void schedules?.close(); void wake?.close(); memoryForget?.close(); livingMemory?.close(); stickers?.close(); bilibot?.close(); qq?.close(); });

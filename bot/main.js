import { Client, Events, GatewayIntentBits, ChannelType } from 'discord.js';
import { openStore } from './store.js';
import { codexSettings } from './codex.js';
import { createModels } from './models.js';
import { inbound } from './policy.js';
import { createTasks } from './tasks.js';
import { createWorker } from './work.js';
import { registry } from './repositories.js';
import { github } from './github.js';
import { dockerVerifier } from './verify.js';
import { monitoring, configureLoki, grafanaReader, sentryReader } from './monitoring.js';
import { httpMetricsReader } from './tempo.js';
import { cloudflareReader } from './cloudflare.js';
import { createAlerts } from './alerts.js';
import { sentryDiscord, sentryDiscordSettings } from './sentry-discord.js';
import { sentryEvidence } from './sentry-query.js';
import { sentryReporter, checksEnabled } from './sentry-report.js';
import { createSentryDrafts } from './sentry-drafts.js';

process.umask(0o077);
const env = process.env;
const ids = (value) =>
  (value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
const config = {
  guild: env.DISCORD_GUILD_ID,
  channel: env.DISCORD_CHANNEL_ID,
  users: ids(env.DISCORD_USERS),
  writers: ids(env.DISCORD_WRITERS),
  operators: ids(env.DISCORD_OPERATORS),
};
if (!env.DISCORD_TOKEN || !config.guild || !config.channel) throw new Error('Discord configuration');
const sentryConfig = sentryDiscordSettings(env);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    ...(sentryConfig ? [GatewayIntentBits.MessageContent] : []),
  ],
  allowedMentions: { parse: [], repliedUser: false },
});
const store = openStore(env.TASK_DB ?? './data/tasks.sqlite');
const models = createModels(env);
const codex = env.OPENAI_MODE === 'codex' && codexSettings(env);
const repositories = env.TASK_ORG ? registry(env, models) : null;
const git = repositories ? null : await github(env);
const verify = dockerVerifier(env);
const publishEnabled = env.PUBLISH_DRAFT === 'true' && !!env.GITHUB_APP_ID;
if (publishEnabled && !repositories && (!git || !verify)) throw new Error('missing GitHub or verifier');
const work = repositories?.work ?? createWorker({ models, git, verify, publishEnabled });
let root;
const discord = {
  async typing(id, signal) {
    const thread = await client.channels.fetch(id);
    if (!signal.aborted && thread?.isThread() && thread.parentId === config.channel)
      await thread.sendTyping();
  },
  async start(id) {
    const message = await root.messages.fetch(id);
    const thread = message.thread ?? (await message.startThread({ name: 'QA 작업 ' + id.slice(-6) }));
    return thread.id;
  },
  async replyRoot(id, content) {
    return (await root.messages.fetch(id)).reply(content);
  },
  async send(id, content) {
    const thread = await client.channels.fetch(id).catch(() => null);
    if (thread?.isThread() && thread.parentId === config.channel) return thread.send(content);
    throw new Error('invalid thread');
  },
  async alert(title) {
    const message = await root.send(title);
    return (await message.startThread({ name: title.slice(0, 90) })).id;
  },
  async page(key) {
    if (env.PAGE_WEBHOOK) {
      const response = await fetch(env.PAGE_WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'P1 · ' + key, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('paging failed');
    }
  },
};
const readGrafana = grafanaReader(env);
const readHttp = httpMetricsReader(env);
// 운영 카드는 별도의 조회 범위와 Tempo 캐시를 사용한다. alpha 폴러와 자동 수정 설정은 공유하지 않는다.
const prod = { ...env, ALERT_ENV: 'prod', ALERT_ENVIRONMENTS: 'prod,production' };
const drafts = createSentryDrafts({ env, store, repositories, models });
const handleSentry = sentryDiscord({
  config: sentryConfig,
  access: config,
  drafts,
  readEvent:
    drafts?.lookup ??
    (env.SENTRY_READ_TOKEN && env.SENTRY_PROJECT
      ? (issue, card, signal, options) =>
          sentryEvidence(env, { [env.SENTRY_PROJECT]: null }, issue, card, signal, options)
      : undefined),
  store,
  models,
  readGrafana,
  readHttp,
  productionReaders: sentryConfig?.production.size
    ? { readGrafana: grafanaReader(prod), readHttp: httpMetricsReader(prod) }
    : null,
});
const tasks = createTasks({
  store,
  discord,
  models,
  work,
  repo: git?.repo,
  repositories,
  readCloudflare: cloudflareReader(env),
  readGrafana,
  readHttp,
  readSentry: sentryReader(env, store),
  openaiLabel: codex ? `Codex · ${codex.model} · ${codex.effort}` : 'OpenAI',
  autoFix: env.AUTO_FIX === 'true',
  autoPublish: publishEnabled,
});
client.once(Events.ClientReady, async () => {
  root = await client.channels.fetch(config.channel);
  if (root?.type !== ChannelType.GuildText || root.guildId !== config.guild) throw new Error('check channel');
  store.clean();
  setInterval(() => store.clean(), 86400000).unref();
  if (sentryConfig) {
    const recheck = () => handleSentry.recheck(client).catch(() => console.error('Sentry recheck failed'));
    recheck();
    setInterval(recheck, 60000).unref();
  }
  if (drafts && sentryConfig) {
    const tick = sentryReporter({
      drafts,
      store,
      enabled: checksEnabled(env),
      allowWatch: env.SENTRY_REPORT_CHECKS == null,
      resolveThread: async (id, sentry) => {
        const context = store.alertChat(id);
        if (
          !store.hasAlert(id) ||
          context?.channel !== sentry.channel ||
          context.issue !== sentry.issue ||
          !(context.environment === 'alpha' ? sentryConfig.channels : sentryConfig.production).has(
            sentry.channel,
          )
        )
          return;
        const thread = await client.channels.fetch(id);
        if (
          thread?.type === ChannelType.PublicThread &&
          thread.id === id &&
          thread.guildId === config.guild &&
          thread.parentId === sentry.channel &&
          !thread.locked &&
          !thread.archived
        )
          return thread;
      },
    });
    setInterval(() => tick().catch(() => console.error('Sentry report failed')), 60000).unref();
  }
  if ((git || repositories) && env.REPORT_CHECKS === 'true') {
    setInterval(async () => {
      for (const task of store.published()) {
        try {
          if (task.sentry) continue;
          if (task.reported === task.pr.sha) continue;
          const selected = repositories ? (await repositories.target(task.repo)).git : git;
          const result = await selected.checks(task.pr.sha, AbortSignal.timeout(15000));
          const latest = store.get(task.thread);
          if (!result || latest.pr?.sha !== task.pr.sha) continue;
          await discord.send(
            task.thread,
            'CI ' + result + ' · ' + task.pr.sha.slice(0, 8) + ' · ' + task.pr.url,
          );
          const saved = store.get(task.thread);
          saved.reported = task.pr.sha;
          store.save(saved);
        } catch {
          console.error('CI report failed');
        }
      }
    }, 60000).unref();
  }
  // 운영자가 없는 채널에서도 봇을 멘션해 Grafana와 Sentry를 수동 조회할 수 있다
  const pollEnabled = !!(
    (env.SENTRY_READ_TOKEN || env.GRAFANA_READ_TOKEN) &&
    env.ALERT_ENV &&
    config.operators.length
  );
  if (env.ALERT_PORT || pollEnabled) {
    if (
      !env.ALERT_ENV ||
      !env.ALERT_ROUTES ||
      !env.ALERT_ENVIRONMENTS ||
      !config.operators.length ||
      (env.ALERT_PORT && !(env.GRAFANA_SECRET || env.SENTRY_SECRET))
    )
      throw new Error('alert configuration');
    JSON.parse(env.ALERT_ROUTES);
    const alerts = createAlerts({ env, store, discord, tasks });
    if (env.ALERT_PORT) {
      const host = env.ALERT_HOST || '127.0.0.1';
      if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('invalid alert host');
      if (env.SENTRY_SECRET && host === '0.0.0.0' && !/^\d+$/.test(env.SENTRY_PROJECT_ID ?? ''))
        throw new Error('Sentry project ID required');
      alerts.server.listen(Number(env.ALERT_PORT), host);
    }
    if (pollEnabled) {
      const poll = monitoring(env, alerts.receive);
      let busy = false;
      const run = async () => {
        if (busy) return;
        busy = true;
        try {
          if (env.GRAFANA_READ_TOKEN && !env.LOKI_URL)
            await configureLoki(env).catch(() => console.error('Loki unavailable'));
          for (const result of await poll())
            if (!result.ok) console.error(result.source + ' poll failed ' + result.reason);
        } finally {
          busy = false;
        }
      };
      run().catch(() => console.error('monitoring failed'));
      setInterval(() => run().catch(() => console.error('monitoring failed')), 60000).unref();
    }
    setInterval(() => alerts.tick().catch(() => console.error('paging failed')), 30000).unref();
  }
  console.log('Discord task bot ready. Draft publishing:', publishEnabled);
});
client.on(Events.MessageCreate, async (message) => {
  if (!root) return;
  try {
    if (message.author?.bot) return await handleSentry(message);
    const thread = message.channel.isThread();
    const parent = thread ? message.channel.parentId : message.channelId;
    const alertChannel = sentryConfig?.channels.has(parent) || sentryConfig?.production.has(parent);
    // 작업·알림 겸용 채널에서는 수신 기록이 있는 스레드와 해당 카드 답장만 알림으로 연결한다.
    const reference = message.reference;
    const alertId = thread ? message.channelId : reference?.channelId === parent && reference.messageId;
    if (alertChannel && (parent !== config.channel || (alertId && store.hasAlert(alertId))))
      return await handleSentry(message);
    if (parent !== config.channel) return;
    await tasks.receive(inbound(message, config));
  } catch {
    console.error('Discord task processing failed');
  }
});
client.on(Events.Error, () => console.error('Gateway connection error'));
await client.login(env.DISCORD_TOKEN);

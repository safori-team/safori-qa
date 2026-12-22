import { command, inbound, intent, scrub } from './policy.js';

const environments = new Set(['alpha', 'user-dev', 'care-dev', 'development']);
const productionEnvironments = new Set(['prod', 'production', 'user-prod', 'care-prod']);
const testFlightEnvironments = new Set(['user-testflight-alpha', 'care-testflight-alpha']);
const id = /^\d{16,20}$/;
const isProd = /(?:^|[^a-z])(?:prod(?:uction)?|운영)(?:$|[^a-z])/iu;
const isDev = /(?:^|[^a-z])(?:alpha|dev(?:elopment)?|개발)(?:$|[^a-z])/iu;
const groupLifetime = 24 * 60 * 60 * 1000;

// TestFlight 알림은 운영 채널에 오지만 앱이 연결하는 서버는 alpha다.
function alertScope(production, card) {
  if (!production) return 'alpha';
  return testFlightEnvironments.has(card.environment) ? 'testflight-alpha' : 'prod';
}

export function sentryDiscordSettings(env) {
  const parse = (value) =>
    new Set(
      (value || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  const channels = parse(env.DISCORD_SENTRY_CHANNELS);
  const production = parse(env.DISCORD_SENTRY_PRODUCTION_CHANNELS);
  const sender = env.DISCORD_SENTRY_AUTHOR_ID;
  if (!channels.size && !production.size && !sender) return null;
  if (
    (!channels.size && !production.size) ||
    ![...channels, ...production].every((c) => id.test(c)) ||
    [...production].some((c) => channels.has(c)) ||
    !id.test(sender ?? '') ||
    !/^[a-z0-9-]+$/.test(env.SENTRY_ORG ?? '') ||
    env.ALERT_ENV !== 'alpha'
  )
    throw new Error('Discord Sentry configuration');
  return { channels, production, sender, guild: env.DISCORD_GUILD_ID, host: env.SENTRY_ORG + '.sentry.io' };
}

// 카드의 원문과 링크는 채팅이나 모델로 전달하지 않는다
export function sentryCard(message, config) {
  if (
    !config ||
    message.guildId !== config.guild ||
    (!config.channels.has(message.channelId) && !config.production.has(message.channelId)) ||
    !message.author?.bot ||
    message.author.id !== config.sender ||
    message.webhookId ||
    message.author.id === message.client?.user?.id ||
    message.system ||
    !id.test(message.id)
  )
    return;
  const card = message.embeds?.find((embed) => {
    try {
      const url = new URL(embed.url);
      return (
        url.protocol === 'https:' &&
        url.host === config.host &&
        !url.username &&
        !url.password &&
        /^\/issues\/\d+\/?$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  });
  if (!card) return;
  const fields = card.fields ?? [];
  const labels = fields
    .filter((f) => /^environment$/i.test(f.name?.trim()))
    .map((f) => f.value?.trim().toLowerCase());
  const production = config.production.has(message.channelId);
  const testFlight = production && testFlightEnvironments.has(labels[0]);
  const allowed = production ? productionEnvironments : environments;
  if (labels.some((label) => (testFlight ? label !== labels[0] : !allowed.has(label)))) return;
  const title = card.title || '';
  const description = card.description || '';
  const text = [title, description, card.footer?.text, message.content, ...fields.map((f) => f.value)].join(
    '\n',
  );
  if (testFlight) {
    // Sentry 규칙명에도 같은 라벨과 '운영'이 들어간다. 다른 환경 표시는 계속 거부한다.
    const label = new RegExp('\\b' + labels[0] + '\\b', 'giu');
    const rest = text.replace(label, '');
    if (isDev.test(rest) || /\bprod(?:uction)?\b/iu.test(rest)) return;
  } else if (production ? isDev.test(text) : isProd.test(text)) return;
  const status =
    Number(/(?:status code\s*|HTTP\s+|→\s*)([45]\d\d)\b/i.exec(title + '\n' + description)?.[1]) || null;
  const error =
    /\b(AxiosError|TypeError|ReferenceError|SyntaxError|RangeError|NullPointerException|Exception|Error)\b/.exec(
      title,
    )?.[1] ?? '기타 오류';
  const network = /\bnetwork[_ ]error\b/i.test(description + ' ' + title);
  const timeout = /timed?\s*out|timeout/i.test(description + ' ' + title);
  const login = /\bPOST\s+\/(?:[\w-]+\/)*auth\/sign-in(?=$|[\s?])/i.test(text);
  const mismatch = login && status === 400 && /(?:\bcode|오류\s*코드)["']?\s*[:=]\s*["']?4053\b/i.test(text);
  const issue = new URL(card.url).pathname.split('/')[2];
  return {
    issue,
    production,
    environment: labels[0] ?? (production ? 'production' : null),
    error,
    status,
    network,
    timeout,
    login,
    mismatch,
  };
}

function describe(card) {
  const parts = [card.error];
  if (card.environment) parts.push(card.environment);
  if (card.status) parts.push('HTTP ' + card.status);
  if (card.network) parts.push('네트워크 오류');
  if (card.timeout) parts.push('응답 시간 초과');
  if (card.mismatch) parts.push('로그인 비밀번호 불일치 (4053)');
  else if (card.login) parts.push('로그인 요청');
  return parts.join(' · ');
}

async function summary(read, signal) {
  try {
    const text = await read(signal);
    return text.split('\n')[0].startsWith('Grafana 조회 성공') ? text.split('\n')[0] : '활성 알림 조회 실패';
  } catch {
    return '활성 알림 조회 실패';
  }
}

async function httpCounts(read, signal, environment) {
  try {
    const text = await read(signal, 60);
    if (!text.startsWith('Grafana Tempo · ' + environment + ' · ')) return 'HTTP 집계 조회 실패';
    return text.length <= 1600 ? text : text.split('\n').slice(0, 3).join('\n') + '\n나머지 항목 생략';
  } catch {
    return 'HTTP 집계 조회 실패';
  }
}

export function sentryDiscord({
  config,
  store,
  models,
  readGrafana,
  readHttp,
  productionReaders,
  drafts,
  access,
}) {
  let running = 0;
  const waiting = [];
  const opening = new Map();
  const conversations = new Map();

  async function acquire() {
    if (running >= 2) await new Promise((resolve) => waiting.push(resolve));
    else running++;
  }
  function release() {
    if (waiting.length) waiting.shift()();
    else running--;
  }
  async function limited(job) {
    await acquire();
    try {
      return await job();
    } finally {
      release();
    }
  }
  async function followUp(message) {
    const thread = message.channel;
    if (!config || !thread?.isThread?.() || thread.type !== 11 || thread.id !== message.channelId) return;
    const channel = thread.parentId;
    const production = config.production.has(channel);
    if (!production && !config.channels.has(channel)) return;
    const event = inbound(message, {
      users: [],
      writers: [],
      operators: [],
      ...access,
      guild: config.guild,
      channel,
    });
    if (!event || !store.hasAlert(thread.id) || store.seen('discord:' + event.id)) return;
    let context = store.alertChat(thread.id);
    if (!context) {
      // 이전 버전에서 만든 스레드는 접수 이력과 Sentry 원문을 함께 검증한다.
      const original = await thread.fetchStarterMessage();
      if (original?.id !== thread.id || original.channelId !== channel) return;
      const parsed = sentryCard(original, config);
      if (!parsed) return;
      const { issue, production: scope, ...card } = parsed;
      const environment = alertScope(scope, card);
      const group = store.discordGroup([config.guild, config.host, environment, issue].join(':'));
      if (group && group.thread !== thread.id) return;
      context = { channel, environment, card, issue };
      store.saveAlertChat(thread.id, context);
    }
    const environment = alertScope(production, context.card);
    if (context.channel !== channel || context.environment !== environment) return;
    const { text, actor } = event;
    if (!text) return thread.send('이 알림에 대해 궁금한 내용을 멘션과 함께 적어 주세요.');
    if (text !== scrub(text)) return thread.send('민감한 정보를 지운 뒤 다시 질문해 주세요.');
    const decision = intent(text);
    const action = command(text);
    const status = action === 'status' || decision.action === 'review' || decision.action === 'access';
    const draft = /^(?:draft\s*pr|드래프트\s*pr)(?:\s*(?:생성|발행|진행|부탁))?[.!]*$/iu.test(text);
    if (decision.write || draft || decision.noPublish || status || action === 'stop' || action === 'resume') {
      if (!drafts) return thread.send('이 알림의 Draft PR 자동 발행 설정이 꺼져 있습니다.');
      if (!context.issue) {
        const original = await thread.fetchStarterMessage();
        const parsed = sentryCard(original, config);
        if (
          !parsed ||
          original.id !== thread.id ||
          original.channelId !== channel ||
          alertScope(parsed.production, parsed) !== environment
        )
          return;
        context.issue = parsed.issue;
        store.saveAlertChat(thread.id, context);
      }
      const group = store.discordGroup([config.guild, config.host, environment, context.issue].join(':'));
      if (!group || group.thread !== thread.id || group.channel !== channel) return;
      return drafts.run(thread, context, { ...event, status, noPublish: decision.noPublish }, limited);
    }
    const key = thread.id + ':' + actor;
    const previous = conversations.get(key) ?? Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        await acquire();
        try {
          await thread.sendTyping().catch(() => {});
          const history = store.alertChat(thread.id, actor) ?? [];
          const { card, analysis, active, http } = store.alertChat(thread.id);
          const prompt = [
            '현재 Sentry 알림 스레드의 후속 질문에 한국어로 답한다. 첫 알림과 분석 결과 및 같은 질문자의 대화를 참고한다.',
            '지표는 최초 분석 시점 자료이며 새로운 조회나 복구, 변경을 했다고 주장하지 않는다.',
            '확인된 사실과 추정을 구분하고 구체적인 조치와 검증 방법을 안내한다. 비밀값과 개인정보를 요구하지 않는다.',
          ].join('\n');
          const answer = await models.execute(
            models.select(decision.provider),
            prompt,
            { request: text, environment, card, analysis, active, http, history },
            AbortSignal.timeout(125000),
          );
          if (!answer?.trim()) throw new Error('empty analysis');
          const reply = scrub(answer.trim()).slice(0, 1850);
          await thread.send(reply);
          store.saveAlertChat(thread.id, [...history, { request: text, answer: reply }].slice(-4), actor);
        } catch {
          await thread.send('답변을 완료하지 못했습니다. 잠시 후 다시 멘션해 주세요.');
        } finally {
          release();
        }
      });
    conversations.set(key, job);
    try {
      await job;
    } finally {
      if (conversations.get(key) === job) conversations.delete(key);
    }
  }

  async function repeat(message, group, key) {
    // 다른 채널의 원문이나 링크를 옮기지 않고 첫 수신 안내의 건수만 갱신한다.
    const total = store.repeatDiscordGroup(key);
    if (!group.receipt) return true;
    try {
      const thread = await message.client.channels.fetch(group.thread);
      if (!thread || thread.locked) return false;
      if (thread.id !== group.thread || thread.guildId !== config.guild || thread.parentId !== group.channel)
        throw new Error('invalid alert thread');
      if (!thread.archived)
        await thread.messages.edit(
          group.receipt,
          'Sentry 수신 · 같은 이슈 총 ' + total + '건 · 첫 알림 기준으로 분석',
        );
    } catch (error) {
      if (error.code === 10003 || error.code === 50001 || error.code === 50013) return false;
      console.error('Discord alert count update failed');
    }
    return true;
  }

  async function open(message, key, issue, card, environment, metricsEnv) {
    const group = store.discordGroup(key);
    const channels = environment === 'alpha' ? config.channels : config.production;
    if (
      group &&
      channels.has(group.channel) &&
      Date.now() - group.updated < groupLifetime &&
      (await repeat(message, group, key))
    )
      return;
    const thread =
      message.thread ?? (await message.startThread({ name: ('Sentry · ' + describe(card)).slice(0, 90) }));
    if (thread.id !== message.id || thread.parentId !== message.channelId || thread.guildId !== config.guild)
      throw new Error('invalid alert thread');
    const receipt = await thread.send(
      'Sentry 수신 · ' +
        describe(card) +
        '\nGrafana 활성 알림과 최근 1시간 ' +
        metricsEnv +
        ' HTTP 응답을 확인하고 있어요',
    );
    store.startDiscordGroup(key, message.channelId, thread.id, receipt?.id);
    store.saveAlertChat(thread.id, { channel: message.channelId, environment, card, issue });
    return thread;
  }

  return async (message) => {
    if (!message.author?.bot) return followUp(message);
    const parsed = sentryCard(message, config);
    if (!parsed) return;
    const { issue, production, ...card } = parsed;
    const environment = alertScope(production, card);
    const metricsEnv = environment === 'prod' ? 'prod' : 'alpha';
    const key = [config.guild, config.host, environment, issue].join(':');
    const event = 'sentry-discord:' + message.id;
    if (store.seen(event)) return;
    // 동시 수신에도 첫 스레드가 확정될 때까지만 같은 이슈의 처리를 직렬화한다.
    const previous = opening.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => {})
      .then(() => open(message, key, issue, card, environment, metricsEnv));
    opening.set(key, pending);
    let thread;
    try {
      thread = await pending;
    } catch (error) {
      store.forget(event);
      throw error;
    } finally {
      if (opening.get(key) === pending) opening.delete(key);
    }
    if (!thread) return;
    try {
      const querySignal = AbortSignal.timeout(40000);
      const readers = metricsEnv === 'prod' ? productionReaders : { readGrafana, readHttp };
      const [active, http] = await Promise.all([
        summary(readers?.readGrafana, querySignal),
        httpCounts(readers?.readHttp, querySignal, metricsEnv),
      ]);
      const context = { ...card, active, http };
      const detail = active + '\n' + http;
      const busy = running >= 2;
      if (busy) {
        await thread.send(detail + '\n앞선 알림 분석이 끝나면 자동으로 이어서 확인할게요');
      }
      await acquire();
      let result;
      try {
        await thread.send(
          (busy ? '' : detail + '\n') + '알림과 집계를 대조해 원인과 확인할 항목을 분석하고 있어요',
        );
        const prompt = [
          (environment === 'testflight-alpha' ? 'TestFlight 알파' : production ? '운영' : '개발') +
            ' 환경의 Sentry 알림을 분석한다. 확인한 사실, 가능한 원인, 즉시 조치, 수정안과 검증 방법을 짧게 한국어로 작성한다.',
          '주어진 HTTP 집계와 활성 알림은 ' +
            metricsEnv +
            ' 전체의 참고 자료다. 개별 요청의 결과나 인과관계로 단정하지 않는다. 빈 집계로 복구를 단정하지 않는다.',
          'login과 mismatch가 모두 true일 때만 비밀번호 불일치로 판단한다. 상태만으로 경로나 오류 코드를 추측하지 않는다.',
          '저장소, 계정, 사용자, 원본 로그, 개별 요청에 접근하거나 변경했다고 말하지 않는다. 자격 증명을 묻거나 링크를 쓰지 않는다.',
        ].join('\n');
        const answer = await models.execute(models.select(), prompt, context, AbortSignal.timeout(125000));
        if (!answer?.trim()) throw new Error('empty analysis');
        result = '분석 완료\n' + scrub(answer.trim()).slice(0, 1650);
      } finally {
        release();
      }
      await thread.send(result);
      store.saveAlertChat(thread.id, {
        channel: message.channelId,
        issue,
        environment,
        card,
        active,
        http,
        analysis: result,
      });
    } catch {
      await thread.send(
        '분석 보류 · 지표 또는 모델 응답을 확인하지 못했어요\n원본 이슈에서 오류 발생 시각과 재현 조건을 확인해 주세요',
      );
      return;
    }
    if (drafts) await drafts.run(thread, store.alertChat(thread.id), null, limited);
  };
}

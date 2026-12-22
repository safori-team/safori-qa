import { scrub } from './policy.js';

const environments = new Set(['alpha', 'user-dev', 'care-dev', 'development']);
const id = /^\d{16,20}$/;
const isProd = /(?:^|[^a-z])(?:prod(?:uction)?|운영)(?:$|[^a-z])/iu;

export function sentryDiscordSettings(env) {
  const channels = new Set(
    (env.DISCORD_SENTRY_CHANNELS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const sender = env.DISCORD_SENTRY_AUTHOR_ID;
  if (!channels.size && !sender) return null;
  if (
    !channels.size ||
    ![...channels].every((c) => id.test(c)) ||
    !id.test(sender ?? '') ||
    !/^[a-z0-9-]+$/.test(env.SENTRY_ORG ?? '') ||
    env.ALERT_ENV !== 'alpha'
  )
    throw new Error('Discord Sentry configuration');
  return { channels, sender, guild: env.DISCORD_GUILD_ID, host: env.SENTRY_ORG + '.sentry.io' };
}

// 카드의 원문과 링크는 채팅이나 모델로 전달하지 않는다
export function sentryCard(message, config) {
  if (
    !config ||
    message.guildId !== config.guild ||
    !config.channels.has(message.channelId) ||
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
  const env = fields
    .find((f) => /^environment$/i.test(f.name?.trim()))
    ?.value?.trim()
    .toLowerCase();
  const title = card.title || '';
  const description = card.description || '';
  const text = [title, description, card.footer?.text, message.content, ...fields.map((f) => f.value)].join(
    '\n',
  );
  if ((env && !environments.has(env)) || isProd.test(text)) return;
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
  return { environment: env || null, error, status, network, timeout, login, mismatch };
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

async function httpCounts(read, signal) {
  try {
    const text = await read(signal, 60);
    if (!text.startsWith('Grafana Tempo · ')) return 'HTTP 집계 조회 실패';
    return text.length <= 1600 ? text : text.split('\n').slice(0, 3).join('\n') + '\n나머지 항목 생략';
  } catch {
    return 'HTTP 집계 조회 실패';
  }
}

export function sentryDiscord({ config, store, models, readGrafana, readHttp }) {
  let running = 0;
  const waiting = [];
  return async (message) => {
    const card = sentryCard(message, config);
    if (!card) return;
    const key = 'sentry-discord:' + message.id;
    if (store.seen(key)) return;
    let thread;
    try {
      thread =
        message.thread ?? (await message.startThread({ name: ('Sentry · ' + describe(card)).slice(0, 90) }));
      if (
        thread.id !== message.id ||
        thread.parentId !== message.channelId ||
        thread.guildId !== config.guild
      )
        throw new Error('invalid alert thread');
      await thread.send(
        'Sentry 수신 · ' +
          describe(card) +
          '\nGrafana 활성 알림과 최근 1시간 alpha HTTP 응답을 확인하고 있어요',
      );
    } catch (error) {
      store.forget(key);
      throw error;
    }
    try {
      const querySignal = AbortSignal.timeout(40000);
      const [active, http] = await Promise.all([
        summary(readGrafana, querySignal),
        httpCounts(readHttp, querySignal),
      ]);
      const context = { ...card, active, http };
      const detail = active + '\n' + http;
      const busy = running >= 2;
      if (busy) {
        await thread.send(detail + '\n앞선 알림 분석이 끝나면 자동으로 이어서 확인할게요');
      }
      if (running >= 2) await new Promise((resolve) => waiting.push(resolve));
      else running++;
      let result;
      try {
        await thread.send(
          (busy ? '' : detail + '\n') + '알림과 집계를 대조해 원인과 확인할 항목을 분석하고 있어요',
        );
        const prompt = [
          '개발 환경의 Sentry 알림을 분석한다. 수집한 값만 근거로 가능성 높은 원인과 다음 조사 방법을 짧게 한국어로 작성한다.',
          '주어진 HTTP 집계와 활성 알림은 alpha 전체의 참고 자료다. 개별 요청의 결과나 인과관계로 단정하지 않는다.',
          'login과 mismatch가 모두 true일 때만 비밀번호 불일치로 판단한다. 상태만으로 경로나 오류 코드를 추측하지 않는다.',
          '저장소, 계정, 사용자, 원본 로그, 개별 요청에 접근하거나 변경했다고 말하지 않는다. 자격 증명을 묻거나 링크를 쓰지 않는다.',
        ].join('\n');
        const answer = await models.execute(models.select(), prompt, context, AbortSignal.timeout(125000));
        if (!answer?.trim()) throw new Error('empty analysis');
        result = '분석 완료\n' + scrub(answer.trim()).slice(0, 1650);
      } finally {
        if (waiting.length) waiting.shift()();
        else running--;
      }
      await thread.send(result);
    } catch {
      await thread.send(
        '분석 보류 · 지표 또는 모델 응답을 확인하지 못했어요\n원본 이슈에서 오류 발생 시각과 재현 조건을 확인해 주세요',
      );
    }
  };
}

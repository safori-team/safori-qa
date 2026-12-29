import { createHash } from 'node:crypto';
import { dailyReport, explainTriage, triageNote } from './triage.js';
import { reviewedIos } from './verification.js';
import { loginCase, loginAnswer, wantsImpact, testDraftRequest, releaseQuestion } from './sentry-login.js';
import { httpMinutes } from './tempo.js';
import { monitoringScope } from './monitoring.js';
import { evidenceText, readFailure, rejectionReport } from './sentry-query.js';
import { command, inbound, intent, scrub } from './policy.js';

const environments = new Set(['alpha', 'user-dev', 'care-dev', 'development']);
const productionEnvironments = new Set(['prod', 'production', 'user-prod', 'care-prod']);
const testFlightEnvironments = new Set(['user-testflight-alpha', 'care-testflight-alpha']);
const id = /^\d{16,20}$/;
const isProd = /(?:^|[^a-z])(?:prod(?:uction)?|운영)(?:$|[^a-z])/iu;
const isDev = /(?:^|[^a-z])(?:alpha|dev(?:elopment)?|개발)(?:$|[^a-z])/iu;
const groupLifetime = 24 * 60 * 60 * 1000;
const statusQuestion =
  /\b(?:ci|e2e|expo[- ]doctor|jest|maestro)\b|(?:안드로이드|에뮬레이터|android|실제로?).{0,16}로그인.{0,8}(?:테스트|검증|돌려|해봤)|(?:pr|풀\s*리퀘스트)(?:은|는|이|가|로|에서)?\s*(?:상태|결과|어떻게|왜|링크|올렸|생성됐|생성되|진행|어디|.{0,28}(?:병합|복구|해결|고쳐졌|고친|바뀐|달라졌|수정됐|수정한|테스트만|변경한))|발행\s*상태|테스트\s*결과/iu;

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
    ...(fields.some((f) => /^level$/i.test(f.name?.trim()) && /^fatal$/i.test(f.value?.trim())) && {
      fatal: true,
    }),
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

// 외부 응답이나 임의 예외 메시지를 전달하지 않고 내부 조회기의 상태만 안내한다.
function metricFailure(text, label) {
  const status = /\(HTTP (\d{3})\)$/.exec(text)?.[1];
  const prefix = label + ' 조회 실패';
  if (status) {
    const reason =
      { 401: '인증 확인', 403: '읽기 권한 확인', 429: '조회 한도 도달' }[status] || '서비스 응답 확인';
    return prefix + ' · HTTP ' + status + ' · ' + reason;
  }
  if (/^Grafana (?:Tempo )?응답 시간 초과/.test(text)) return prefix + ' · 응답 시간 초과';
  if (/^Grafana에서 조회할 Tempo 데이터 소스/.test(text)) return prefix + ' · Tempo 데이터 소스 지정 필요';
  if (/^Grafana (?:조회에 필요한|조회 대상|Tempo 조회에는)/.test(text)) return prefix + ' · 조회 설정 확인';
  return prefix;
}

async function summary(read, signal) {
  try {
    const text = await read(signal);
    return text.split('\n')[0].startsWith('Grafana 조회 성공')
      ? text.split('\n')[0]
      : metricFailure(text, '활성 알림');
  } catch {
    return '활성 알림 조회 실패';
  }
}

async function httpCounts(read, signal, environment, minutes = 60) {
  try {
    if (!minutes) return 'HTTP 집계 미조회 · 최근 1분~24시간 범위만 지원합니다';
    const text = await read(signal, minutes);
    if (!text.startsWith('Grafana Tempo · ' + environment + ' · ')) return metricFailure(text, 'HTTP 집계');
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
  readEvent = drafts?.lookup,
  iosEvidence = reviewedIos,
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
  function groupKey(environment, issue, card) {
    const legacy = [config.guild, config.host, environment, issue].join(':');
    const group = store.discordGroup(legacy);
    if (group && store.alertChat(group.thread)?.card?.environment === card.environment) return legacy;
    return legacy + ':' + (card.environment ?? 'unknown');
  }

  async function observe(issue, card, environment, text = '') {
    const signal = AbortSignal.timeout(40000);
    const metrics = environment === 'prod' ? 'prod' : 'alpha';
    const readers = metrics === 'prod' ? productionReaders : { readGrafana, readHttp };
    const { excluded } = monitoringScope(text);
    const skipMetrics = excluded.includes('grafana');
    const minutes = /\d+\s*(?:시간|분(?!석)|일|h\b|min\b)|어제|오늘|일주일/u.test(text)
      ? httpMinutes(text)
      : 60;
    let reason;
    const [active, http, found] = await Promise.all([
      skipMetrics ? 'Grafana 조회 제외' : summary(readers?.readGrafana, signal),
      skipMetrics ? '' : httpCounts(readers?.readHttp, signal, metrics, minutes),
      !readEvent || !issue || excluded.includes('sentry')
        ? undefined
        : readEvent(issue, card, signal, {
            recent: !text || wantsImpact(text) || /사용자|횟수|통계|버전|빌드|발생|얼마나/.test(text),
            incidentWindow: true,
            matchEvents: true,
          }).catch((error) => {
            reason = readFailure(error);
          }),
    ]);
    const sentry = found
      ? evidenceText(found)
      : reason ||
        (excluded.includes('sentry') ? 'Sentry 조회 제외' : 'Sentry 상세 조회 미설정 · 수신 카드 기준');
    const current = found
      ? { ...card, login: found.login, mismatch: found.mismatch, details: found.details }
      : { ...card, ...(card.details && { login: false, mismatch: false }), details: undefined };
    return { active, http, found, sentry, current };
  }

  // 채널 본문에서는 명시적인 답장만 변경 명령과 연결한다.
  async function inChannel(message, event) {
    const ref = message.reference;
    const rows = store.recentGroups(message.channelId, Date.now() - groupLifetime);
    const status = /\b([45]\d\d)\b/.exec(event.text)?.[1];
    const userApp = /\buser\b|(?:유저|사용자)\s*앱/iu.test(event.text);
    const careApp = /\bcare\b|케어\s*앱/iu.test(event.text);
    const matches = rows
      .map((row) => ({ ...row, card: store.alertChat(row.thread)?.card }))
      .filter(
        (row) =>
          row.card &&
          (userApp === careApp || row.card.environment?.startsWith(userApp ? 'user-' : 'care-')) &&
          (!status || String(row.card.status) === status) &&
          (!/testflight|테스트플라이트/i.test(event.text) ||
            testFlightEnvironments.has(row.card.environment)),
      );
    const decision = intent(event.text);
    const explicit =
      ref?.messageId && ref.channelId === message.channelId && (!ref.guildId || ref.guildId === config.guild);
    const action = command(event.text);
    const safeRead =
      !decision.write &&
      !decision.noPublish &&
      (!action || action === 'status') &&
      (statusQuestion.test(event.text) ||
        !/\bpr\b|드래프트|발행|변경해|고쳐|수정해|만들어|올려/i.test(event.text));
    const list = /(?:목록|여러|전체|모든|몇\s*건|몇\s*개)/u.test(event.text);
    let target = explicit
      ? ref.messageId
      : !ref && safeRead && !list && matches.length === 1
        ? matches[0].thread
        : null;
    // 반복 알림은 자체 스레드가 없다. 답장 대상의 발신자와 환경을 다시 확인한 뒤 조회만 연결한다.
    let duplicate = false;
    if (explicit && store.hasAlert(target) && !store.alertChat(target)) {
      const source = await message.fetchReference?.().catch(() => null);
      const parsed =
        source?.id === target && source.channelId === message.channelId && sentryCard(source, config);
      if (parsed) {
        const scope = alertScope(parsed.production, parsed);
        const group = store.discordGroup(groupKey(scope, parsed.issue, parsed));
        const saved = group && store.alertChat(group.thread);
        if (
          group?.channel === message.channelId &&
          saved?.issue === parsed.issue &&
          saved.environment === scope &&
          saved.card?.environment === parsed.environment &&
          saved.card.status === parsed.status
        ) {
          target = group.thread;
          duplicate = true;
        }
      }
    }
    if (!target || !store.hasAlert(target) || store.alertChat(target)?.channel !== message.channelId) {
      const entries = matches
        .slice(0, 8)
        .map((row) => describe(row.card) + ' · 수신 ' + row.total + '건 · <#' + row.thread + '>');
      return message.reply(
        [
          '최근 24시간 내 이 채널의 알림 묶음 (최근 25개에서 검색)',
          ...entries,
          !entries.length
            ? '조건에 맞는 알림이 없습니다.'
            : '각 알림 원문에 답장하거나 해당 스레드에서 멘션하면 이어서 조사합니다.',
        ].join('\n'),
      );
    }
    const thread = await alertThread(message, { thread: target, channel: message.channelId });
    if (!thread)
      return message.reply(
        '기존 알림 스레드에 답할 수 없습니다. 삭제·보관·잠금 또는 접근 권한을 확인하세요.',
      );
    await message.reply('대상 알림 <#' + target + '>에서 결과를 안내합니다.');
    return followUp(message, thread, { ...event, thread: target, implicit: !explicit || duplicate });
  }

  async function followUp(message, thread = message.channel, received) {
    if (!config || !thread) return;
    const inside = thread.isThread?.();
    if (!received && thread.id !== message.channelId) return;
    if (inside && thread.type !== 11) return;
    const channel = inside ? thread.parentId : thread.id;
    const production = config.production.has(channel);
    if (!production && !config.channels.has(channel)) return;
    const event =
      received ??
      inbound(message, { users: [], writers: [], operators: [], ...access, guild: config.guild, channel });
    if (!event || (!received && store.seen('discord:' + event.id))) return;
    if (
      /^(?:sentry\s*)?(?:일일\s*(?:보고서?|요약)|오늘의?\s*알림\s*요약)(?:\s*(?:보여줘|알려줘|해줘))?[.!?]*$/iu.test(
        event.text,
      )
    ) {
      if (!event.writer && !event.operator)
        return message.reply('이 채널의 일일 보고는 담당자만 조회할 수 있습니다.');
      if (inside && (!store.hasAlert(thread.id) || store.alertChat(thread.id)?.channel !== channel)) return;
      return message.reply(dailyReport(store, channel));
    }
    if (!inside) return inChannel(message, event);
    if (!store.hasAlert(thread.id)) return;
    let context = store.alertChat(thread.id);
    if (!context?.issue) {
      // 이전 버전에서 만든 스레드는 접수 이력과 Sentry 원문을 함께 검증한다.
      const original = await thread.fetchStarterMessage?.().catch(() => null);
      if (original?.id !== thread.id || original.channelId !== channel)
        return thread.send('기존 알림 원문을 조회하지 못해 이슈 연결을 확인할 수 없습니다.');
      const parsed = sentryCard(original, config);
      if (!parsed) return;
      const { issue, production: scope, ...card } = parsed;
      const environment = alertScope(scope, card);
      const group = store.discordGroup(groupKey(environment, issue, card));
      if (group && (group.thread !== thread.id || group.channel !== channel)) return;
      if (
        context &&
        (context.channel !== channel ||
          context.environment !== environment ||
          context.card?.environment !== card.environment)
      )
        return;
      context = context ? { ...context, issue } : { channel, environment, card, issue };
      store.saveAlertChat(thread.id, context);
    }
    const environment = alertScope(production, context.card);
    if (context.channel !== channel || context.environment !== environment) return;
    const { text, actor } = event;
    if (!text) return thread.send('이 알림에 대해 궁금한 내용을 멘션과 함께 적어 주세요.');
    if (text !== scrub(text)) return thread.send('민감한 정보를 지운 뒤 다시 질문해 주세요.');
    if (/^(?:이\s*)?(?:알림|이슈|오류)\s*분류(?:해줘|해 줘| 결과)?[.!?]*$/u.test(text)) {
      if (!event.writer && !event.operator) return thread.send('알림 분류는 담당자만 조회할 수 있습니다.');
      try {
        const found = await readEvent(context.issue, context.card, AbortSignal.timeout(12000), {
          recent: true,
          incidentWindow: true,
        });
        if (found?.details) return thread.send(explainTriage(context.card, found));
      } catch (error) {
        return thread.send('분류 보류 · ' + readFailure(error));
      }
      return thread.send('Sentry에서 이 이슈의 최근 표본을 확인하지 못해 분류를 보류했습니다.');
    }
    const decision = intent(text);
    const action = command(text);
    const { excluded } = monitoringScope(text);
    const skipSentry = excluded.includes('sentry');
    const numericCode =
      /(?:에러|오류|응답|상태)\s*코드|코드\s*[:#]?\s*\d{3,6}\b/u.test(text) &&
      !/저장소|레포|소스|구현|코드\s*(?:대조|조사)|\brepo\b/iu.test(text);
    const draft =
      testDraftRequest(text) ||
      /^(?:draft\s*pr|드래프트\s*pr)(?:\s*(?:생성|발행|진행|부탁))?[.!]*$/iu.test(text);
    const accessQuery = decision.action === 'access' && !decision.noPublish && !numericCode;
    const proposal = /(?:수정|변경|개선)\s*(?:안|방안|제안)|제안만/u.test(text);
    const investigation =
      /(?:실제|관련)\s*(?:소스|구현)|원인\s*(?:분석|조사|찾)|코드\s*(?:대조|조사)|교차\s*(?:확인|분석)|재현\s*(?:해|검증)/u.test(
        text,
      );
    const checking = !decision.write && !decision.noPublish && !proposal && statusQuestion.test(text);
    const suggest =
      !checking &&
      ((proposal && !decision.publish) ||
        (decision.noPublish && (decision.write || /분석|원인|조사|제안|설명|검토|재현/.test(text))) ||
        (!decision.write &&
          ((decision.action === 'inspect' && !numericCode) ||
            (investigation && (event.operator || event.writer)))));
    const status =
      action === 'status' ||
      (!decision.noPublish &&
        !suggest &&
        !decision.write &&
        (decision.action === 'review' || statusQuestion.test(text)));
    if (event.implicit && (decision.write || decision.noPublish || (action && action !== 'status') || draft))
      return thread.send('변경 명령은 알림 원문에 답장하거나 해당 스레드에서 요청해야 합니다.');
    if (
      (event.operator || event.writer) &&
      !decision.write &&
      !decision.noPublish &&
      !proposal &&
      !draft &&
      !action &&
      !accessQuery &&
      !skipSentry &&
      !/\b(?:pr|ci|android|grafana|tempo)\b|안드로이드|서버|그라파나/iu.test(text)
    ) {
      const report = iosEvidence(text, context.card);
      if (report) return thread.send(report);
    }
    if (
      suggest ||
      accessQuery ||
      decision.write ||
      draft ||
      decision.noPublish ||
      status ||
      action === 'stop' ||
      action === 'resume'
    ) {
      if (!drafts)
        return thread.send(
          '이 알림의 Draft PR 자동 발행 설정이 꺼져 있습니다. 저장소 연결과 Sentry 읽기 설정을 확인해야 합니다.',
        );
      const group = store.discordGroup(groupKey(environment, context.issue, context.card));
      if (!group || group.thread !== thread.id || group.channel !== channel)
        return thread.send('이전 알림 스레드입니다. 같은 이슈의 최신 스레드에서만 저장소 작업을 진행합니다.');
      return drafts.run(
        thread,
        context,
        {
          ...event,
          status,
          requestedPr: decision.pr,
          suggest,
          access: accessQuery,
          skipSentry,
          noPublish: decision.noPublish,
          provider: decision.provider,
        },
        limited,
      );
    }
    const key = thread.id + ':' + actor;
    const previous = conversations.get(key) ?? Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        await thread.sendTyping().catch(() => {});
        const history = store.alertChat(thread.id, actor) ?? [];
        const { card, analysis, issue } = store.alertChat(thread.id);
        const group = store.discordGroup(groupKey(environment, issue, card));
        const receipts = group?.thread === thread.id ? group.total : null;
        const { active, http, found, sentry, current } = await observe(issue, card, environment, text);
        let direct = (event.writer || event.operator) && loginAnswer(found, card, text);
        if (direct) {
          if (releaseQuestion(text) && drafts?.deployment) {
            const release = await drafts.deployment(found, card);
            if (release) direct += '\n' + release;
          }
          await thread.send(direct.slice(0, 1950));
          const latest = store.alertChat(thread.id, actor) ?? [];
          store.saveAlertChat(
            thread.id,
            [...latest, { request: text, answer: direct.slice(0, 1050) }].slice(-4),
            actor,
          );
          return;
        }
        const saved = store.get(thread.id);
        const investigationResult =
          saved?.sentry?.issue === issue
            ? [saved.finding, saved.reason].filter(Boolean).join('\n')
            : undefined;
        const facts = [
          sentry,
          receipts && 'Discord 수신 ' + receipts + '건 (실제 오류 횟수와 다를 수 있음)',
          active,
          http,
        ]
          .filter(Boolean)
          .join('\n');
        const prompt = [
          '현재 Sentry 알림의 질문에 한국어로 답한다. 이번 조회 결과가 이전 분석보다 우선이다. 재조회가 실패했다면 이전 분석을 과거 시점의 근거로만 명시한다. 지표 기준 시각과 조회 실패를 구분한다.',
          '원인을 확인한 사실과 추정으로 구분한다. HTTP 후보를 원인으로 단정하지 않는다. 로그인과 400, 4053이 모두 확인되어야 비밀번호 불일치다.',
          '질문에 직접 답하고 확인 가능한 값을 다시 요구하지 않는다. 확인되지 않은 복구, 저장소 조회나 변경을 주장하지 않는다.',
          '핵심을 세 문장 내로 답한다. 아래에 조회 결과가 자동으로 붙으므로 수치와 시각을 나열하지 않는다. 이슈 누적 통계, Discord 수신 건수, 서버 요청 수를 혼동하지 않는다.',
          '비밀값, 코드 원문, 파일명, 사용자 정보, 요청 및 응답 본문을 포함하지 않는다.',
        ].join('\n');
        let reply;
        try {
          const answer = await limited(() =>
            models.execute(
              models.select(decision.provider),
              prompt,
              {
                request: text,
                environment,
                card: current,
                analysis,
                active,
                http,
                history: history.map(({ request, answer }) => ({ request, answer })),
                sentry,
                stats: found?.stats,
                receipts,
                investigationResult,
              },
              AbortSignal.timeout(125000),
            ),
          );
          if (!answer?.trim()) throw new Error('empty analysis');
          reply = scrub(answer.trim()).slice(0, 1050);
        } catch {
          reply = 'AI 해석을 완료하지 못해 직접 확인한 조회 결과를 표시합니다.';
        }
        const digest = createHash('sha256').update(facts).digest('hex');
        const repeat =
          history.at(-1)?.digest === digest &&
          !/근거|내역|목록|통계|다시|현황|상태|몇\s*건|건수|상세/u.test(text);
        await thread.send(reply + '\n\n' + (repeat ? '재조회 결과 · 직전과 동일' : facts.slice(0, 900)));
        const latest = store.alertChat(thread.id, actor) ?? [];
        store.saveAlertChat(
          thread.id,
          [...latest, { request: text, answer: reply, digest }].slice(-4),
          actor,
        );
      });
    conversations.set(key, job);
    try {
      await job;
    } finally {
      if (conversations.get(key) === job) conversations.delete(key);
    }
  }

  async function alertThread(message, group) {
    if (!store.hasAlert(group.thread)) return false;
    let thread;
    try {
      thread = await message.client.channels.fetch(group.thread);
      const valid = (item) =>
        item?.id === group.thread &&
        item.type === 11 &&
        item.guildId === config.guild &&
        item.parentId === group.channel &&
        !item.locked;
      if (!valid(thread)) return false;
      if (thread.archived) {
        // 잠긴 스레드나 다른 채널의 스레드는 수정하지 않는다.
        if (
          group.channel !== message.channelId ||
          !thread.setArchived ||
          !store.isCurrentGroup(group.thread, group.channel)
        )
          return false;
        thread = await thread.setArchived(false);
        if (!valid(thread) || thread.archived) return false;
      }
    } catch {
      return false;
    }
    return thread;
  }

  async function repeat(message, group, key) {
    const thread = await alertThread(message, group);
    if (!thread) return false;
    // 첫 스레드에 이어서 처리할 수 있을 때만 기존 수신 횟수에 포함한다.
    const total = store.repeatDiscordGroup(key);
    if (!group.receipt) return true;
    try {
      await thread.messages.edit(
        group.receipt,
        'Sentry 수신 · 같은 이슈 총 ' + total + '건 · 같은 환경의 수신 건수',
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
    const recent = group && Date.now() - group.updated < groupLifetime;
    const prior = group && store.alertChat(group.thread);
    const statusChanged = prior?.card?.status && card.status && prior.card.status !== card.status;
    if (recent && !statusChanged && channels.has(group.channel) && (await repeat(message, group, key)))
      return;
    // 스레드 교체 시 기존 작업과 커밋은 원래 스레드에 남긴다. 새 ID로 PR을 다시 만들지 않는다.
    const priorId = prior?.previousThread ?? group?.thread;
    const origin = priorId && store.alertChat(priorId);
    const task = priorId && store.get(priorId);
    const legacy = prior && prior.startedAt == null && prior.checkedAt == null;
    const readOnly = !!(
      recent ||
      legacy ||
      task?.pending ||
      task?.pr ||
      task?.state === 'running' ||
      prior?.readOnly
    );
    const sameChannel =
      group?.channel === message.channelId &&
      prior?.channel === group.channel &&
      prior?.issue === issue &&
      prior?.card?.environment === card.environment &&
      origin?.channel === group.channel &&
      origin?.issue === issue &&
      origin?.card?.environment === card.environment &&
      (!task || (task.sentry?.issue === issue && task.sentry.channel === group.channel));
    const continuity = readOnly ? { readOnly, ...(sameChannel && { previousThread: priorId }) } : {};
    const priorState = task?.pending
      ? '기존 PR 발행 여부 미확정'
      : task?.pr
        ? '기존 Draft PR 발행 기록 있음'
        : '이전 처리 기록';
    const thread =
      message.thread ?? (await message.startThread({ name: ('Sentry · ' + describe(card)).slice(0, 90) }));
    if (
      thread.id !== message.id ||
      thread.parentId !== message.channelId ||
      thread.guildId !== config.guild ||
      (thread.type != null && thread.type !== 11) ||
      thread.locked
    )
      throw new Error('invalid alert thread');
    const receipt = await thread.send(
      'Sentry 수신 · ' +
        describe(card) +
        '\nGrafana 활성 알림과 최근 1시간 ' +
        metricsEnv +
        ' HTTP 응답을 확인하고 있어요' +
        (readOnly ? '\n이전 알림과 중복 발행을 막기 위해 읽기 전용으로 재분석합니다.' : '') +
        (continuity.previousThread ? '\n' + priorState + ' · <#' + priorId + '>' : ''),
    );
    store.startDiscordGroup(key, message.channelId, thread.id, receipt?.id);
    store.saveAlertChat(thread.id, {
      channel: message.channelId,
      environment,
      card,
      issue,
      ...continuity,
      startedAt: Date.now(),
    });
    return thread;
  }

  // 보조 분류가 실패해도 기존 알림과 분석은 계속한다.
  function track(receipt, found, repeat = false) {
    try {
      if (found && !store.triage.has(receipt.id)) return;
      return store.triage.record(receipt, found, repeat);
    } catch {
      console.error('Sentry triage unavailable');
    }
  }
  const refreshing = new Map();
  async function refresh(receipt, group, client) {
    const key = group.thread;
    const context = store.alertChat(key);
    if (!context?.startedAt || context.failed || context.legacyReview || checking.has(key)) return;
    const now = Date.now();
    for (const [k, at] of refreshing) if (now - at >= 60000) refreshing.delete(k);
    if (!readEvent || refreshing.has(key) || refreshing.size >= 30 || group.channel !== receipt.channel)
      return;
    refreshing.set(key, now);
    try {
      const found = await readEvent(receipt.issue, receipt.card, AbortSignal.timeout(7000), { recent: true });
      if (!found?.details) return;
      const note = triageNote(track(receipt, found, true));
      if (!note || !store.isCurrentGroup(key, receipt.channel)) return;
      const thread = await client.channels.fetch(key);
      if (
        thread?.guildId === config.guild &&
        thread.parentId === group.channel &&
        thread.id === key &&
        thread.type === 11 &&
        !thread.archived &&
        !thread.locked &&
        group.receipt
      )
        await thread.messages.edit(
          group.receipt,
          '같은 이슈의 알림을 ' + store.discordGroup(group.key).total + '건 받았습니다.\n' + note,
        );
    } catch {
      console.error('Sentry repeat triage unavailable');
    }
  }

  async function handle(message) {
    if (!message.author?.bot) return followUp(message);
    const parsed = sentryCard(message, config);
    if (!parsed) return;
    const { issue, production, ...card } = parsed;
    const environment = alertScope(production, card);
    const metricsEnv = environment === 'prod' ? 'prod' : 'alpha';
    const key = groupKey(environment, issue, card);
    const event = 'sentry-discord:' + message.id;
    if (store.seen(event)) return;
    // 동시 수신에도 첫 스레드가 확정될 때까지만 같은 이슈의 처리를 직렬화한다.
    const receipt = { id: message.id, issue, channel: message.channelId, card, received: Date.now() };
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
    if (!thread) {
      const group = store.discordGroup(key);
      track(receipt, undefined, true);
      if (group)
        await Promise.all([
          recheck(message.client, group.thread, false),
          refresh(receipt, group, message.client),
        ]);
      return;
    }
    track(receipt);
    return analyze(thread, issue, card, environment);
  }

  // SQLite에 다음 점검 시각을 저장해 재시작 후에도 일시적인 조회 실패를 회복한다.
  const checking = new Set();
  async function recheck(client, id, scheduled) {
    if (checking.has(id) || !store.hasAlert(id)) return;
    const previous = store.alertChat(id);
    const saved = store.get(id);
    if (!previous) return;
    // 구버전에는 재시도 시각과 중단 여부를 나타내는 별도 필드가 없다.
    // 새 알림이 실제로 도착했을 때에만 이전 분석 누락과 근거 부족을 한 번 다시 조사한다.
    const legacy =
      !scheduled &&
      previous.checkedAt == null &&
      previous.startedAt == null &&
      (!saved ||
        (saved.state === 'handoff' &&
          saved.sentry?.issue === previous?.issue &&
          saved.sentry.channel === previous.channel &&
          !saved.pr &&
          !saved.pending &&
          saved.reason === '소스에서 수정할 결함을 특정하지 못했습니다. 재현 조건을 확인해 주세요.'));
    if (
      Date.now() - previous.checkedAt < 60000 ||
      (scheduled && (!previous.nextCheck || previous.nextCheck > Date.now())) ||
      (!legacy &&
        (previous.failed
          ? !!saved
          : !drafts ||
            previous.readOnly ||
            previous.legacyReview ||
            !saved?.retryable ||
            saved.state !== 'handoff' ||
            saved.version >= 3 ||
            saved.pending ||
            saved.pr))
    )
      return;
    const { issue, card, environment, channel } = previous;
    const group = store.discordGroup(groupKey(environment, issue, card));
    if (
      !group ||
      group.thread !== id ||
      group.channel !== channel ||
      !(environment === 'alpha' ? config.channels : config.production).has(channel) ||
      alertScope(config.production.has(channel), card) !== environment
    )
      return;
    checking.add(id);
    try {
      const attempt = (previous.attempt ?? 0) + 1;
      const nextCheck = attempt < 2 ? Date.now() + 600000 : undefined;
      const latest = { ...previous, attempt, checkedAt: Date.now(), nextCheck };
      if (!legacy) store.saveAlertChat(id, latest);
      const thread = await client.channels.fetch(id);
      if (
        thread?.id !== id ||
        thread.parentId !== channel ||
        thread.type !== 11 ||
        thread.guildId !== config.guild ||
        thread.locked ||
        thread.archived
      )
        return;
      if (store.discordGroup(group.key)?.thread !== id) return;
      if (legacy) {
        if (store.get(id)?.version !== saved?.version) return;
        store.saveAlertChat(id, { ...previous, legacyReview: true, checkedAt: Date.now() });
        await thread.send('기존 알림의 재발을 확인해 최신 근거를 읽기 전용으로 다시 분석합니다.');
        return await analyze(thread, issue, card, environment);
      }
      if (previous.failed) {
        if (attempt <= 2 && !store.get(id)) await analyze(thread, issue, card, environment, attempt);
        return;
      }
      const obs = await observe(issue, card, environment);
      if (!obs.found || (!saved.transient && drafts.signature(obs.found) === saved.signature)) {
        if (scheduled && !nextCheck && store.get(id)?.version === saved.version)
          await thread.send(
            '자동 재확인 완료 · ' + (obs.found ? '새로운 수정 근거가 없어 발행을 보류했습니다.' : obs.sentry),
          );
        return;
      }
      const task = store.get(id);
      if (!task?.retryable || task.version !== saved.version || task.state !== 'handoff') return;
      const refreshed = {
        ...latest,
        card: obs.current,
        active: obs.active,
        http: obs.http,
        checkedAt: Date.now(),
        analysis: '자동 재확인 · ' + obs.sentry,
      };
      store.saveAlertChat(id, refreshed);
      await thread.send(refreshed.analysis);
      if (store.discordGroup(group.key)?.thread === id)
        await drafts.run(thread, refreshed, null, limited, obs.found, true);
    } finally {
      checking.delete(id);
    }
  }

  async function analyze(thread, issue, card, environment, attempt = 0) {
    const production = environment !== 'alpha';
    const metricsEnv = environment === 'prod' ? 'prod' : 'alpha';
    const original = store.alertChat(thread.id);
    const schedule = () => ({
      attempt,
      checkedAt: Date.now(),
      nextCheck: attempt < 2 ? Date.now() + (attempt ? 600000 : 120000) : undefined,
    });
    let found;
    try {
      const observed = await observe(issue, card, environment);
      const { active, http, sentry } = observed;
      found = observed.found;
      Object.assign(card, observed.current);
      const note = !original.startedAt
        ? ''
        : triageNote(
            track(
              {
                id: thread.id,
                channel: thread.parentId,
                card,
                issue,
                received: original.startedAt ?? Date.now(),
              },
              found,
            ),
          );
      const context = { ...card, active, http, sentry, stats: found?.stats };
      const detail = ((note ? note + '\n' : '') + sentry + '\n' + active + '\n' + http).slice(0, 1850);
      let result;
      const rejection = rejectionReport(found?.details);
      const loginReport = drafts && !original.readOnly && !original.legacyReview && loginCase(found, card);
      if (loginReport) {
        result = rejection;
        await thread.send(
          [note, active, http].filter(Boolean).join('\n').slice(0, 1850) || '서버 지표 미확인',
        );
      } else if (rejection) {
        result = '분석 완료\n' + rejection;
        await thread.send(detail);
      } else {
        const busy = running >= 2;
        if (busy) {
          await thread.send(detail + '\n앞선 알림 분석이 끝나면 자동으로 이어서 확인할게요');
        }
        await acquire();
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
            'httpCandidates는 직전 요청 후보이며 경로를 확정한 근거가 아니다. 확인된 값과 미수집 항목을 구분하고 이미 확인한 정보를 다시 요청하지 않는다.',
            'login과 mismatch가 모두 true일 때만 비밀번호 불일치로 판단한다. 상태만으로 경로나 오류 코드를 추측하지 않는다.',
            '저장소, 계정, 사용자, 원본 로그, 개별 요청에 접근하거나 변경했다고 말하지 않는다. 자격 증명, 링크, 스택의 파일명은 쓰지 않는다.',
          ].join('\n');
          try {
            store.triage.model(thread.id);
          } catch {
            console.error('Sentry model count unavailable');
          }
          const answer = await models.execute(models.select(), prompt, context, AbortSignal.timeout(125000));
          if (!answer?.trim()) throw new Error('empty analysis');
          result = '분석 완료\n' + scrub(answer.trim()).slice(0, 1650);
        } finally {
          release();
        }
      }
      if (!loginReport) await thread.send(result);
      store.saveAlertChat(thread.id, {
        ...original,
        failed: undefined,
        channel: thread.parentId,
        ...schedule(),
        issue,
        environment,
        card,
        active,
        http,
        analysis: result,
      });
    } catch {
      if (original.legacyReview && store.get(thread.id)) {
        store.saveAlertChat(thread.id, { ...original, failed: true, checkedAt: Date.now() });
        await thread.send('기존 알림 재분석을 완료하지 못했습니다. 이전 작업과 발행 상태를 유지합니다.');
        return;
      }
      store.saveAlertChat(thread.id, { ...store.alertChat(thread.id), failed: true, ...schedule() });
      await thread.send(
        '분석 보류 · 첫 분석을 완료하지 못했습니다. ' +
          (attempt < 2
            ? '약 ' + (attempt ? 10 : 2) + '분 후 자동으로 다시 확인합니다.'
            : '두 차례 재시도 후에도 실패했습니다.'),
      );
      return;
    }
    if (
      drafts &&
      !original.readOnly &&
      !original.legacyReview &&
      store.discordGroup(groupKey(environment, issue, card))?.thread === thread.id
    )
      await drafts.run(thread, store.alertChat(thread.id), null, limited, found);
  }
  handle.recheck = async (client) => {
    if (!config) return;
    for (const { thread } of store.dueAlerts(Date.now())) {
      try {
        await recheck(client, thread, true);
      } catch {
        console.error('Sentry recheck unavailable');
      }
    }
  };
  return handle;
}

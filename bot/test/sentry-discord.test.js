import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sentryCard, sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { openStore } from '../store.js';
import { sentryReporter } from '../sentry-report.js';
import { sentryReader } from '../monitoring.js';
import { createSentryDrafts, sentryEvidence } from '../sentry-drafts.js';

const c1 = '10000000000000001',
  c2 = '10000000000000002',
  sender = '10000000000000003';
const env = {
  ALERT_ENV: 'alpha',
  DISCORD_GUILD_ID: 'server',
  SENTRY_ORG: 'example',
  DISCORD_SENTRY_CHANNELS: [c1, c2].join(','),
  DISCORD_SENTRY_AUTHOR_ID: sender,
};
const config = sentryDiscordSettings(env);
const prod1 = '20000000000000001',
  prod2 = '20000000000000002';
const combined = sentryDiscordSettings({
  ...env,
  DISCORD_SENTRY_PRODUCTION_CHANNELS: [prod1, prod2].join(','),
});
const embed = {
  url: 'https://example.sentry.io/issues/123/?source=discord',
  title: 'AxiosError',
  description: 'Request failed with status code 400',
  fields: [{ name: 'Environment', value: 'user-dev' }],
};
const card = {
  id: '10000000000000004',
  guildId: 'server',
  channelId: c1,
  author: { id: sender, bot: true },
  embeds: [embed],
};
const parse = (fields) => sentryCard({ ...card, embeds: [{ ...embed, ...fields }] }, config);

test('채널과 발신자를 함께 설정한 alpha에서만 Sentry 알림을 받는다', () => {
  assert.equal(sentryDiscordSettings({}), null);
  for (const cfg of [
    { DISCORD_SENTRY_AUTHOR_ID: '' },
    { DISCORD_SENTRY_CHANNELS: '' },
    { SENTRY_ORG: 'bad.host' },
    { ALERT_ENV: 'production' },
    { DISCORD_SENTRY_PRODUCTION_CHANNELS: c1 },
    { DISCORD_SENTRY_PRODUCTION_CHANNELS: 'not-an-id' },
  ])
    assert.throws(() => sentryDiscordSettings({ ...env, ...cfg }));
  for (const override of [
    { channelId: '10000000000000009' },
    { guildId: 'another' },
    { author: { id: sender, bot: false } },
    { author: { id: 'other', bot: true } },
    { webhookId: 'fake' },
    { system: true },
    { client: { user: { id: sender } } },
    { embeds: [] },
  ]) {
    assert.equal(sentryCard({ ...card, ...override }, config), undefined);
  }
  for (const url of [
    'http://example.sentry.io/issues/1/',
    'https://example.sentry.io.bad/issues/1/',
    'https://bad.sentry.io/issues/1/',
    'https://example.sentry.io/issues/1/not-an-issue',
    'https://example.sentry.io/',
    'invalid',
  ])
    assert.equal(parse({ url }), undefined);
  for (const production of [
    { fields: [{ name: 'Environment', value: 'production' }] },
    { footer: { text: 'Release user-prod' } },
    { description: 'care-prod' },
    { fields: [{ name: 'environment', value: 'staging' }] },
  ])
    assert.equal(parse(production), undefined);
});

test('로그인 요청과 4053을 함께 확인한 경우만 비밀번호 불일치로 분류한다', () => {
  const text = 'POST /example/auth/sign-in → 400';
  assert.equal(parse({}).status, 400);
  assert.equal(parse({}).mismatch, false);
  assert.equal(parse({ description: text }).mismatch, false);
  assert.equal(parse({ description: text + ' code: 4052' }).mismatch, false);
  assert.equal(parse({ description: text + ' code: 4053' }).mismatch, true);
  assert.equal(parse({ description: 'HTTP 400 code: 4053' }).mismatch, false);
  assert.equal(parse({ description: 'Network Error' }).network, true);
  assert.equal(parse({ description: 'timeout of 15000ms exceeded' }).timeout, true);
});

function fixture(t, options = {}) {
  const store = options.store ?? openStore(':memory:');
  if (!options.store) t.after(() => store.close());
  const starts = [],
    sent = [],
    data = [];
  const models = {
    select: () => 'openai',
    execute: async (_, prompt, input) => {
      data.push(input);
      return '발생 시각과 앱 버전을 대조해 주세요';
    },
  };
  const readGrafana = async () => 'Grafana 조회 성공 · 활성 알림 1건\nP1 · internal';
  const readHttp = async (_, minutes) => {
    assert.equal(minutes, 60);
    return 'Grafana Tempo · alpha · 최근 1시간\n5xx 0건';
  };
  const threads = options.threads ?? new Map(),
    edits = [];
  const handle = sentryDiscord({ config: combined, store, models, readGrafana, readHttp, ...options });
  function message(channelId = c1, id = card.id, issue = '123') {
    const thread = {
      type: 11,
      isThread: () => true,
      sendTyping: async () => {},
      id,
      guildId: 'server',
      parentId: channelId,
      send: async (text) => {
        sent.push(text);
        return { id: 'receipt-' + id };
      },
      messages: { edit: async (receipt, content) => edits.push([receipt, content]) },
    };
    const production = [prod1, prod2].includes(channelId);
    return {
      ...card,
      client: { channels: { fetch: async (id) => threads.get(id) } },
      id,
      channelId,
      content: 'do not echo this',
      embeds: [
        {
          ...embed,
          url: 'https://example.sentry.io/issues/' + issue + '/?source=discord',
          description: embed.description + ' raw payload',
          fields: [
            { name: 'environment', value: production ? 'production' : 'user-dev' },
            { name: 'User', value: 'private@example.org' },
          ],
        },
      ],
      startThread: async ({ name }) => {
        starts.push(name);
        threads.set(id, thread);
        return thread;
      },
    };
  }
  return { handle, store, starts, sent, data, message, models, edits, threads };
}

test('두 개발 채널의 새 알림 원문에 수신, 지표 조회, 분석 결과를 한 번씩만 보낸다', async (t) => {
  const f = fixture(t);
  const first = f.message();
  await Promise.all([f.handle(first), f.handle(first)]);
  await f.handle(f.message(c2, '10000000000000005', '124'));
  assert.equal(f.starts.length, 2);
  assert.equal(f.sent.length, 6);
  assert.equal(f.data.length, 2);
  assert.match(f.sent[0], /Sentry 수신.*400/);
  assert.match(f.sent[1], /활성 알림 1건[\s\S]*5xx 0건[\s\S]*분석/);
  assert.match(f.sent[2], /분석 완료/);
  assert.doesNotMatch(
    JSON.stringify([f.sent, f.data, f.starts]),
    /raw payload|do not echo|internal|private@example|issues\/123|4053/,
  );
  assert.equal(f.store.sentryCount(0), 0);
  assert.equal(f.store.discordSentryCount(0), 2);
  assert.equal(f.store.published().length, 0);
  assert.match(
    await sentryReader({ ...env, SENTRY_SECRET: 'test', ALERT_PORT: '8000' }, f.store)(),
    /Discord Sentry.*2건[\s\S]*웹훅.*0건/,
  );
});

test('기존 스레드는 재사용하고 다른 채널에 보낼 수 없으며 수신 실패는 다시 처리할 수 있다', async (t) => {
  const f = fixture(t);
  const m = f.message();
  m.thread = { id: m.id, guildId: 'server', parentId: c2, send: async () => assert.fail('wrong channel') };
  await assert.rejects(f.handle(m), /invalid alert thread/);
  m.thread = { id: m.id, guildId: 'server', parentId: c1, send: async (text) => f.sent.push(text) };
  await f.handle(m);
  assert.equal(f.starts.length, 0);
  assert.equal(f.sent.length, 3);
});

test('분석 실패를 스레드에 알리고 모델 오류 본문과 비밀값을 남기지 않는다', async (t) => {
  const f = fixture(t);
  f.models.execute = async () => {
    throw Error('secret-model-data');
  };
  await f.handle(f.message());
  assert.match(f.sent[2], /분석 보류/);
  assert.doesNotMatch(f.sent.join(' '), /secret-model-data/);
});

test('동시 수신 시 AI 분석은 최대 두 건씩 진행하고 대기한 알림도 끝까지 처리한다', async (t) => {
  const f = fixture(t);
  const wait = Promise.withResolvers();
  let active = 0,
    peak = 0,
    done = 0;
  f.models.execute = async () => {
    peak = Math.max(peak, ++active);
    await wait.promise;
    active--;
    done++;
    return '확인';
  };
  const jobs = Array.from({ length: 4 }, (_, i) =>
    f.handle(f.message(c1, '1000000000000000' + i, String(i + 1))),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 2);
  assert.equal(f.sent.filter((x) => x.includes('이어서')).length, 2);
  wait.resolve();
  await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.equal(done, 4);
  assert.equal(f.sent.filter((x) => x.startsWith('분석 완료')).length, 4);
});

test('운영 채널은 신뢰한 Sentry 운영 카드만 받고 개발 환경이나 위조된 발신자는 거부한다', () => {
  const event = { ...card, channelId: prod1 };
  assert.equal(sentryCard(event, combined), undefined);
  for (const label of ['prod', 'production', 'user-prod', 'care-prod']) {
    const msg = { ...event, embeds: [{ ...embed, fields: [{ name: 'Environment', value: label }] }] };
    assert.equal(sentryCard(msg, combined).production, true);
    for (const patch of [
      { channelId: c1 },
      { guildId: 'other' },
      { webhookId: 'x' },
      { author: { bot: true, id: c2 } },
    ])
      assert.equal(sentryCard({ ...msg, ...patch }, combined), undefined);
  }
  for (const patch of [
    { footer: { text: '[project/dev] 개발 알림' } },
    { fields: [{ name: 'environment', value: 'staging' }] },
    {
      fields: [
        { name: 'environment', value: 'production' },
        { name: 'environment', value: 'alpha' },
      ],
    },
  ]) {
    assert.equal(sentryCard({ ...event, embeds: [{ ...embed, fields: [], ...patch }] }, combined), undefined);
  }
});

function testFlight(message, label = 'user-testflight-alpha') {
  const alert = message.embeds[0];
  alert.fields[0].value = label;
  alert.footer = { text: 'TestFlight 운영 오류 알림 (' + label + ')' };
  return message;
}

test('운영 채널에서 두 TestFlight 앱의 명시된 환경만 허용하고 다른 환경이 섞이면 거부한다', (t) => {
  const f = fixture(t);
  for (const label of ['user-testflight-alpha', 'care-testflight-alpha']) {
    const event = testFlight(f.message(prod1), label);
    assert.equal(sentryCard(event, combined)?.environment, label);
    assert.equal(sentryCard({ ...event, channelId: c1 }, combined), undefined);
    assert.equal(sentryCard({ ...event, webhookId: 'fake' }, combined), undefined);
    for (const content of ['user-dev', '개발', 'alpha', 'care-prod', 'production'])
      assert.equal(sentryCard({ ...event, content }, combined), undefined);
    event.embeds[0].fields.push({ name: 'environment', value: 'production' });
    assert.equal(sentryCard(event, combined), undefined);
    event.embeds[0].fields = [];
    assert.equal(sentryCard(event, combined), undefined);
  }
  assert.equal(sentryCard(testFlight(f.message(prod1), 'other-testflight-alpha'), combined), undefined);
});

test('TestFlight는 alpha 지표로 첫 스레드만 분석하고 멘션에 답하며 운영·개발 이슈와 분리한다', async (t) => {
  const f = fixture(t);
  await f.handle(testFlight(f.message(prod1)));
  await f.handle(testFlight(f.message(prod2, '10000000000000005')));
  assert.equal(f.starts.length, 1);
  assert.equal(f.data.length, 1);
  assert.match(f.sent[0], /user-testflight-alpha.*400[\s\S]*alpha HTTP/);
  assert.match(f.data[0].http, /Tempo · alpha/);
  assert.match(f.edits[0][1], /2건/);
  await f.handle(mention(f, '<@42> 재현하려면?', 'tf1'));
  assert.equal(f.data[1].card.environment, 'user-testflight-alpha');
  assert.match(f.data[1].analysis, /분석 완료/);
  await f.handle(f.message(prod1, '10000000000000006'));
  await f.handle(f.message(c1, '10000000000000007'));
  assert.equal(f.starts.length, 3);
});

test('동시에 수신한 같은 운영 이슈는 첫 알림만 분석하고 건수를 갱신하며 개발 이슈와 분리한다', async (t) => {
  const f = fixture(t, {
    productionReaders: {
      readGrafana: async () => 'Grafana 조회 성공 · 활성 알림 3건',
      readHttp: async () => 'Grafana Tempo · prod · 최근 1시간\n5xx 2건',
    },
  });
  const first = f.message(prod1);
  const copy = f.message(prod2, '10000000000000005');
  copy.embeds[0].url = 'https://example.sentry.io/issues/123?referrer=other';
  await Promise.all([first, copy, first, f.message(prod1, '10000000000000006')].map((m) => f.handle(m)));
  assert.equal(f.starts.length, 1);
  assert.equal(f.data.length, 1);
  assert.match(f.sent[0], /production.*400[\s\S]*prod HTTP/);
  assert.match(f.sent[1], /3건[\s\S]*5xx 2건/);
  assert.doesNotMatch(
    JSON.stringify([f.sent, f.data, f.starts]),
    /alpha|private@example|raw payload|issues\/123|"issue"/,
  );
  assert.equal(f.store.discordSentryCount(0), 3);
  assert.deepEqual(
    f.edits.map(([id]) => id),
    ['receipt-' + first.id, 'receipt-' + first.id],
  );
  assert.match(f.edits.at(-1)[1], /3건/);
  await f.handle(f.message(c1, '10000000000000007'));
  assert.equal(f.data.length, 2);
  assert.match(f.data[1].http, /alpha/);
  await f.handle(f.message(prod1, '10000000000000008', '456'));
  assert.equal(f.data.length, 3);
});

test('운영 지표 조회가 실패해도 alpha 자료로 대체하지 않고 운영 알림 자체를 분석한다', async (t) => {
  const f = fixture(t, {
    productionReaders: {
      readGrafana: async () => {
        throw Error('secret');
      },
      readHttp: async () => 'Grafana Tempo · alpha · 최근 1시간\n5xx 777건',
    },
  });
  await f.handle(f.message(prod2));
  assert.match(f.sent.at(-1), /분석 완료/);
  assert.match(f.data[0].http, /집계 조회 실패/);
  assert.match(f.data[0].active, /조회 실패/);
  assert.doesNotMatch(JSON.stringify([f.sent, f.data]), /alpha|777|secret/);
});

test('첫 스레드 생성 실패가 다음 운영 알림을 막지 않으며 삭제된 스레드는 다시 연다', async (t) => {
  const f = fixture(t);
  const failed = f.message(prod1);
  failed.startThread = async () => {
    throw Error('no permission');
  };
  const second = f.message(prod1, '10000000000000005');
  await Promise.all([assert.rejects(f.handle(failed), /no permission/), f.handle(second)]);
  assert.equal(f.data.length, 1);
  f.threads.delete(second.id);
  await f.handle(f.message(prod1, '10000000000000006'));
  assert.equal(f.data.length, 2);
});

test('재시작 후에도 첫 스레드를 유지하고 마지막 알림에서 24시간이 지나면 새 스레드를 연다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'discord-sentry-'));
  const path = join(dir, 'test.db');
  const firstStore = openStore(path);
  const threads = new Map();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = fixture(t, { store: firstStore, threads });
  await first.handle(first.message(prod1));
  firstStore.close();
  const secondStore = openStore(path);
  t.after(() => {
    secondStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const next = fixture(t, { store: secondStore, threads });
  const hour = 3600000;
  now += 23 * hour;
  await next.handle(next.message(prod2, '10000000000000005'));
  now += 23 * hour;
  await next.handle(next.message(prod1, '10000000000000006'));
  assert.equal(next.starts.length, 0);
  assert.match(first.edits.at(-1)[1], /3건/);
  now += 24 * hour;
  await next.handle(next.message(prod2, '10000000000000007'));
  assert.equal(next.starts.length, 1);
  assert.equal(next.data.length, 1);
});

function mention(f, content, id, actor = 'u') {
  const thread = f.threads.get(card.id);
  return {
    id,
    content,
    author: { id: actor, bot: false },
    guildId: card.guildId,
    channelId: thread.id,
    channel: { ...thread, type: 11, isThread: () => true, sendTyping: async () => {} },
    client: { user: { id: '42' } },
    mentions: { users: new Map([['42', { id: '42' }]]) },
  };
}

test('운영·개발 알림 스레드의 실제 멘션은 분석 결과와 작성자별 대화만 이어받는다', async (t) => {
  for (const ch of [prod1, c1]) {
    const f = fixture(t);
    await f.handle(f.message(ch));
    const a = mention(f, '<@42> 이 오류는 왜 생겼어?', 'q1');
    await Promise.all([f.handle(a), f.handle(a), f.handle(mention(f, '<@42> 그 다음은?', 'q2'))]);
    await f.handle(mention(f, '<@42> 재현 방법은?', 'q3', 'other'));
    assert.equal(f.data.length, 4);
    assert.equal(f.data[1].environment, ch === prod1 ? 'prod' : 'alpha');
    assert.match(f.data[1].analysis, /분석 완료/);
    assert.equal(f.data[1].card.status, 400);
    assert.equal(f.data[2].history[0].request, '이 오류는 왜 생겼어?');
    assert.deepEqual(f.data[3].history, []);
    assert.doesNotMatch(JSON.stringify(f.data), /raw payload|private@example|issues\/123|do not echo/);
    assert.equal(f.store.get(card.id), null);
  }
});
test('일반 스레드, 잘못된 채널, 멘션 없는 대화, 민감 정보, 변경 명령은 알림 질문으로 실행하지 않는다', async (t) => {
  const f = fixture(t);
  await f.handle(f.message(prod1));
  const m = mention(f, '<@42> 설명해줘', 'denied');
  for (const patch of [
    { guildId: 'other' },
    { webhookId: 'bad' },
    { content: '설명해줘' },
    { channel: { ...m.channel, parentId: c1 } },
    { channel: { ...m.channel, isThread: () => false } },
    { channel: { ...m.channel, id: 'unrelated' }, channelId: 'unrelated' },
  ]) {
    await f.handle({ ...m, ...patch });
  }
  await f.handle(mention(f, '<@42> password=private', 'sensitive'));
  await f.handle(mention(f, '<@42> 코드 수정해 줘', 'write'));
  assert.equal(f.data.length, 1);
  assert.match(f.sent.at(-1), /발행 설정이 꺼져/);
  assert.doesNotMatch(f.sent.join(' '), /password=private/);
});
test('기존 알림 스레드는 과거 수신 기록과 원래 카드가 일치해야 대화할 수 있다', async (t) => {
  const f = fixture(t);
  const original = f.message(prod1);
  f.store.seen('sentry-discord:' + card.id);
  f.threads.set(card.id, { id: card.id, parentId: prod1, send: async () => {} });
  const m = mention(f, '<@42> 어떻게 조치해?', 'legacy');
  m.channel.fetchStarterMessage = async () => original;
  await f.handle(m);
  assert.equal(f.data[0].card.status, 400);
  assert.equal(f.data[0].environment, 'prod');
  assert.equal(f.starts.length, 0);
});

const draftEnv = {
  TASK_ORG: 'org',
  GITHUB_APP_ID: '1',
  SENTRY_READ_TOKEN: 'fake',
  DISCORD_SENTRY_DRAFT_REPOS: '{"app":"org/Front"}',
  SENTRY_ORG: 'example',
};
const draftPR = {
  url: 'https://github.com/org/Front/pull/1',
  sha: 'b'.repeat(40),
  number: 1,
  branch: 'feat/task-source',
};
const path = 'shared/stats.ts';
const change = { path, before: 'rows.length', after: 'rows?.length ?? 0' };
const testEdit = {
  path: 'shared/stats.test.ts',
  before: '',
  after: 'test("empty", () => expect(count(null)).toBe(0))',
};
function draftFixture(t, options = {}) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const calls = [],
    writes = [],
    inputs = [];
  const git = {
    repo: 'org/Front',
    base: 'dev',
    prefixes: ['shared/'],
    installationPermissions: options.permissions && (async () => options.permissions),
    snapshot: async () => ({ sha: 'a', baseSha: 'a', entries: [{ path }], existing: new Set([path]) }),
    files: async () => ({ [path]: 'const count = rows => rows.length;' }),
    publish: async (task, snapshot, changes, artifact, signal, checkpoint) => {
      calls.push('publish');
      options.onPublish?.(store.get(task.thread));
      checkpoint({ branch: 'feat/task-' + task.thread, sha: draftPR.sha });
      writes.push(changes);
      if (options.lost) throw Error('raw body');
      return { ...draftPR };
    },
    reconcile: async () => {
      if (options.uncertain) throw Error('publication uncertain');
      return { ...draftPR };
    },
    pullState: async (number) => ({
      number,
      html_url: draftPR.url,
      draft: true,
      state: 'open',
      user: { login: 'safori-bot[bot]', type: 'Bot' },
      head: { sha: draftPR.sha, ref: draftPR.branch, repo: { full_name: 'org/Front' } },
      base: { ref: 'dev' },
    }),
    checks: async (sha) => options.checks?.(sha) ?? null,
  };
  const models = {
    select: () => 'openai',
    execute: async (_, prompt, data) => {
      inputs.push(structuredClone(data));
      if (!data.tools) {
        calls.push('analysis');
        if (options.failed) throw Error('failed');
        return '첫 분석';
      }
      if (options.investigating) await options.investigating();
      if (data.repo === 'org/Server' && options.serverFiles) return options.peerNote;
      if (options.early && !data.sources[path] && !prompt.includes('아직 소스를 확인하지 않았다'))
        return JSON.stringify({ question: '추가 근거가 있나요?' });
      if (!data.sources[path]) return JSON.stringify({ tool: 'feature.read', paths: [path] });
      if (data.repo === 'org/Server') return options.peerNote ?? '필수 필드는 날짜입니다.';
      if (options.correct && !data.request.includes('직전 변경안'))
        return JSON.stringify({ edits: [change] });
      if (options.question) return JSON.stringify({ question: options.question });
      if (data.request.startsWith('오류와 코드'))
        return '날짜 형식을 검증하세요.\nconst secret = rows.length;\nPR 발행 도구가 없습니다.';
      return JSON.stringify({ edits: options.edits ?? [change, testEdit] });
    },
  };
  const drafts = createSentryDrafts({
    env: options.peer
      ? { ...draftEnv, DISCORD_SENTRY_DRAFT_REPOS: '{"app":"org/Front","backend":"org/Server"}' }
      : draftEnv,
    store,
    models,
    evidence: async () => {
      calls.push('lookup');
      if (calls.filter((s) => s === 'lookup').length > 1) options.beforePublish?.();
      if (options.closed && calls.filter((s) => s === 'lookup').length > 1) throw Error('inactive');
      if (options.unavailable) throw Error('evidence');
      const code = options.changed && calls.filter((s) => s === 'lookup').length > 1 ? '4101' : '4100';
      return {
        repo: git.repo,
        details: {
          code: options.code ?? code,
          method: 'POST',
          path: '/stats',
          durationMs: calls.length,
          ...options.details,
        },
        locations: ['stats.ts'],
        login: true,
        mismatch: false,
      };
    },
    repositories: {
      sentryPeer: async (repo) => {
        if (!options.profilePeer) return;
        assert.equal(repo, git.repo);
        return {
          ...git,
          repo: 'org/Server',
          snapshot: async () => {
            calls.push('peer');
            if (options.peerFailures > 0) {
              options.peerFailures--;
              throw Error('github 503');
            }
            return git.snapshot();
          },
          publish: () => assert.fail(),
        };
      },
      sentryTarget: async (repo) => {
        if (options.peer && repo === 'org/Server') {
          if (options.peerFailure) throw Error('github 403');
          if (options.serverFiles) {
            return {
              ...git,
              repo,
              snapshot: async () => ({
                sha: 'abcdef01',
                entries: Object.keys(options.serverFiles).map((path) => ({ path })),
              }),
              files: async (_, [file]) => {
                const body = options.serverFiles[file];
                if (body instanceof Error) throw body;
                return { [file]: body };
              },
              publish: () => assert.fail(),
            };
          }
          let reads = 0;
          return {
            ...git,
            repo,
            files: async () => ({ [path]: 'export const required = request.body.date;' }),
            snapshot: async () => ({
              ...(await git.snapshot()),
              sha: options.peerChanged && reads++ ? 'b' : 'a',
            }),
            publish: () => assert.fail(),
          };
        }
        assert.equal(repo, git.repo);
        calls.push('repository');
        if (options.targetMissing) throw new Error('unknown repo');
        return git;
      },
    },
  });
  const access = { users: ['ops', 'writer'], writers: ['writer'], operators: ['ops'] };
  return { ...fixture(t, { store, models, drafts, access }), calls, writes, inputs, drafts };
}

test('TestFlight 분석 후 같은 스레드에 Draft PR 하나만 게시하고 원문이나 코드가 Discord에 노출되지 않는다', async (t) => {
  const f = draftFixture(t);
  const first = testFlight(f.message(prod1));
  await Promise.all([f.handle(first), f.handle(testFlight(f.message(prod2, '10000000000000005')))]);
  assert.deepEqual(f.calls, ['lookup', 'analysis', 'repository', 'lookup', 'publish']);
  assert.equal(f.writes.length, 1);
  assert.equal(f.inputs[0].details.code, '4100');
  assert.deepEqual(f.inputs[1].related, [path]);
  assert.match(f.inputs[1].incident.analysis, /첫 분석/);
  assert.match(f.sent.at(-1), /Draft PR.*pull\/1.*\n.*CI/);
  assert.doesNotMatch(f.sent.join(' '), /rows|shared\/|격리 검증 통과|작업 채널/);
  assert.equal(f.store.get(first.id).pr.sha, draftPR.sha);
  await f.handle(mention(f, '<@42> Draft PR 올려줘', 'ask', 'ops'));
  assert.match(f.sent.at(-1), /pull\/1/);
  await f.handle(mention(f, '<@42> 수정해 줘', 'guest'));
  assert.match(f.sent.at(-1), /권한/);
  assert.equal(f.writes.length, 1);
});

test('분석 실패, 근거 변경, 원문 불일치, 허용 경로 이탈, 테스트 누락 시 발행하지 않는다', async (t) => {
  for (const options of [
    { failed: true },
    { closed: true },
    { changed: true },
    { peer: true, peerChanged: true },
    { unavailable: true },
    { edits: [change] },
    { edits: [{ ...change, before: 'missing' }, testEdit] },
    { edits: [change, { ...testEdit, path: 'private/stats.test.ts' }] },
  ]) {
    const f = draftFixture(t, options);
    await f.handle(f.message());
    assert.equal(f.writes.length, 0);
    assert.match(f.sent.at(-1), /보류/);
  }
});

test('응답 유실 후 운영자가 같은 알림에서 재요청하면 중복 발행 없이 기존 결과를 확인한다', async (t) => {
  const f = draftFixture(t, { lost: true });
  await f.handle(f.message());
  assert.match(f.sent.at(-1), /중복 발행/);
  await f.handle(mention(f, '<@42> 다시 수정해 줘', 'retry', 'ops'));
  assert.equal(f.writes.length, 1);
  assert.equal(f.store.get(card.id).pending, undefined);
  assert.match(f.sent.at(-1), /pull\/1/);
  assert.doesNotMatch(f.sent.join(' '), /raw body/);
});

test('자동 조회만 복구 대상으로 기록하고 중단을 받거나 발행 단계에 들어가면 즉시 해제한다', async (t) => {
  for (const stop of [false, true]) {
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const snapshots = [];
    const f = draftFixture(t, {
      investigating: async () => {
        entered.resolve();
        await release.promise;
      },
      onPublish: (task) => snapshots.push(task),
    });
    const job = f.handle(f.message());
    await entered.promise;
    assert.equal(f.store.get(card.id).resumeRead, true);
    if (stop) {
      await f.handle(mention(f, '<@42> 중단', 'cancel', 'ops'));
      assert.equal(f.store.get(card.id).state, 'stopped');
      assert.equal(f.store.get(card.id).resumeRead, false);
    }
    release.resolve();
    await job;
    assert.equal(f.store.get(card.id).resumeRead, false);
    assert.deepEqual(
      snapshots.map((task) => task.resumeRead),
      stop ? [] : [false],
    );
    assert.equal(f.writes.length, stop ? 0 : 1);
  }
});

test('이전 버전에서 접수한 스레드도 원문과 그룹을 검증한 뒤 운영자가 같은 곳에서 자동 수정을 요청할 수 있다', async (t) => {
  const f = draftFixture(t);
  const old = fixture(t, { store: f.store, threads: f.threads });
  const first = testFlight(old.message(prod1));
  await old.handle(first);
  const context = f.store.alertChat(first.id);
  delete context.issue;
  f.store.saveAlertChat(first.id, context);
  const msg = mention(f, '<@42> Draft PR 생성해 줘', 'first', 'ops');
  msg.channel.fetchStarterMessage = async () => first;
  await f.handle(msg);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.inputs[0].additions, []);
  await f.handle(mention(f, '<@42> PR 없이 수정해 줘', 'skip', 'writer'));
  assert.equal(f.writes.length, 1);
});

test('Sentry API에서 미해결 상태, 환경, 프로젝트 일치를 확인하고 요청 본문은 버린다', async (t) => {
  const group = { id: '123', status: 'unresolved', project: { id: '456', slug: 'app' } };
  const event = {
    groupID: '123',
    projectID: '456',
    tags: [
      { key: 'environment', value: 'user-dev' },
      { key: 'endpoint', value: 'POST /auth/sign-in' },
      { key: 'http_status', value: '400' },
    ],
    contexts: { api: { requestBody: 'private', responseBody: { code: '4053' } } },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(new URL(url).host, 'sentry.io');
    return Response.json(new URL(url).pathname.endsWith('/123/') ? group : event);
  });
  const lookup = () =>
    sentryEvidence(
      draftEnv,
      { app: 'org/Front' },
      '123',
      { environment: 'user-dev', status: 400 },
      AbortSignal.timeout(5000),
    );
  assert.deepEqual(await lookup(), {
    repo: 'org/Front',
    login: true,
    mismatch: true,
    locations: [],
    details: {
      method: 'POST',
      path: '/auth/sign-in',
      code: '4053',
      status: '400',
      version: undefined,
      build: undefined,
      stack: [],
    },
  });
  event.tags[0].value = 'production';
  await assert.rejects(lookup(), /evidence/);
  event.tags[0].value = 'user-dev';
  event.projectID = '789';
  await assert.rejects(lookup(), /evidence/);
  group.project.slug = 'other';
  await assert.rejects(lookup(), /unknown repo/);
  group.status = 'resolved';
  await assert.rejects(lookup(), /inactive/);
});

test('권한 질문과 함께 보낸 수정 제안은 기존 PR 상태를 보존하고 양쪽 소스를 읽기만 한다', async (t) => {
  const f = draftFixture(t, { peer: true });
  await f.handle(f.message());
  const before = f.store.get(card.id);
  assert.equal(f.writes.length, 1);
  assert.match(f.inputs.at(-1).comparison.answer, /필수 필드/);
  assert.deepEqual(f.inputs.at(-1).comparison.contractSources, [
    'export const required = request.body.date;',
  ]);
  assert.doesNotMatch(JSON.stringify([f.inputs.at(-1).sources, before, f.sent]), /request\.body\.date/);
  await f.handle(
    mention(f, '<@42> 각 repo에 접근할 수 있는 권한을 줬던거 같은데? 수정 제안해줘', 'suggest', 'writer'),
  );
  assert.match(f.sent.at(-1), /수정 제안.*대상 1개.*연관 저장소 1개\n날짜 형식/);
  assert.doesNotMatch(f.sent.at(-1), /secret|rows|org|shared|발행 도구/);
  assert.deepEqual(f.store.get(card.id), before);
  assert.equal(f.writes.length, 1);
});

test('봇이 추가 질문을 보존하고 관측 개선은 별도 PR로 제안만 한다', async (t) => {
  const f = draftFixture(t, {
    question: '날짜 검증을 확인했습니다. 어느 화면에서 발생했나요?\nBearer private-token',
  });
  await f.handle(f.message());
  await f.handle(mention(f, '<@42> 분석해서 Draft PR을 올려', 'again', 'writer'));
  assert.match(f.sent.at(-1), /Draft PR 보류.*대상 1개/);
  assert.match(f.sent.at(-1), /어느 화면/);
  assert.match(f.sent.at(-1), /별도 PR 제안/);
  assert.doesNotMatch(f.sent.at(-1), /private-token/);
  assert.equal(f.writes.length, 0);
  assert.match(f.store.get(card.id).reason, /어느 화면/);
});

test('상세 조회 실패에도 카드 분석은 진행하고 미검증 저장소에는 접근하지 않는다', async (t) => {
  const f = draftFixture(t, { unavailable: true });
  await f.handle(f.message());
  assert.ok(f.calls.includes('analysis'));
  assert.ok(!f.calls.includes('repository'));
  assert.equal(f.writes.length, 0);
});

test('이벤트에서 경로, 서버 코드, 앱 빌드와 스택 위치만 남긴다', async (t) => {
  const group = { id: '12', status: 'unresolved', project: { slug: 'app', id: '34' } };
  const event = {
    groupID: '12',
    projectID: '34',
    tags: [{ key: 'environment', value: 'alpha' }],
    contexts: {
      api: {
        method: 'post',
        url: 'https://private.test/v1/api/users/12345/voices/private?token=private#private',
        status: 400,
        responseCode: 4053,
        requestBody: 'private',
      },
      app: { app_version: '1.2.3', app_build: '42' },
    },
    entries: [
      {
        type: 'exception',
        data: {
          values: [
            {
              stacktrace: {
                frames: [
                  { inApp: true, filename: '/private/file.ts', lineNo: 42 },
                  { inApp: false, filename: 'private.java' },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(new URL(url).pathname.endsWith('/12/') ? group : event),
  );
  const read = () =>
    sentryEvidence(
      draftEnv,
      { app: 'org/Front' },
      '12',
      { environment: 'alpha', status: 400 },
      AbortSignal.timeout(1000),
    );
  const result = await read();
  assert.deepEqual(result.details, {
    method: 'POST',
    path: '/v1/api/users/:id/voices/:id',
    code: '4053',
    status: '400',
    version: '1.2.3',
    build: '42',
    stack: [{ file: 'file.ts', line: 42 }],
  });
  assert.equal(result.mismatch, false);
  assert.doesNotMatch(JSON.stringify(result), /private|12345/);
  event.contexts.api.url = '/auth/sign-in';
  assert.equal((await read()).mismatch, true);
  event.contexts.api.status = 500;
  await assert.rejects(read(), /evidence/);
});

test('소스 조회 전 질문은 한 번 더 조사하고 게스트의 수정 제안은 실행하지 않는다', async (t) => {
  const f = draftFixture(t, { early: true });
  await f.handle(f.message());
  assert.equal(f.writes.length, 1);
  const count = f.inputs.length;
  await f.handle(mention(f, '<@42> 수정 제안해줘', 'guest'));
  assert.match(f.sent.at(-1), /권한/);
  assert.equal(f.inputs.length, count);
});

test('부족한 정보 질문은 최신 이벤트와 원래 환경의 지표를 재조회하고 실제 통계와 카드 수를 구분한다', async (t) => {
  let reads = 0;
  const periods = [];
  const f = fixture(t, {
    readEvent: async (issue, card) => {
      assert.equal(issue, '123');
      assert.equal(card.environment, 'user-testflight-alpha');
      reads++;
      return {
        details: { method: 'POST', path: '/stats', code: reads === 1 ? undefined : '4100' },
        stats: { userCount: 2, count: 7 },
        login: false,
        mismatch: false,
      };
    },
    readHttp: async (_, minutes) => {
      periods.push(minutes);
      return 'Grafana Tempo · alpha · 최근 ' + minutes + '분';
    },
  });
  await f.handle(testFlight(f.message(prod1)));
  await f.handle(mention(f, '<@42> 최근 30분 부족한 정보를 정리해줘', 'question'));
  assert.deepEqual(periods, [60, 30]);
  assert.equal(f.data.at(-1).card.details.code, '4100');
  assert.match(f.sent.at(-1), /POST \/stats.*4100[\s\S]*7건.*2명[\s\S]*Discord 수신 1건/);
  await f.handle(mention(f, '<@42> Sentry 없이 Grafana만 지금 확인', 'other'));
  assert.equal(reads, 2);
  assert.equal(f.data.at(-1).card.details, undefined);
});

test('일시적인 첫 분석 실패는 다음 알림에서 같은 스레드로 복구한다', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const options = { failed: true };
  const f = draftFixture(t, options);
  await f.handle(f.message());
  options.failed = false;
  now += 61000;
  await f.handle(f.message(c1, '10000000000000007'));
  assert.equal(f.starts.length, 1);
  assert.equal(f.writes.length, 1);
});

test('보류 후 재발은 새로운 근거가 있는 경우에만 조사하고 중단 명령을 지킨다', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const stop of [true, false]) {
    const options = { question: '서버 오류 코드 확인 필요' };
    const f = draftFixture(t, options);
    await f.handle(f.message());
    now += 61000;
    await f.handle(f.message(c1, '10000000000000005'));
    assert.equal(f.calls.filter((c) => c === 'repository').length, 1);
    if (stop) await f.handle(mention(f, '<@42> 중단', 'halt', 'writer'));
    now += 61000;
    options.code = '4101';
    options.question = null;
    await f.handle(f.message(c1, '10000000000000006'));
    assert.equal(f.writes.length, stop ? 0 : 1);
    assert.equal(f.starts.length, 1);
    assert.equal(f.store.get(card.id).state, stop ? 'stopped' : 'ready');
  }
});

test('같은 Sentry 번호라도 user와 care 이벤트를 별도로 진단한다', async (t) => {
  const f = fixture(t);
  await f.handle(testFlight(f.message(prod1)));
  await f.handle(testFlight(f.message(prod1, '10000000000000009'), 'care-testflight-alpha'));
  assert.equal(f.starts.length, 2);
  assert.equal(f.data.at(-1).environment, 'care-testflight-alpha');
});

test('알림 채널 답장은 원래 스레드에서 처리하고 모호한 변경 명령은 대상 목록만 반환한다', async (t) => {
  const f = draftFixture(t, { question: '추가 확인 필요' });
  const first = f.message();
  await f.handle(first);
  const replies = [];
  const make = (content, id) => ({
    ...mention(f, content, id, 'writer'),
    channelId: c1,
    channel: { id: c1, isThread: () => false },
    client: { ...first.client, user: { id: '42' } },
    reply: async (msg) => replies.push(msg),
  });
  await f.handle(make('<@42> Draft PR 올려', 'no-target'));
  assert.match(replies.at(-1), /최근 24시간/);
  const request = make('<@42> 각 repo 접근 권한 있어?', 'reference');
  request.reference = { messageId: first.id, channelId: c1 };
  await f.handle(request);
  assert.match(replies.at(-1), /대상 알림/);
  assert.match(f.sent.at(-1), /허용 파일 1개[\s\S]*쓰기 권한은 확인하지 않았습니다/);
  await f.handle(make('<@42> 지금은 어때?', 'implicit'));
  assert.equal(f.inputs.at(-1).request, '지금은 어때?');
  assert.equal(f.writes.length, 0);
});

test('검사에 실패한 초안은 한 번 보완하고 연관 저장소 접근 거절 시 대상 조사까지 진행한 뒤 보류한다', async (t) => {
  const f = draftFixture(t, { correct: true });
  await f.handle(f.message());
  assert.equal(f.writes.length, 1);
  assert.match(f.inputs.at(-1).request, /직전 변경안 검사 실패/);
  const partial = draftFixture(t, { peer: true, peerFailure: true });
  await partial.handle(partial.message());
  assert.equal(partial.writes.length, 0);
  assert.match(partial.sent.at(-1), /대상 1개[\s\S]*연관 저장소 확인.*권한[\s\S]*날짜 형식/);
});

test('PR 응답 유실을 자동 복구하고 같은 커밋 CI를 한 번만 보고한다', async (t) => {
  let n = 0;
  const f = draftFixture(t, {
    lost: true,
    checks: (sha) => {
      assert.equal(sha, draftPR.sha);
      return ++n === 1 ? null : '통과';
    },
  });
  await f.handle(f.message());
  let time = Date.now();
  const tick = sentryReporter({
    drafts: f.drafts,
    store: f.store,
    enabled: true,
    resolveThread: async (id) => f.threads.get(id),
    now: () => time,
  });
  await tick();
  assert.match(f.sent.at(-1), /발행 확인 완료/);
  await Promise.all([tick(), tick()]);
  time += 61000;
  await tick();
  await tick();
  assert.equal(n, 2);
  assert.equal(f.sent.filter((v) => v.includes('CI 통과')).length, 1);
  assert.equal(f.writes.length, 1);
  await f.handle(mention(f, '<@42> CI 결과 확인해줘', 'ci', 'ops'));
  assert.match(f.sent.at(-1), /CI 통과/);
});

test('이전 버전 CI 응답은 새 커밋에 보고하지 않고 발행 불확실성은 끝없이 재시도하지 않는다', async (t) => {
  const f = draftFixture(t, {
    checks: () => {
      const task = f.store.get(card.id);
      task.pr.sha = 'new';
      f.store.save(task);
      return '통과';
    },
  });
  await f.handle(f.message());
  await sentryReporter({
    drafts: f.drafts,
    store: f.store,
    enabled: true,
    resolveThread: async (id) => f.threads.get(id),
  })();
  assert.equal(f.sent.filter((v) => v.includes('CI 통과')).length, 0);
  const g = draftFixture(t, { lost: true, uncertain: true });
  await g.handle(g.message());
  let time = Date.now();
  const tick = sentryReporter({
    drafts: g.drafts,
    store: g.store,
    enabled: false,
    resolveThread: async (id) => g.threads.get(id),
    now: () => time,
  });
  for (let i = 0; i < 6; i++) {
    time += 61000;
    await tick();
  }
  assert.equal(g.writes.length, 1);
  assert.equal(g.store.sentryJobs().length, 0);
  assert.match(g.sent.at(-1), /발행 여부 미확인/);
});

test('상세 API에 프로젝트 ID가 없으면 환경별 목록의 동일 이벤트로 검증한다', async (t) => {
  const eventID = 'a'.repeat(32);
  const event = { eventID, groupID: '123', tags: [{ key: 'environment', value: 'alpha' }] };
  let key = eventID;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get('environment'), 'alpha');
    if (parsed.pathname.endsWith('/123/'))
      return Response.json({
        id: '123',
        status: 'unresolved',
        project: { slug: 'app', id: 42 },
        count: '8',
        userCount: 3,
      });
    if (parsed.pathname.endsWith('/latest/')) return Response.json(event);
    return Response.json([{ ...event, eventID: key, projectID: 42 }]);
  });
  const read = () =>
    sentryEvidence(
      draftEnv,
      { app: 'org/Front' },
      '123',
      { environment: 'alpha' },
      AbortSignal.timeout(5000),
    );
  assert.deepEqual((await read()).stats, { count: 8, userCount: 3 });
  key = 'b'.repeat(32);
  await assert.rejects(read(), /evidence/);
});

test('새 알림과 사용자 재요청이 없어도 보류된 건은 근거가 늘면 자동으로 이어서 처리한다', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const options = { question: '근거 부족' };
  const f = draftFixture(t, options);
  const msg = f.message();
  await f.handle(msg);
  assert.equal(f.writes.length, 0);
  now += 121000;
  await f.handle.recheck(msg.client);
  assert.equal(f.writes.length, 0);
  options.question = null;
  options.code = '4101';
  now += 601000;
  await Promise.all([f.handle.recheck(msg.client), f.handle.recheck(msg.client)]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.store.dueAlerts(now + 1000000).length, 0);
});
test('첫 분석 실패를 사용자 없이 자동 재시도하고 수동 중단과 재시도 상한을 지킨다', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const stop of [true, false]) {
    const f = draftFixture(t, { failed: true });
    const msg = f.message();
    await f.handle(msg);
    if (stop) await f.handle(mention(f, '<@42> 중단', 'stop', 'ops'));
    for (let i = 0; i < 4; i++) {
      now += 601000;
      await f.handle.recheck(msg.client);
    }
    assert.equal(f.calls.filter((s) => s === 'analysis').length, stop ? 1 : 3);
    assert.equal(f.writes.length, 0);
  }
});

test('발행 없이 제안만 요청하면 대기 중인 자동 후속 발행을 취소하고 제안은 전달한다', async (t) => {
  const options = { question: '보류' };
  const f = draftFixture(t, options);
  await f.handle(f.message());
  options.question = null;
  await f.handle(mention(f, '<@42> PR 없이 수정해줘', 'ask-no-pr', 'writer'));
  assert.match(f.sent.at(-1), /수정 제안 · 소스 확인/);
  assert.equal(f.store.get(card.id).state, 'stopped');
  assert.equal(f.writes.length, 0);
});

test('발행 금지와 원인 분석을 함께 요청하면 자동 후속 작업을 취소하고 읽기만 한다', async (t) => {
  for (const query of ['PR 없이 분석만 해줘', 'PR 올리지 말고 원인만 알려줘']) {
    const options = { question: '보류' };
    const f = draftFixture(t, options);
    await f.handle(f.message());
    options.question = null;
    await f.handle(mention(f, '<@42> ' + query, 'hold', 'ops'));
    assert.match(f.sent.at(-1), /수정 제안 · 소스 확인/);
    assert.equal(f.store.get(card.id).state, 'stopped');
    assert.equal(f.writes.length, 0);
  }
});

test('오류 코드 의미는 멤버도 질문할 수 있고 Sentry 제외 시 이전 근거만 읽는다', async (t) => {
  const f = draftFixture(t);
  await f.handle(f.message());
  await f.handle(mention(f, '<@42> 코드 4053이 무슨 뜻이야?', 'meaning'));
  assert.match(f.inputs.at(-1).request, /4053/);
  const count = f.calls.filter((c) => c === 'lookup').length;
  await f.handle(mention(f, '<@42> Sentry 빼고 코드 분석해줘', 'skip', 'writer'));
  assert.match(f.sent.at(-1), /수정 제안 · 소스 확인/);
  await f.handle(mention(f, '<@42> Sentry 빼고 Draft PR 올려줘', 'skip-pr', 'writer'));
  assert.match(f.sent.at(-1), /발행에는 최신 이슈/);
  assert.equal(f.calls.filter((c) => c === 'lookup').length, count);
  assert.equal(f.writes.length, 1);
});

test('Grafana 권한과 Tempo 설정 오류를 외부 응답 원문 없이 구분한다', async (t) => {
  const f = fixture(t, {
    readGrafana: async () => 'Grafana 인증 또는 알림 읽기 권한을 확인해 주세요 (HTTP 403)',
    readHttp: async () => 'Grafana에서 조회할 Tempo 데이터 소스를 하나로 지정해 주세요',
  });
  await f.handle(f.message());
  assert.match(f.data[0].active, /HTTP 403 · 읽기 권한/);
  assert.match(f.data[0].http, /데이터 소스 지정/);
});

test('TestFlight 로그인 거절은 경로와 코드가 일치하면 모델 호출 없이 분류하고 변경 요청도 읽기만 한다', async (t) => {
  for (const [code, reason] of [
    ['4052', '계정 조회 실패'],
    ['4053', '비밀번호 불일치'],
    ['4351', '로그인 불가 상태'],
  ]) {
    const f = draftFixture(t, {
      peer: true,
      details: {
        method: 'POST',
        path: '/v1/api/auth/sign-in',
        status: '400',
        code,
        version: '1.0.5',
        build: '2',
      },
    });
    await f.handle(testFlight(f.message(prod1)));
    assert.deepEqual(f.calls, ['lookup']);
    assert.equal(f.inputs.length, 0);
    assert.ok(f.sent.at(-1).includes(reason));
    assert.match(f.sent[1], /POST \/v1\/api\/auth\/sign-in.*HTTP 400.*1\.0\.5.*빌드 2/);
    await f.handle(mention(f, '<@42> 분석해서 Draft PR을 올려', 'known', 'writer'));
    assert.match(f.sent.at(-1), /Draft PR 보류 · 소스 확인 · 대상 1개 · 연관 저장소 1개/);
    assert.ok(f.sent.at(-1).includes(reason));
    assert.equal(f.writes.length, 0);
    if (code === '4052') assert.doesNotMatch(f.sent.join(' '), /비밀번호 불일치/);
  }
});

test('TestFlight 서버 허용 목록에 공통 응답만 있으면 추가 모델 호출 없이 조사 범위를 알린다', async (t) => {
  const f = draftFixture(t, {
    peer: true,
    details: { method: 'POST', path: '/v1/api/auth/sign-in', status: '400', code: '4052' },
    serverFiles: {
      'src/ApiResponseDto.java': 'class ApiResponseDto {}',
      'src/ExceptionAdvice.java': 'class ExceptionAdvice {}',
      'src/Unrelated.java': 'class Unrelated {}',
    },
    peerNote: '공통 오류 응답 구조만 확인됩니다.',
  });
  await f.handle(testFlight(f.message(prod1)));
  await f.handle(
    mention(f, '<@42> 각 repo에 접근할 수 있는 권한을 줬던거 같은데? 수정 제안해줘', 'known', 'writer'),
  );
  assert.ok(f.inputs.every((input) => input.repo !== 'org/Server'));
  const comparison = f.inputs.find((input) => input.repo === 'org/Front').comparison;
  assert.deepEqual(comparison.contractSources, ['class ApiResponseDto {}', 'class ExceptionAdvice {}']);
  assert.match(comparison.answer, /서버 공통 응답 처리만 확인/);
  const reply = f.sent.at(-1);
  assert.match(reply, /서버 공통 응답 처리만 확인/);
  assert.match(reply, /4052 · 로그인 계정 조회 실패/);
  assert.doesNotMatch(reply, /반복|모델 응답|\.java|Unrelated/);
  assert.equal(f.writes.length, 0);
});

test('연관 모델의 응답 복구가 실패해도 실제 4052 정의와 제외한 파일 수만 공개한다', async (t) => {
  for (const name of ['USER_NOT_FOUND', 'UNRELATED']) {
    const f = draftFixture(t, {
      peer: true,
      details: { method: 'POST', path: '/v1/api/auth/sign-in', status: '400', code: '4052' },
      serverFiles: {
        'src/ErrorStatus.java': name + '(BAD_REQUEST, 4052, "private-message")',
        'src/ApiResponseDto.java': Error('sensitive file'),
        'src/ExceptionAdvice.java': 'class ExceptionAdvice {}',
      },
      peerNote: JSON.stringify({ answer: 'private-response', evidence: [] }),
    });
    await f.handle(testFlight(f.message(prod1)));
    await f.handle(mention(f, '<@42> 실제 코드와 대조해서 수정 제안해줘', 'known', 'writer'));
    const reply = f.sent.at(-1);
    assert.equal(f.inputs.filter((input) => input.repo === 'org/Server').length, 2);
    assert.equal(reply.includes('서버 코드 정의와 명세가 일치'), name === 'USER_NOT_FOUND');
    assert.match(reply, /민감정보 필터 1개/);
    assert.match(reply, /모델 응답 형식/);
    assert.match(reply, /4052 · 로그인 계정 조회 실패/);
    assert.doesNotMatch(f.sent.join(' '), /\.java|private-|USER_NOT_FOUND|UNRELATED/);
    assert.equal(f.writes.length, 0);
  }
});

test('다른 경로 또는 메서드, 미확인 상태와 후보 요청에만 있는 4052는 로그인으로 분류하지 않는다', async (t) => {
  for (const patch of [
    { path: '/care-recipients/lookup' },
    { method: 'GET' },
    { status: undefined },
    { path: undefined, httpCandidates: [{ method: 'POST', path: '/v1/api/auth/sign-in' }] },
  ]) {
    const f = draftFixture(t, {
      question: '조건을 확인 중입니다.',
      details: { method: 'POST', path: '/v1/api/auth/sign-in', status: '400', code: '4052', ...patch },
    });
    await f.handle(f.message());
    assert.ok(f.inputs.length > 0);
    assert.doesNotMatch(f.sent.join(' '), /로그인 계정 조회 실패/);
  }
});

test('앱 저장소 연결이 끊겨도 서버에서 확인한 조건과 실제 이벤트를 남긴다', async (t) => {
  const peerNote = '필수 필드는 날짜입니다. ' + '검증한 조건입니다. '.repeat(32) + '마지막 수정 제안입니다.';
  const f = draftFixture(t, { peer: true, targetMissing: true, peerNote });
  await f.handle(f.message());
  assert.match(
    f.sent.at(-1),
    /대상 저장소 확인.*설치 목록[\s\S]*연관 저장소 확인 · 필수 필드[\s\S]*오류 코드 4100/,
  );
  assert.doesNotMatch(f.sent.join('\n'), /request\.body|org\/Server|stats.ts/);
  assert.match(f.sent.at(-1), /마지막 수정 제안입니다\./);
  assert.ok(f.sent.at(-1).length <= 2000);
  assert.equal(f.writes.length, 0);
});

test('수정 제안 뒤 질문은 같은 작성자의 공개 요약만 이어받고 변함없는 지표는 반복하지 않는다', async (t) => {
  const f = draftFixture(t, { peer: true });
  await f.handle(f.message());
  await f.handle(mention(f, '<@42> 수정 제안해줘', 'proposal', 'writer'));
  await f.handle(mention(f, '<@42> 그럼 뭘 고치면 돼?', 'next', 'writer'));
  assert.match(f.inputs.at(-1).history.at(-1).answer, /날짜 형식을 검증/);
  assert.doesNotMatch(JSON.stringify(f.inputs.at(-1).history), /secret|rows|request.body|발행 도구/);
  await f.handle(mention(f, '<@42> 왜 그래?', 'again', 'writer'));
  assert.match(f.sent.at(-1), /재조회 결과 · 직전과 동일/);
  await f.handle(mention(f, '<@42> 상세 내역 알려줘', 'full', 'writer'));
  assert.match(f.sent.at(-1), /Sentry 최신 이벤트/);
  await f.handle(mention(f, '<@42> 왜 그래?', 'other', 'ops'));
  assert.deepEqual(f.inputs.at(-1).history, []);
  assert.match(f.sent.at(-1), /Sentry 최신 이벤트/);
});

test('발행 매핑이 없는 공개 프로필은 읽기 전용으로 대조하고 일시 장애를 회복한다', async (t) => {
  for (const failures of [1, 2]) {
    const options = {
      profilePeer: true,
      peerFailures: failures,
      permissions: '설치 권한 · 코드·PR 쓰기 승인됨 · CI 읽기 부족',
    };
    const f = draftFixture(t, options);
    const first = f.message();
    await f.handle(first);
    if (failures === 2) {
      assert.equal(f.writes.length, 0);
      assert.match(f.sent.at(-1), /503.*일시 오류/);
      const context = f.store.alertChat(first.id);
      f.store.saveAlertChat(first.id, {
        ...context,
        checkedAt: Date.now() - 61000,
        nextCheck: Date.now() - 1,
      });
      await f.handle(f.message(c1, '10000000000000008'));
    }
    assert.equal(f.writes.length, 1);
    assert.ok(f.inputs.some((x) => x.repo === 'org/Server'));
    await f.handle(mention(f, '<@42> 각 repo 접근 권한 있어?', 'permissions', 'ops'));
    assert.match(
      f.sent.at(-1),
      /연관 저장소.*읽기 전용[\s\S]*코드·PR 쓰기 승인됨 · CI 읽기 부족[\s\S]*발행은 시도하지/,
    );
    assert.equal(f.writes.length, 1);
  }
});

test('자동 확인이 끝난 불확실한 발행도 상태 질문으로 기존 PR과 CI를 복구한다', async (t) => {
  const options = { lost: true, uncertain: true, checks: () => '통과' };
  const f = draftFixture(t, options);
  await f.handle(f.message());
  const job = f.store.get(card.id);
  f.store.save({ ...job, poll: { done: true, sha: draftPR.sha } });
  await f.handle(mention(f, '<@42> CI 결과 알려줘', 'ci1', 'writer'));
  assert.match(f.sent.at(-1), /발행 여부 미확인.*중복 발행하지/);
  assert.equal(f.store.get(card.id).pending.sha, draftPR.sha);
  options.uncertain = false;
  await f.handle(mention(f, '<@42> PR 상태 알려줘', 'ci2', 'writer'));
  assert.match(f.sent.at(-1), /pull\/1[\s\S]*CI 통과/);
  assert.equal(f.store.get(card.id).pending, undefined);
  assert.equal(f.store.get(card.id).state, 'ready');
  assert.equal(f.writes.length, 1);
});

test('최종 검증 중 그룹이 교체되면 발행을 시작하지 않는다', async (t) => {
  const f = draftFixture(t, {
    beforePublish: () => {
      f.store.startDiscordGroup('server:example.sentry.io:alpha:123:user-dev', c1, '10000000000000009');
    },
  });
  await f.handle(f.message());
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.includes('publish'), false);
  assert.match(f.sent.at(-1), /최신 알림 스레드/);
});

test('HTTP 상태가 바뀐 재발은 새로 분석하고 같은 채널의 이전 PR만 조회한다', async (t) => {
  for (const channel of [c1, c2]) {
    const f = draftFixture(t, { checks: () => '통과' });
    await f.handle(f.message());
    const other = f.message(channel, '10000000000000009');
    other.embeds[0].description = 'Request failed with status code 500';
    await f.handle(other);
    assert.equal(f.starts.length, 2);
    const context = f.store.alertChat(other.id);
    assert.equal(context.card.status, 500);
    assert.equal(context.readOnly, true);
    assert.equal(context.previousThread, channel === c1 ? card.id : undefined);
    const ask = (text, id) =>
      f.handle({
        ...mention(f, '<@42> ' + text, id, 'writer'),
        channelId: other.id,
        channel: f.threads.get(other.id),
      });
    await ask('Draft PR 올려줘', 'write');
    assert.match(f.sent.at(-1), /읽기 전용/);
    await ask('CI 결과 확인해줘', 'check');
    if (channel === c1) assert.match(f.sent.at(-1), /pull\/1[\s\S]*CI 통과/);
    else assert.doesNotMatch(f.sent.at(-1), /pull\/1|CI 통과/);
    assert.equal(f.writes.length, 1);
  }
});

test('반복 알림에 답장하면 동일 채널의 검증된 원문에 한해 최초 스레드에서 조회한다', async (t) => {
  const options = { question: '추가 확인 필요' };
  const f = draftFixture(t, options);
  const first = f.message(),
    repeat = f.message(c1, '10000000000000008');
  await f.handle(first);
  await f.handle(repeat);
  const replies = [];
  const ask = (text, id, source = repeat) =>
    f.handle({
      ...mention(f, '<@42> ' + text, id, 'writer'),
      channelId: c1,
      channel: { id: c1, isThread: () => false },
      client: { ...first.client, user: { id: '42' } },
      reply: async (text) => replies.push(text),
      reference: { messageId: repeat.id, channelId: c1 },
      fetchReference: async () => source,
    });
  await ask('각 repo 접근 권한 있어?', 'access');
  assert.match(replies.at(-1), new RegExp(first.id));
  assert.match(f.sent.at(-1), /허용 파일/);
  options.question = undefined;
  await ask('Draft PR 올려줘', 'write');
  assert.match(f.sent.at(-1), /변경 명령/);
  assert.equal(f.writes.length, 0);
  await ask('각 repo 접근 권한 있어?', 'fake', { ...repeat, channelId: c2 });
  assert.match(replies.at(-1), /최근 24시간/);
  await ask('각 repo 접근 권한 있어?', 'wrong', { ...repeat, author: { bot: true, id: 'other' } });
  assert.match(replies.at(-1), /최근 24시간/);
});

test('이전 알림의 이슈를 복원하고 재조회 실패 시 과거 로그인 판정을 현재 값에서 지운다', async (t) => {
  let count = 0;
  const f = fixture(t, {
    readEvent: async (issue) => {
      assert.equal(issue, '123');
      if (++count > 1) throw Error('sentry forbidden');
      return {
        login: true,
        mismatch: true,
        details: { method: 'POST', path: '/auth/sign-in', status: '400', code: '4053' },
      };
    },
  });
  const first = f.message();
  await f.handle(first);
  const context = f.store.alertChat(card.id);
  delete context.issue;
  f.store.saveAlertChat(card.id, context);
  const message = mention(f, '<@42> 지금은 어때?', 'again');
  message.channel.fetchStarterMessage = async () => first;
  await f.handle(message);
  assert.equal(count, 2);
  assert.equal(f.data.at(-1).card.mismatch, false);
  assert.equal(f.data.at(-1).card.login, false);
  assert.match(f.sent.at(-1), /403/);
});

test('채널의 앱별 PR 상태 질문은 해당 앱 스레드만 열고 잠금과 모호한 대상은 유지한다', async (t) => {
  const f = draftFixture(t, { checks: () => '통과' });
  const first = testFlight(f.message(prod1));
  await f.handle(first);
  const second = testFlight(f.message(prod1, '10000000000000009'), 'care-testflight-alpha');
  await f.handle(second);
  const care = f.threads.get(second.id);
  const replies = [];
  let opens = 0;
  care.archived = true;
  care.setArchived = async (value) => {
    opens++;
    care.archived = value;
    return care;
  };
  const ask = (content, id) =>
    f.handle({
      ...mention(f, '<@42> ' + content, id, 'writer'),
      channelId: prod1,
      channel: { id: prod1, isThread: () => false },
      client: { ...first.client, user: { id: '42' } },
      reply: async (text) => replies.push(text),
    });
  await ask('TestFlight PR 상태는?', 'ambiguous');
  assert.match(replies.at(-1), /최근 24시간/);
  assert.equal(opens, 0);
  await ask('케어 앱 PR 올렸어?', 'care');
  assert.match(replies.at(-1), new RegExp(second.id));
  assert.equal(opens, 1);
  assert.match(f.sent.at(-1), /CI 통과/);
  care.locked = true;
  care.archived = true;
  await ask('care-testflight-alpha PR 상태는?', 'locked');
  assert.match(replies.at(-1), /잠금/);
  assert.equal(opens, 1);
  assert.equal(f.writes.length, 2);
});

test('CI 답변 대기 중 PR 커밋이 바뀌면 이전 결과를 현재 결과로 표시하지 않는다', async (t) => {
  const f = draftFixture(t, {
    checks: () => {
      const task = f.store.get(card.id);
      task.pr.sha = 'new';
      f.store.save(task);
      return '통과';
    },
  });
  await f.handle(f.message());
  await f.handle(mention(f, '<@42> PR 상태 알려줘', 'changed', 'writer'));
  assert.match(f.sent.at(-1), /이전 커밋/);
  assert.doesNotMatch(f.sent.at(-1), /통과/);
});

test('TestFlight 실기기 결과는 검토 자료가 있는 담당자 질문에서만 바로 답한다', async (t) => {
  const question = '이번 OTA Git 커밋과 iPhone 실기기 로그인 결과가 뭐야?';
  const reply = 'TestFlight 알파 검증 기록';
  const f = fixture(t, {
    access: { users: ['ops', 'guest'], operators: ['ops'], writers: [] },
    iosEvidence: (text, card) =>
      text === question && card.environment === 'user-testflight-alpha' ? reply : undefined,
  });
  await f.handle(testFlight(f.message(prod1)));
  await f.handle(mention(f, '<@42> ' + question, 'ios1', 'ops'));
  assert.equal(f.sent.at(-1), reply);
  await f.handle(mention(f, '<@42> ' + question, 'ios2', 'guest'));
  assert.notEqual(f.sent.at(-1), reply);
  await f.handle(mention(f, '<@42> ' + question + ' 서버 배포도 알려줘', 'ios3', 'ops'));
  assert.equal(f.sent.filter((line) => line === reply).length, 1);
});

test('같은 HTTP 400의 원인 변경을 표시하고 담당자 요청에만 보고한다', async (t) => {
  let code = '4052';
  const f = fixture(t, {
    access: { users: ['ops', 'u'], operators: ['ops'], writers: [] },
    readEvent: async () => ({
      details: { method: 'POST', path: '/auth/sign-in', status: '400', code },
      stats: {
        recent: {
          tenMinuteCount: 2,
          partial: false,
          end: new Date().toISOString(),
          count: 2,
          hourCount: 2,
          versions: [],
        },
      },
    }),
  });
  await f.handle(f.message());
  code = '4053';
  await f.handle(f.message(c1, '10000000000000005'));
  assert.equal(f.starts.length, 1);
  assert.match(f.edits.at(-1)[1], /우선 확인.*4053/);
  assert.equal(f.data.length, 0);
  const ask = async (text, id, actor = 'ops') =>
    f.handle({ ...mention(f, '<@42> ' + text, id, actor), reply: async (value) => f.sent.push(value) });
  await ask('이 알림 분류해줘', 'class');
  assert.match(f.sent.at(-1), /4053 · 로그인 비밀번호 불일치/);
  await ask('일일 보고', 'deny', 'u');
  assert.match(f.sent.at(-1), /담당자/);
  await ask('일일 보고', 'report');
  assert.match(f.sent.at(-1), /Discord 수신 2건/);
  assert.match(f.sent.at(-1), /우선 확인 1건/);
});

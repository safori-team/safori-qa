import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sentryCard, sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { openStore } from '../store.js';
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
    snapshot: async () => ({ sha: 'a', baseSha: 'a', entries: [{ path }], existing: new Set([path]) }),
    files: async () => ({ [path]: 'const count = rows => rows.length;' }),
    publish: async (task, snapshot, changes, artifact, signal, checkpoint) => {
      calls.push('publish');
      checkpoint({ branch: 'feat/task-' + task.thread, sha: 'b' });
      writes.push(changes);
      if (options.lost) throw Error('raw body');
      return { url: 'draft/1', sha: 'b' };
    },
    reconcile: async () => ({ url: 'draft/1', sha: 'b' }),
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
      if (!data.sources[path]) return JSON.stringify({ tool: 'feature.read', paths: [path] });
      return JSON.stringify({ edits: options.edits ?? [change, testEdit] });
    },
  };
  const drafts = createSentryDrafts({
    env: draftEnv,
    store,
    models,
    evidence: async () => {
      calls.push('lookup');
      if (options.closed && calls.filter((s) => s === 'lookup').length > 1) throw Error('inactive');
      return { repo: git.repo, locations: ['stats.ts'], login: true, mismatch: false };
    },
    repositories: {
      sentryTarget: async (repo) => {
        assert.equal(repo, git.repo);
        calls.push('repository');
        return git;
      },
    },
  });
  const access = { users: ['ops', 'writer'], writers: ['writer'], operators: ['ops'] };
  return { ...fixture(t, { store, models, drafts, access }), calls, writes, inputs };
}

test('TestFlight 분석 후 같은 스레드에 Draft PR 하나만 게시하고 원문이나 코드가 Discord에 노출되지 않는다', async (t) => {
  const f = draftFixture(t);
  const first = testFlight(f.message(prod1));
  await Promise.all([f.handle(first), f.handle(testFlight(f.message(prod2, '10000000000000005')))]);
  assert.deepEqual(f.calls, ['analysis', 'lookup', 'repository', 'lookup', 'publish']);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.inputs[1].related, [path]);
  assert.match(f.inputs[1].incident.analysis, /첫 분석/);
  assert.match(f.sent.at(-1), /Draft PR.*draft\/1.*\n.*CI/);
  assert.doesNotMatch(f.sent.join(' '), /rows|shared\/|격리 검증 통과|작업 채널/);
  assert.equal(f.store.get(first.id).pr.sha, 'b');
  await f.handle(mention(f, '<@42> Draft PR 올려줘', 'ask', 'ops'));
  assert.match(f.sent.at(-1), /draft\/1/);
  await f.handle(mention(f, '<@42> 수정해 줘', 'guest'));
  assert.match(f.sent.at(-1), /권한/);
  assert.equal(f.writes.length, 1);
});

test('분석 실패, 근거 변경, 원문 불일치, 허용 경로 이탈, 테스트 누락 시 발행하지 않는다', async (t) => {
  for (const options of [
    { failed: true },
    { closed: true },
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
  assert.match(f.sent.at(-1), /draft\/1/);
  assert.doesNotMatch(f.sent.join(' '), /raw body/);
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
    return Response.json(url.endsWith('/123/') ? group : event);
  });
  const lookup = () =>
    sentryEvidence(
      draftEnv,
      { app: 'org/Front' },
      '123',
      { environment: 'user-dev', status: 400 },
      AbortSignal.timeout(5000),
    );
  assert.deepEqual(await lookup(), { repo: 'org/Front', login: true, mismatch: true, locations: [] });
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

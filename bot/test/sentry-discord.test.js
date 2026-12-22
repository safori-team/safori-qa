import test from 'node:test';
import assert from 'node:assert/strict';
import { sentryCard, sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { openStore } from '../store.js';
import { sentryReader } from '../monitoring.js';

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

function fixture(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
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
  const handle = sentryDiscord({ config, store, models, readGrafana, readHttp });
  function message(channelId = c1, id = card.id) {
    const thread = { id, guildId: 'server', parentId: channelId, send: async (text) => sent.push(text) };
    return {
      ...card,
      id,
      channelId,
      content: 'do not echo this',
      embeds: [
        {
          ...embed,
          description: embed.description + ' raw payload',
          fields: [...embed.fields, { name: 'User', value: 'private@example.org' }],
        },
      ],
      startThread: async ({ name }) => {
        starts.push(name);
        return thread;
      },
    };
  }
  return { handle, store, starts, sent, data, message, models };
}

test('두 개발 채널의 새 알림 원문에 수신, 지표 조회, 분석 결과를 한 번씩만 보낸다', async (t) => {
  const f = fixture(t);
  const first = f.message();
  await Promise.all([f.handle(first), f.handle(first)]);
  await f.handle(f.message(c2, '10000000000000005'));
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
  const jobs = Array.from({ length: 4 }, (_, i) => f.handle(f.message(c1, '1000000000000000' + i)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 2);
  assert.equal(f.sent.filter((x) => x.includes('이어서')).length, 2);
  wait.resolve();
  await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.equal(done, 4);
  assert.equal(f.sent.filter((x) => x.startsWith('분석 완료')).length, 4);
});

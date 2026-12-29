import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { openStore } from '../store.js';

const channel = '10000000000000001';
const second = '10000000000000002';
const sender = '10000000000000003';
const original = '10000000000000004';
const fresh = '10000000000000005';
const again = '10000000000000006';
const issue = '123';
const config = sentryDiscordSettings({
  ALERT_ENV: 'alpha',
  DISCORD_GUILD_ID: 'guild',
  SENTRY_ORG: 'example',
  DISCORD_SENTRY_PRODUCTION_CHANNELS: [channel, second].join(','),
  DISCORD_SENTRY_AUTHOR_ID: sender,
});
const environment = 'testflight-alpha';
const key = [config.guild, config.host, environment, issue].join(':');
const card = { status: 400, error: 'AxiosError', environment: 'user-testflight-alpha' };
const insufficient = {
  state: 'handoff',
  reason: '소스에서 수정할 결함을 특정하지 못했습니다. 재현 조건을 확인해 주세요.',
};

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sentry-continuity-'));
  const path = join(dir, 'test.db');
  // 20cb966의 SQLite 레코드를 직접 구성한다. 당시에는 환경별 키와 checkedAt, retryable이 없었다.
  const prior = openStore(path);
  prior.seen('sentry-discord:' + original);
  prior.startDiscordGroup(key, channel, original, 'receipt');
  prior.saveAlertChat(original, {
    channel,
    environment,
    issue,
    card,
    analysis: options.unfinished ? undefined : '기존 분석',
  });
  if (options.task)
    prior.save({
      thread: original,
      sentry: { channel, issue },
      repo: 'org/Front',
      version: 1,
      ...options.task,
    });
  prior.close();
  const store = openStore(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const threads = new Map(),
    sends = [],
    requests = [],
    restored = [],
    publications = [];
  function newThread(id, parentId) {
    const thread = {
      id,
      parentId,
      guildId: config.guild,
      type: 11,
      send: async (text) => {
        sends.push({ id, text });
        return { id: 'receipt-' + id };
      },
      messages: { edit: async () => {} },
      setArchived: async function (value) {
        restored.push(value);
        if (options.deny) throw Error('permission');
        this.archived = value;
        return this;
      },
    };
    threads.set(id, thread);
    return thread;
  }
  Object.assign(newThread(original, channel), options.thread);
  function message(id = fresh, channelId = channel) {
    return {
      id,
      channelId,
      guildId: config.guild,
      author: { id: sender, bot: true },
      embeds: [
        {
          url: 'https://example.sentry.io/issues/123/',
          title: 'AxiosError',
          description: 'Request failed with status code 400',
          fields: [{ name: 'environment', value: card.environment }],
        },
      ],
      client: { channels: { fetch: async (id) => threads.get(id) } },
      startThread: async () => newThread(id, channelId),
    };
  }
  const handle = sentryDiscord({
    config,
    store,
    readEvent: async () => {
      requests.push('lookup');
      return { details: { method: 'POST', path: '/v1/api/chatbot/sessions', code: '4200', status: '400' } };
    },
    readGrafana: async () => 'Grafana 조회 성공',
    readHttp: async () => 'Grafana Tempo · alpha · 최근 1시간',
    models: {
      select: () => 'model',
      execute: async () => {
        requests.push('analysis');
        if (options.pause && requests.length === 2) {
          options.pause.entered.resolve();
          await options.pause.release.promise;
        }
        if (options.fail) throw Error('failed');
        return '새 근거 확인';
      },
    },
    drafts: { run: async (thread) => publications.push(thread.id) },
  });
  return { store, handle, message, threads, sends, requests, restored, publications };
}

test('구버전의 원인 미확정 알림은 첫 재수신에만 읽기 전용 분석하고 기존 작업을 보존한다', async (t) => {
  const f = fixture(t, { task: insufficient });
  const task = f.store.get(original);
  await Promise.all([f.handle(f.message()), f.handle(f.message(again))]);
  assert.deepEqual(f.requests, ['lookup', 'analysis']);
  assert.deepEqual(f.publications, []);
  assert.deepEqual(f.store.get(original), task);
  assert.equal(f.store.discordGroup(key).total, 3);
  assert.equal(f.store.alertChat(original).card.details.code, '4200');
  assert.match(f.sends.at(-1).text, /새 근거 확인/);
});

test('구버전 첫 분석 실패는 보관 해제 후 재조사하며 모델 재시도도 발행하지 않는다', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const options = { unfinished: true, thread: { archived: true }, fail: true };
  const f = fixture(t, options);
  await f.handle(f.message());
  assert.deepEqual(f.restored, [false]);
  assert.equal(f.store.alertChat(original).failed, true);
  options.fail = false;
  now += 121000;
  await f.handle.recheck(f.message().client);
  assert.equal(f.store.alertChat(original).analysis, '분석 완료\n새 근거 확인');
  assert.equal(f.store.alertChat(original).legacyReview, true);
  assert.deepEqual(f.publications, []);
});

test('중단·발행·발행 불확실·재시작한 구버전 작업은 임의로 재개하지 않는다', async (t) => {
  for (const task of [
    { state: 'handoff', reason: '작업 중단' },
    { state: 'stopped' },
    { state: 'running' },
    { ...insufficient, pr: { sha: 'done' } },
    { ...insufficient, pending: { sha: 'lost' } },
  ]) {
    const f = fixture(t, { task });
    await f.handle(f.message());
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.publications, []);
  }
});

test('잠금·보관 해제 거절 시 새 스레드에서 읽기만 하고 원래 작업과 상태 참조를 보존한다', async (t) => {
  for (const deny of [false, true]) {
    const task = deny
      ? { state: 'ready', pr: { sha: 'done' } }
      : { state: 'handoff', pending: { sha: 'lost' } };
    const f = fixture(t, { deny, thread: { archived: true, locked: !deny }, task });
    await f.handle(f.message());
    assert.deepEqual(f.restored, deny ? [false] : []);
    assert.equal(f.store.discordGroup(key).thread, fresh);
    assert.equal(f.store.alertChat(fresh).previousThread, original);
    assert.equal(f.store.alertChat(fresh).readOnly, true);
    assert.equal(f.store.get(fresh), null);
    assert.equal(f.store.get(original).state, task.state);
    assert.match(f.sends[0].text, deny ? /발행 기록 있음/ : /발행 여부 미확정/);
    f.threads.get(fresh).locked = true;
    await f.handle(f.message(again));
    assert.equal(f.store.alertChat(again).previousThread, original);
    assert.deepEqual(f.publications, []);
  }
});

test('다른 채널에서 재발한 보관 알림은 이전 채널의 스레드·PR 정보를 노출하지 않는다', async (t) => {
  const f = fixture(t, {
    thread: { archived: true },
    task: { state: 'ready', pr: { sha: 'done', url: 'private' } },
  });
  await f.handle(f.message(fresh, second));
  assert.deepEqual(f.restored, []);
  assert.equal(f.store.alertChat(fresh).readOnly, true);
  assert.equal(f.store.alertChat(fresh).previousThread, undefined);
  assert.doesNotMatch(JSON.stringify(f.sends), new RegExp(original + '|private|발행 기록 있음'));
  assert.deepEqual(f.publications, []);
});

test('첫 분석 도중 알림 스레드가 교체되면 이전 분석이 끝나도 자동 발행을 시작하지 않는다', async (t) => {
  const pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const f = fixture(t, { pause });
  const otherIssue = (id) => {
    const message = f.message(id);
    message.embeds[0].url = 'https://example.sentry.io/issues/999/';
    return message;
  };
  const initial = f.handle(otherIssue(fresh));
  await pause.entered.promise;
  f.threads.get(fresh).locked = true;
  await f.handle(otherIssue(again));
  pause.release.resolve();
  await initial;
  assert.equal(f.store.alertChat(again).readOnly, true);
  assert.equal(f.store.alertChat(again).previousThread, fresh);
  assert.deepEqual(f.publications, []);
});

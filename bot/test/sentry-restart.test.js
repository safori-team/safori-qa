import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { openStore } from '../store.js';

const channel = '10000000000000001';
const id = '10000000000000002';
const issue = '456';
const config = sentryDiscordSettings({
  ALERT_ENV: 'alpha',
  DISCORD_GUILD_ID: 'guild',
  SENTRY_ORG: 'example',
  DISCORD_SENTRY_CHANNELS: channel,
  DISCORD_SENTRY_AUTHOR_ID: '10000000000000003',
});
const card = { environment: 'user-dev', error: 'AxiosError', status: 400 };
const key = [config.guild, config.host, 'alpha', issue, card.environment].join(':');
const fresh = {
  repo: 'org/Front',
  details: { status: '400', code: '4200', path: '/v1/api/chatbot/sessions', method: 'POST' },
};

async function restart(t, task, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sentry-restart-'));
  const path = join(dir, 'tasks.sqlite');
  const prior = openStore(path);
  const startedAt = Date.now() - 5000;
  prior.seen('sentry-discord:' + id);
  prior.startDiscordGroup(key, channel, id, 'receipt');
  prior.saveAlertChat(id, {
    channel,
    issue,
    card,
    environment: 'alpha',
    startedAt,
    ...(task && { analysis: '이전 분석', checkedAt: startedAt, nextCheck: Date.now() + 120000 }),
    ...extra,
  });
  if (task) prior.save({ thread: id, sentry: { issue, channel }, version: 1, state: 'running', ...task });
  prior.close();

  const store = openStore(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [],
    sent = [];
  const thread = {
    id,
    type: 11,
    guildId: config.guild,
    parentId: channel,
    send: async (text) => sent.push(text),
  };
  const client = { channels: { fetch: async (requested) => (requested === id ? thread : null) } };
  const bot = sentryDiscord({
    config,
    store,
    readEvent: async (number, summary) => {
      calls.push(['lookup', number, summary.environment]);
      return fresh;
    },
    readGrafana: async () => 'Grafana 조회 성공',
    readHttp: async () => 'Grafana Tempo · alpha · 최근 1시간',
    models: { select: () => 'model', execute: async () => '첫 분석 복구' },
    drafts: {
      signature: () => 'latest',
      run: async (target, context, event, limited, found, retry = false) =>
        calls.push(['draft', target.id, context.card.details?.code, found?.details?.code, retry]),
    },
  });
  const due = store.dueAlerts(Date.now()).map((row) => row.thread);
  await Promise.all([bot.recheck(client), bot.recheck(client)]);
  return { due, calls, sent };
}

test('첫 분석 도중 재시작하면 다음 알림 없이 최신 이벤트로 한 번만 분석과 자동 조사를 재개한다', async (t) => {
  const result = await restart(t);
  assert.deepEqual(result.due, [id]);
  assert.deepEqual(result.calls, [
    ['lookup', issue, card.environment],
    ['draft', id, '4200', '4200', false],
  ]);
  assert.match(result.sent.join(' '), /첫 분석 복구/);
});

test('발행 전 자동 조사만 재시작 직후 새 이벤트를 조회하고 이어간다', async (t) => {
  // 발행 전 프로세스가 끊겼다면 다시 읽은 근거가 같아도 중단된 조사를 마쳐야 한다.
  for (const signature of ['previous', 'latest']) {
    const result = await restart(t, { resumeRead: true, signature });
    assert.deepEqual(result.due, [id]);
    assert.deepEqual(result.calls, [
      ['lookup', issue, card.environment],
      ['draft', id, '4200', '4200', true],
    ]);
  }
});

test('구버전·명시적 작업·발행 중·발행 완료·읽기 전용·중단 작업은 재시작으로 발행하지 않는다', async (t) => {
  for (const [task, context] of [
    [undefined, { startedAt: undefined }],
    [{}],
    [{ resumeRead: false }],
    [{ resumeRead: true, pending: { sha: 'pending' } }],
    [{ resumeRead: true, pr: { sha: 'published' } }],
    [{ resumeRead: true, state: 'stopped' }],
    [{ resumeRead: true }, { readOnly: true }],
    [undefined, { readOnly: true }],
  ]) {
    const { calls } = await restart(t, task, context);
    assert.deepEqual(
      calls.filter(([step]) => step === 'draft'),
      [],
      JSON.stringify({ task, context }),
    );
  }
});

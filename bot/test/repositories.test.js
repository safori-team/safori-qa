import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inbound, scrub } from '../policy.js';
import { registry } from '../repositories.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';
import { configureLoki, monitoring, grafanaAlert } from '../monitoring.js';

const rows = ['Server', 'Front', 'qa'].map((name) => ({
  name,
  full: 'org/' + name,
  private: name === 'Front',
  base: 'main',
}));
const env = {
  TASK_ORG: 'org',
  INCIDENT_REPOSITORY: 'org/Server',
  PUBLIC_REPOS_ONLY: 'true',
  TASK_REPOSITORIES: JSON.stringify({ 'org/Server': { aliases: ['백엔드'], base: 'develop' } }),
};
const fake = () => registry(env, {}, async () => rows);
test('조직 내 단일 대상만 허용하고 기존 스레드와 장애는 다른 저장소로 전환하지 않는다', async () => {
  const r = fake();
  assert.equal(await r.select('https://github.com/org/Server/pull/42 확인', null, {}), 'org/Server');
  assert.equal(await r.select('백엔드에서 찾아봐', null, {}), 'org/Server');
  assert.equal((await r.target('org/Server')).git.base, 'develop');
  assert.equal(await r.select('더 알려줘', { repo: 'org/Server' }, {}), 'org/Server');
  assert.equal(await r.select('분석해줘', { incident: {} }, {}), 'org/Server');
  await assert.rejects(r.select('qa', { incident: {} }, {}), /different repo/);
  await assert.rejects(r.select('https://github.com/other/Server', null, {}), /unknown repo/);
  await assert.rejects(r.select('qa Server', null, {}), /multiple repos/);
  await assert.rejects(r.select('Front', null, {}), /private repo/);
  assert.equal(await r.select('Front', null, { privateThread: true }), 'org/Front');
  assert.equal((await r.target('org/qa')).publishEnabled, false);
});
const shared = {
  ...env,
  PUBLIC_REPOS_ONLY: 'false',
  DISCORD_CHANNEL_ID: 'qa',
  TASK_REPOSITORIES: JSON.stringify({
    'org/Front': { aliases: ['프론트'], publicThreadReadChannel: 'qa' },
  }),
};

test('비공개 저장소 공개 조회는 지정한 채널과 저장소에서 등록된 사용자의 읽기 요청만 허용한다', async () => {
  const r = registry(shared, {}, async () => rows);
  const event = { thread: 't', publicThreadChannel: 'qa', mentioned: true, memberOnly: false };
  for (const action of ['answer', 'inspect', 'access', 'review']) {
    assert.equal(await r.select('프론트 분석해 줘', null, event, action), 'org/Front');
    assert.equal(await r.select('이어서', { repo: 'org/Front' }, event, action), 'org/Front');
  }
  await assert.rejects(r.select('Front 수정', null, event, 'change'), /private read only/);
  await assert.rejects(r.select('Front', null, event), /private read only/);
  for (const extra of [
    { publicThreadChannel: 'other' },
    { publicThreadChannel: null },
    { thread: null },
    { memberOnly: true },
    { memberOnly: undefined },
    { mentioned: false },
    { auto: true },
  ]) {
    await assert.rejects(r.select('Front', null, { ...event, ...extra }, 'inspect'), /private repo/);
  }
  for (const extra of [
    { TASK_REPOSITORIES: '{}' },
    { DISCORD_CHANNEL_ID: 'other' },
    { PUBLIC_REPOS_ONLY: 'true' },
  ]) {
    const blocked = registry({ ...shared, ...extra }, {}, async () => rows);
    await assert.rejects(blocked.select('Front', null, event, 'access'), /private repo/);
  }
  assert.deepEqual(await r.choices(event), ['Server', 'qa']);
});

test('채널 멘션에서 만든 공개 스레드와 그 안의 후속 요청에 같은 저장소 권한을 적용한다', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const calls = [],
    replies = [];
  const tasks = createTasks({
    store,
    repositories: registry(shared, {}, async () => rows),
    models: { select: () => 'openai' },
    discord: {
      start: async () => 't',
      send: (id, text) => replies.push([id, text]),
    },
    work: async ({ task, decision }) => {
      calls.push([task.repo, decision.action]);
      return '조회 완료';
    },
  });
  const config = { guild: 'g', channel: 'qa', users: ['u'], writers: ['u'], operators: [] };
  let n = 0;
  const send = (text, type, user = 'u') =>
    tasks.receive(
      inbound(
        {
          id: String(++n),
          guildId: 'g',
          author: { id: user },
          content: '<@42> ' + text,
          client: { user: { id: '42' } },
          mentions: { users: new Map([['42', {}]]) },
          channel: { id: type ? 't' : 'qa', parentId: 'qa', type, isThread: () => !!type },
        },
        config,
      ),
    );
  await send('Front 저장소 접근 가능해?');
  await send('관련 코드를 분석해 줘', 11);
  await send('파일을 수정해 줘', 11);
  assert.match(replies.at(-1)[1], /조회와 검토만/);
  await send('Front 코드 확인해 줘', 11, 'guest');
  assert.match(replies.at(-1)[1], /등록된 사용자/);
  await send('Front 코드 확인해 줘', 10);
  assert.match(replies.at(-1)[1], /비공개 스레드/);
  assert.ok(replies.every(([id]) => id === 't'));
  assert.deepEqual(calls, [
    ['org/Front', 'access'],
    ['org/Front', 'inspect'],
  ]);
});

test('PR 대상이 없으면 질문하고 답으로 고른 저장소를 고정한다', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const out = [],
    runs = [];
  const tasks = createTasks({
    store,
    repositories: fake(),
    models: { select: () => 'openai' },
    discord: { send: (id, s) => out.push(s) },
    work: async ({ task }) => {
      runs.push(task.repo);
      return 'ok';
    },
  });
  let n = 0;
  const send = (text) => tasks.receive({ thread: 't', id: String(++n), actor: 'u', text });
  await send('PR 3 리뷰해줘');
  assert.match(out.at(-1), /어느 저장소/);
  await send('qa');
  await send('Server 리뷰');
  assert.deepEqual(runs, ['org/qa']);
  assert.equal(store.get('t').repo, 'org/qa');
  assert.match(out.at(-1), /새 스레드/);
});
test('조회 중 발급한 가짜 서비스 토큰이 프롬프트나 답변에 남지 않는다', () => {
  for (const prefix of ['AQ.', 'glsa_', 'sntrys_', 'sntryu_'])
    assert.equal(scrub(prefix + 'x'.repeat(24)), '[비공개]');
  assert.equal(scrub(['x'.repeat(24), 'abcdef', 'y'.repeat(30)].join('.')), '[비공개]');
});
const cfg = {
  ALERT_ENVIRONMENTS: 'alpha,user-dev',
  ALERT_ROUTES: '{"GET /stats":"weekly"}',
  SENTRY_ORG: 'org',
  SENTRY_PROJECT: 'app',
  SENTRY_READ_TOKEN: 'sentry',
  GRAFANA_URL: 'https://example.grafana.net',
  GRAFANA_READ_TOKEN: 'grafana',
};
test('외부로 연결하는 폴러가 alpha만 선별하고 원문과 토큰을 분리한다', async (t) => {
  const e = { ...cfg },
    alerts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    assert.equal(options.redirect, 'error');
    const sentry = u.host === 'sentry.io';
    assert.equal(options.headers.authorization, 'Bearer ' + (sentry ? 'sentry' : 'grafana'));
    if (u.pathname === '/api/datasources') return Response.json([{ type: 'loki', uid: 'logs' }]);
    if (sentry)
      return Response.json(
        ['user-dev', 'prod'].map((environment) => ({
          eventID: 'test',
          message: 'secret',
          tags: Object.entries({ environment, endpoint: 'GET /stats', http_status: '500' }).map(
            ([key, value]) => ({ key, value }),
          ),
        })),
      );
    return Response.json([
      {
        fingerprint: 'fp',
        startsAt: 'now',
        status: { state: 'active' },
        labels: { severity: 'P1', env: 'alpha', route: 'GET /stats' },
        annotations: { description: 'secret' },
      },
    ]);
  });
  await configureLoki(e);
  assert.equal(
    e.LOKI_URL,
    'https://example.grafana.net/api/datasources/proxy/uid/logs/loki/api/v1/query_range',
  );
  const result = await monitoring(e, (a) => alerts.push(a))();
  assert.ok(result.every((r) => r.ok));
  assert.deepEqual(alerts.map((a) => a.level).sort(), ['P1', 'WATCH']);
  assert.ok(!JSON.stringify(alerts).includes('secret'));
});
test('Grafana 인증 실패나 잘못된 주소에서 토큰과 원문을 노출하지 않는다', async (t) => {
  const f = t.mock.method(globalThis, 'fetch', async () => new Response('private', { status: 403 }));
  assert.throws(() =>
    monitoring({ ...cfg, GRAFANA_URL: 'https://example.grafana.net.evil.invalid' }, () => {}),
  );
  assert.equal(f.mock.callCount(), 0);
  const result = await monitoring(cfg, () => {})();
  assert.ok(result.every((r) => !r.ok && r.reason === 'HTTP 403'));
});

test('Grafana Asserts는 설정한 서비스와 명시한 환경·경로가 맞을 때만 수신한다', () => {
  const env = { ...cfg, MONITOR_SERVICE: 'server' };
  const row = {
    fingerprint: 'abc',
    startsAt: 'start',
    status: { state: 'active' },
    labels: {
      service: 'server',
      asserts_env: 'alpha',
      asserts_request_context: 'GET /stats',
      asserts_severity: 'critical',
    },
  };
  assert.equal(grafanaAlert(row, env).level, 'P1');
  for (const change of [
    { service: 'other' },
    { asserts_env: 'prod' },
    { asserts_request_context: 'GET /other' },
  ]) {
    assert.equal(grafanaAlert({ ...row, labels: { ...row.labels, ...change } }, env), undefined);
  }
});

test('등록한 프로필과 설치 목록이 모두 허용하는 저장소만 조회하고 변경한다', async () => {
  const config = { ...env, TASK_PROFILE_ONLY: 'true' };
  const r = registry(config, {}, async () => rows);
  assert.deepEqual(
    (await r.list()).map((item) => item.full),
    ['org/Server'],
  );
  assert.equal(await r.select('백엔드 상태 확인', null, {}), 'org/Server');
  assert.deepEqual(await r.choices({}), ['Server']);
  await assert.rejects(r.select('org/qa', null, {}), /unknown repo/);
  await assert.rejects(r.target('org/Front'), /unknown repo/);
  assert.throws(() => registry({ ...config, TASK_REPOSITORIES: '{}' }, {}), /profiles required/);
});

test('Sentry 대상은 기존 앱 설치와 프로필이 모두 필요하고 보관된 저장소는 거부한다', async () => {
  const settings = { ...shared, GITHUB_APP_ID: '1' };
  for (const [config, items, reason] of [
    [shared, rows, /app required/],
    [settings, [], /missing installation repo/],
    [settings, [{ ...rows[1], archived: true }], /archived repo/],
    [{ ...settings, TASK_REPOSITORIES: '{}' }, rows, /missing profile/],
  ]) {
    const r = registry(config, {}, async () => items);
    await assert.rejects(r.sentryTarget('org/Front'), reason);
  }
});

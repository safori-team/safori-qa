import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createAlerts, evidence } from '../alerts.js';
import { sentryReader } from '../monitoring.js';
import { openStore } from '../store.js';

function fixture(t) {
  const store = openStore(':memory:');
  const calls = [];
  const env = {
    ALERT_ENV: 'dev',
    ALERT_ENVIRONMENTS: 'dev',
    ALERT_ROUTES: '{"GET /stats":"weekly"}',
    SENTRY_SECRET: 'example',
    GRAFANA_SECRET: 'example',
  };
  const discord = {
    alert: async (title) => {
      calls.push(['thread', title]);
      return 'thread-id';
    },
    send: async (id, text) => calls.push(['reply', text]),
    page: async (text) => calls.push(['page', text]),
  };
  const alerts = createAlerts({
    env,
    store,
    discord,
    tasks: { receive: async (e) => calls.push(['request', e]) },
  });
  t.after(() => {
    alerts.server.close();
    store.close();
  });
  return { ...alerts, store, calls, env };
}

test('동시 수신과 재전송은 한 스레드로 묶고 P1 호출은 모델에 의존하지 않는다', async (t) => {
  const { receive, calls, store } = fixture(t);
  const event = { source: 'grafana', route: 'weekly', level: 'P1', id: 'one' };
  await Promise.all([...Array(10)].map((_, i) => receive({ ...event, id: String(i % 3) })));
  assert.deepEqual(
    calls.map(([kind]) => kind),
    ['page', 'thread', 'reply', 'request'],
  );
  await receive({ ...event, id: 'two', resolved: true });
  assert.ok(store.get('thread-id').incident.recovered);
});

test('Sentry와 Grafana 웹훅 서명, 오래된 알림, 원문 미노출', async (t) => {
  const { server, calls } = fixture(t);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const body = JSON.stringify({
    action: 'triggered',
    data: {
      event: {
        event_id: 'id',
        tags: { environment: 'dev', endpoint: 'GET /stats', http_status: '500' },
        body: 'private',
      },
    },
  });
  const sign = (s) => createHmac('sha256', 'example').update(s).digest('hex');
  async function post(path, headers) {
    return (await fetch(url + path, { method: 'POST', headers, body })).status;
  }
  assert.equal(await post('/sentry', {}), 401);
  assert.equal(
    await post('/grafana', {
      'x-grafana-timestamp': '1000000000',
      'x-grafana-alerting-signature': sign('1000000000:' + body),
    }),
    401,
  );
  assert.equal(
    await post('/sentry', { 'sentry-hook-resource': 'event_alert', 'sentry-hook-signature': sign(body) }),
    202,
  );
  assert.equal(calls[0][0], 'thread');
  assert.ok(!JSON.stringify(calls).includes('private'));
});

test('Loki의 같은 환경·라우트·trace만 근거로 허용하고 예외 메시지를 제거한다', async (t) => {
  const trace = 'a'.repeat(32),
    sha = 'b'.repeat(40);
  const log = {
    status: 500,
    route: 'weekly',
    trace_id: trace,
    stacktrace: 'private at com.safori.Test.run(Test.java:1)',
  };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      data: {
        result: [
          {
            stream: { deployment_environment: 'dev', service_version: sha },
            values: [[0, JSON.stringify(log)]],
          },
        ],
      },
    }),
  );
  const env = { ALERT_ENV: 'dev', LOKI_URL: 'https://example.org', LOKI_SELECTOR: '{}' };
  const found = await evidence({ trace, route: 'weekly' }, env);
  assert.equal(found.sha, sha);
  assert.ok(!JSON.stringify(found).includes('private'));
  assert.equal((await evidence({ trace, route: 'other' }, env)).sha, undefined);
});

test('외부 점검은 3회 실패 시 별도 호출, 20회 성공 후 복구를 통지한다', async () => {
  const { createProbe } = await import('../probe.js');
  let ok = false;
  const notifications = [];
  const check = createProbe(
    {
      PROBE_URL: 'probe',
      PAGE_WEBHOOK: 'page',
      PROBE_RECEIVER: 'bot',
      GRAFANA_SECRET: 'sample',
      ALERT_ENV: 'dev',
    },
    async (url, options) => {
      if (url === 'probe') return { ok };
      notifications.push([url, JSON.parse(options.body).alerts?.[0]?.status]);
      return { ok: true };
    },
  );
  await check();
  await check();
  assert.equal(notifications.length, 0);
  await check();
  await check();
  ok = true;
  for (let i = 0; i < 20; i++) await check();
  assert.deepEqual(notifications, [
    ['page', undefined],
    ['bot', 'firing'],
    ['bot', 'resolved'],
  ]);
});

test('Loki의 OTel 속성에서 동일 요청만 확인하고 배포 SHA가 없으면 중단한다', async (t) => {
  const trace = 'd'.repeat(32),
    sha = 'c'.repeat(40);
  const env = {
    ALERT_ENV: 'alpha',
    ALERT_ROUTES: '{"/weekly":"week"}',
    LOKI_TRACE_LABEL: 'true',
    LOKI_SELECTOR: '{service_name="server"}',
    LOKI_URL: 'https://test.invalid/query',
  };
  const stream = {
    trace_id: trace,
    deployment_environment: 'alpha',
    http_route: '/weekly',
    http_response_status_code: '500',
    exception_stacktrace: 'at com.safori.Ex.run(Ex.java:100)',
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(url.searchParams.get('query').includes(' | trace_id="'));
    return Response.json({ data: { result: [{ stream, values: [['1', 'private non-json']] }] } });
  });
  const event = { trace, route: 'week' };
  assert.equal((await evidence(event, env)).frame, undefined);
  stream.service_version = sha;
  assert.equal((await evidence(event, env)).frame, 'com.safori.Ex.run(Ex.java:100)');
  stream.trace_id = 'a'.repeat(32);
  assert.equal((await evidence(event, env)).frame, undefined);
});

test('Sentry Issue Alert의 원문, 프로젝트, 이벤트 종류를 검증하고 재전송은 무시한다', async (t) => {
  const { server, calls, env, store } = fixture(t);
  env.SENTRY_PROJECT_ID = '123';
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const summary = sentryReader({ ...env, ALERT_PORT: String(server.address().port) }, store);
  const trace = 'a'.repeat(32);
  const event = {
    event_id: 'example',
    project: 123,
    environment: 'dev',
    tags: [
      ['endpoint', 'GET /stats'],
      ['http_status', '502'],
    ],
    contexts: { trace: { trace_id: trace } },
  };
  async function send({ project = 123, action = 'triggered', resource = 'event_alert', extra = '' } = {}) {
    const body = JSON.stringify({ action, data: { event: { ...event, project } } });
    const signature = createHmac('sha256', env.SENTRY_SECRET).update(body).digest('hex');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/sentry', {
      method: 'POST',
      body: body + extra,
      headers: { 'sentry-hook-resource': resource, 'sentry-hook-signature': signature },
    });
    return response.status;
  }
  assert.equal(await send({ extra: ' ' }), 401);
  assert.equal(await send({ project: 999 }), 204);
  assert.equal(await send({ project: null }), 204);
  assert.equal(await send({ resource: 'issue' }), 204);
  assert.equal(await send({ action: 'resolved' }), 204);
  assert.equal(calls.length, 0);
  assert.match(await summary(), /기록된 알림 0건/);
  assert.equal(await send(), 202);
  assert.equal(await send(), 202);
  assert.deepEqual(
    calls.map(([kind]) => kind),
    ['thread', 'request'],
  );
  assert.equal(store.get('thread-id').incident.evidence.level, 'WATCH');
  const result = await summary();
  assert.match(result, /24시간.*알림 1건/);
  assert.doesNotMatch(result, /example|GET |123|a{32}/);
});

test('조회 토큰이 없는 Sentry는 외부 요청 없이 최근 하루의 봇 수집 건수와 수신 설정을 구분한다', async (t) => {
  const { env, store } = fixture(t);
  const requests = t.mock.method(globalThis, 'fetch', () => assert.fail('외부 요청'));
  assert.match(await sentryReader(env, store)(), /웹훅 수신이 꺼져/);
  const summary = sentryReader({ ...env, ALERT_PORT: '8000' }, store);
  t.mock.timers.enable({ apis: ['Date'], now: 1760000000000 });
  store.seen('alert:sentry:past:false');
  t.mock.timers.tick(86400001);
  store.seen('alert:grafana:current:false');
  store.seen('discord:alert:sentry:unrelated:false');
  store.seen('alert:sentry:failed:false');
  store.forget('alert:sentry:failed:false');
  assert.match(await summary(), /알림 0건\n기록이 없어 실제 오류 여부는 알 수 없습니다/);
  store.seen('alert:sentry:current:false');
  assert.match(await summary(), /알림 1건/);
  assert.equal(requests.mock.callCount(), 0);
});

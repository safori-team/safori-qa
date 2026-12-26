import test from 'node:test';
import assert from 'node:assert/strict';
import { httpMetricsReader, httpMinutes, httpRequest, httpSummary } from '../tempo.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';

const env = {
  GRAFANA_URL: 'https://example.grafana.net/dashboard',
  GRAFANA_READ_TOKEN: 'fake-token',
  MONITOR_SERVICE: 'example-service',
  ALERT_ENV: 'alpha',
  ALERT_ENVIRONMENTS: 'alpha,dev',
};
const complete = { totalJobs: 10, completedJobs: 10 };
const frame = (code, count, old = false) => ({
  labels: [
    {
      key: 'span.http.response.status_code',
      value: old ? { stringValue: 'nil' } : { intValue: String(code) },
    },
    { key: 'span.http.status_code', value: old ? { stringValue: String(code) } : { stringValue: 'nil' } },
  ],
  samples: [{ timestampMs: 1 }, { timestampMs: 2, value: count }],
  exemplars: [{ traceID: 'hidden' }],
});
const success = { metrics: complete, series: [frame(200, 95), frame(401, 5, true)] };
const stop = () => new AbortController().signal;
const summary = (series, extra = {}) =>
  httpSummary({ series, metrics: complete, ...extra }, 'alpha', 1440, 1700000000);

test('실제 Tempo의 빈 시간대와 구형·신형 상태 필드를 구분하고 4xx를 서버 오류에 포함하지 않는다', () => {
  const text = summary(success.series);
  assert.match(text, /최근 24시간/);
  assert.match(text, /100건 · 5xx 0건 \(0\.00%\)/);
  assert.match(text, /200 95건 · 401 5건/);
  assert.doesNotMatch(text, /hidden|traceID|nil|undefined/);
});

test('같은 요청의 두 상태 코드가 일치하면 한 번만 합산하고 미확인·상충 코드는 비율에서 제외한다', () => {
  const duplicate = frame(502, 2);
  duplicate.labels[1].value = { stringValue: '502' };
  const conflict = frame(200, 4);
  conflict.labels[1].value = { intValue: '500' };
  const text = summary([
    frame(200, 84),
    frame(401, 9, true),
    frame(500, 5),
    duplicate,
    conflict,
    frame(700, 10),
    frame('invalid', 6),
  ]);
  assert.match(text, /100건 · 5xx 7건 \(7\.00%\)/);
  assert.match(text, /200 84건 · 401 9건 · 500 5건 · 502 2건/);
  assert.match(text, /미확인 20건 제외/);
  assert.doesNotMatch(text, /invalid|700/);
  assert.match(summary([frame(200, 80000), frame(503, 1)]), /0\.01% 미만/);
});

test('빈 목록과 부분 결과를 5xx 0%로 단정하지 않고 잘못된 데이터는 거절한다', () => {
  for (const data of [
    { series: [] },
    { series: [frame('nil', 10)] },
    { series: success.series, metrics: { totalJobs: 10, completedJobs: 7 } },
    { series: success.series, status: 'PARTIAL', message: 'raw secret' },
  ]) {
    const text = summary(data.series, data);
    assert.match(text, /비율을 계산할 수 없습니다/);
    assert.doesNotMatch(text, /%|raw secret/);
  }
  for (const number of [-1, 1.25, null, 'foo', Infinity]) assert.throws(() => summary([frame(200, number)]));
  assert.throws(() => httpSummary({}, 'alpha', 1440, 123));
});

test('상태 코드가 많아도 집계를 생략하지 않고 Discord 메시지 길이를 지킨다', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const sent = [];
  const data = Array.from({ length: 500 }, (_, i) => frame(i + 100, 1));
  const tasks = createTasks({
    store: db,
    discord: { send: (_, msg) => sent.push(msg) },
    readHttp: async () => summary(data),
  });
  await tasks.receive({
    id: 'many',
    actor: 'guest',
    memberOnly: true,
    mentioned: true,
    thread: 'thread',
    text: '5xx 비율 조회',
  });
  assert.ok(sent.length > 1 && sent.every((s) => s.length <= 1900));
  assert.equal(sent.join('\n'), summary(data));
  assert.match(sent[0], /5xx 100건 \(20\.00%\)/);
  assert.match(sent.at(-1), /599 1건/);
});

test('요청 시간만 반영하고 서버의 Grafana, 서비스, 환경과 허용 집계식으로 제한한다', async (t) => {
  const hits = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (raw, options) => {
    const url = new URL(raw);
    hits.push(url);
    assert.equal(url.origin, 'https://example.grafana.net');
    assert.equal(options.headers.authorization, 'Bearer fake-token');
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/api/datasources')
      return Response.json([
        { type: 'loki', uid: 'logs' },
        { type: 'tempo', uid: 'test' },
        { type: 'tempo', uid: 'bad/path' },
      ]);
    assert.equal(url.pathname, '/api/datasources/proxy/uid/test/api/metrics/query_range');
    assert.match(
      url.searchParams.get('q'),
      /resource.service.name="example-service".*deployment.environment="alpha".*span:kind=server.*count_over_time/,
    );
    assert.equal(url.searchParams.get('exemplars'), '0');
    return Response.json(success);
  });
  const reader = httpMetricsReader(env);
  const report = await reader(stop());
  assert.match(report, /100건/);
  assert.equal(hits[1].searchParams.get('end') - hits[1].searchParams.get('start'), 86400);
  assert.equal(await reader(stop()), report);
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(await reader(stop(), 5), /최근 5분/);
  assert.equal(hits[3].searchParams.get('end') - hits[3].searchParams.get('start'), 300);
  assert.equal(hits[3].searchParams.get('step'), '60s');
  assert.match(await reader(stop(), 1441), /기간/);
  assert.equal(fetch.mock.callCount(), 4);
});

test('데이터 소스가 모호하면 쿼리를 보내지 않고 명시된 UID만 사용한다', async (t) => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const { pathname } = new URL(raw);
    paths.push(pathname);
    if (pathname === '/api/datasources')
      return Response.json([
        { type: 'tempo', uid: 'one' },
        { type: 'tempo', uid: 'two' },
      ]);
    return Response.json(success);
  });
  assert.match(await httpMetricsReader(env)(stop()), /하나로/);
  assert.deepEqual(paths, ['/api/datasources']);
  assert.match(await httpMetricsReader({ ...env, TEMPO_UID: 'two' })(stop()), /100건/);
  assert.match(paths.at(-1), /uid\/two\/api\/metrics/);
});

test('인증 오류와 응답 오류는 원문 없이 안내하고 설정 누락과 중단 시 요청을 보내지 않는다', async (t) => {
  const result = [403, 429, 500, 200];
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('private response', { status: result.shift() }),
  );
  for (const invalid of [
    { MONITOR_SERVICE: 'x"y' },
    { ALERT_ENVIRONMENTS: 'prod' },
    { GRAFANA_READ_TOKEN: '' },
  ]) {
    assert.match(await httpMetricsReader({ ...env, ...invalid })(stop()), /필요합니다/);
  }
  assert.throws(() => httpMetricsReader({ ...env, GRAFANA_URL: 'https://example.grafana.net.invalid' }));
  await assert.rejects(httpMetricsReader(env)(AbortSignal.abort()));
  assert.equal(fetch.mock.callCount(), 0);
  for (const expected of [/권한.*403/, /429/, /500/, /응답을 확인/]) {
    const value = await httpMetricsReader(env)(stop());
    assert.match(value, expected);
    assert.doesNotMatch(value, /private response|fake-token/);
  }
});

test('명시한 시간과 HTTP 지표를 인식하고 다른 서비스 조회나 조작 요청을 가로채지 않는다', () => {
  for (const input of [
    '최근 24시간 실제 HTTP 오류 확인해 줘',
    'Grafana 상태 코드별 건수와 5xx 비율',
    '5xx 오류율이 얼마야?',
    'HTTP 응답코드 분포 보여줘',
    '최근 1시간 서버 오류 확인',
    '상태 코드별 건수와 5xx 비율 조회',
    '최근 5xx 비율이 뭐야?',
    '401 오류 몇 건이야?',
  ])
    assert.equal(httpRequest(input), true, input);
  for (const input of [
    'Sentry 5xx 오류 확인',
    'Cloudflare 5xx 비율 알려줘',
    'Grafana 알림 요약',
    'HTTP 상태 코드 조회하지 마',
    '5xx가 무슨 뜻이야?',
    'HTTP 401이 뭐야?',
    '통계 코드 확인해 줘',
    'PR #500 확인해 줘',
    '100개 테스트 확인',
    'http://example.com/500 확인',
  ])
    assert.equal(httpRequest(input), false, input);
  for (const [text, value] of [
    ['최근 1시간', 60],
    ['지난 30분', 30],
    ['최근 하루', 1440],
    ['5xx 비율', 1440],
    ['이틀 전이 아니라 3일', 0],
    ['최근 25시간', 0],
    ['어제', 0],
    ['0분', 0],
    ['1시간 30분', 0],
    ['-2시간', 0],
    ['7일', 0],
    ['지난 5분', 5],
    ['최근 500 분석', 1440],
  ])
    assert.equal(httpMinutes(text), value);
});

test('일반 멤버의 HTTP 조회는 스레드 이력, 모델, 저장소와 분리하고 복합 조회는 길이에 맞춰 나눈다', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const sent = [],
    calls = [];
  const readers = (name) => async (_, mins) => {
    calls.push([name, mins]);
    return name + 'a'.repeat(700);
  };
  const tasks = createTasks({
    store: db,
    discord: {
      start: async (id) => 'new-' + id,
      send: (id, s) => {
        assert.equal(id, sent.length === 1 ? 'new-2' : 'thread');
        sent.push(s);
      },
      replyRoot: () => assert.fail('채널 본문으로 응답'),
    },
    readSentry: readers('sentry'),
    readGrafana: readers('grafana'),
    readHttp: readers('tempo'),
    work: () => assert.fail('불필요한 모델 호출'),
    repositories: { select: () => assert.fail('불필요한 GitHub 호출') },
  });
  let id = 0;
  const send = (text, extra) =>
    tasks.receive({
      id: String(++id),
      actor: 'guest',
      memberOnly: true,
      mentioned: true,
      thread: 'thread',
      text,
      ...extra,
    });
  await send('최근 24시간 실제 HTTP 오류 확인해 줘');
  await send('최근 1시간 동안 Grafana 상태 코드별 건수랑 5xx 비율 알려 줘', { thread: null });
  await send('Grafana 활성 알림과 Sentry 오류, HTTP 상태 코드별 건수 확인해 줘');
  assert.deepEqual(calls, [
    ['tempo', 1440],
    ['tempo', 60],
    ['grafana', undefined],
    ['sentry', undefined],
    ['tempo', 1440],
  ]);
  assert.equal(sent.length, 5);
  assert.ok(sent.every((s) => s.length <= 1900));
  assert.equal(db.get('thread'), null);
  await send('HTTP 상태 코드별 비율 확인하는 소스 코드를 수정해 줘');
  assert.match(sent.at(-1), /등록된 사용자/);
  assert.equal(calls.length, 5);
  await send('HTTP 5xx 비율 확인해 줘', { memberOnly: false });
  assert.equal(calls.length, 6);
  assert.equal(db.get('thread'), null);
});

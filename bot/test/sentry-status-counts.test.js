import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monitoring, sentryReader, sentryStatuses } from '../monitoring.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';

const env = {
  ALERT_ENVIRONMENTS: 'alpha,user-dev',
  ALERT_ROUTES: JSON.stringify({ 'POST /login': 'login', 'GET /profile': 'profile' }),
  SENTRY_READ_TOKEN: 'secret',
  SENTRY_ORG: 'org',
  SENTRY_PROJECT: 'app',
};
function row(eventID, http_status, patch = {}) {
  const tags = { environment: 'alpha', endpoint: 'POST /login', http_status, ...patch };
  return { eventID, message: 'private', tags: Object.entries(tags).map(([key, value]) => ({ key, value })) };
}
function fixture(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const urls = [],
    sent = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(new URL(url));
    return Response.json([
      row('unique1', '400'),
      row('unique1', '400'),
      row('unique2', 400, { endpoint: 'GET /profile', environment: 'user-dev' }),
      row('unique3', '403'),
      row('unique4', '500'),
      row('unique5', 'network_error'),
      row('private1', '400', { environment: 'prod' }),
      row('private2', '400', { endpoint: 'GET /unmapped' }),
      row('private3', '400', { environment: 'prod', env: 'alpha' }),
      row('private4', '400', { endpoint: '__proto__' }),
      row('private5', '400x'),
    ]);
  });
  const app = createTasks({
    store,
    readSentry: sentryReader(env),
    discord: { send: (_, text) => sent.push(text) },
    models: { select: () => assert.fail('모델 불필요') },
    work: () => assert.fail('소스 조회 불필요'),
  });
  let id = 0;
  return {
    urls,
    sent,
    send: async (text, memberOnly = true) => {
      await app.receive({ id: String(++id), thread: 't', actor: 'actor', text, mentioned: true, memberOnly });
      return sent.at(-1);
    },
  };
}

test('일반 작업 채널의 명시 상태는 환경, 경로, 이벤트 중복을 검사하고 재조회해도 필터가 유지된다', async (t) => {
  const f = fixture(t);
  const result = await f.send('최근 Sentry 400 오류 몇 건?', false);
  assert.match(result, /최근 5분.*100건/);
  assert.match(result, /HTTP 400 2건/);
  assert.match(result, /HTTP 400 · login · 1건/);
  assert.match(result, /HTTP 400 · profile · 1건/);
  assert.equal(await f.send('다시 확인해줘', false), result);
  assert.match(await f.send('센트리 4xx 통계'), /HTTP 4xx 3건/);
  assert.match(await f.send('Sentry 4XX 건수 알려줘'), /HTTP 4xx 3건/);
  assert.match(await f.send('Sentry에서 HTTP 상태 코드 404 몇 건?'), /HTTP 404 0건/);
  assert.match(await f.send('Sentry 400 코드 및 500 오류 몇 건'), /HTTP 400 2건, HTTP 500 1건/);
  assert.match(await f.send('Sentry 5xx 통계'), /HTTP 5xx 1건/);
  assert.doesNotMatch(f.sent.join(' '), /unique|private|secret|prod|unmapped|POST |GET |네트워크/);
  assert.equal(f.urls.length, 7);
  for (const url of f.urls) {
    assert.equal(url.host, 'sentry.io');
    assert.deepEqual(url.searchParams.getAll('environment'), ['alpha', 'user-dev']);
  }
});

test('기본 조회와 자동 폴러는 5xx와 네트워크 이벤트만 취급한다', async (t) => {
  const f = fixture(t);
  assert.match(await f.send('Sentry 오류 확인해 줘'), /HTTP 5xx 1건, 네트워크 오류 1건/);
  const alerts = [];
  await monitoring(env, (alert) => alerts.push(alert))();
  assert.deepEqual(
    alerts.map((a) => a.id),
    ['sentry:unique4:false', 'sentry:unique5:false'],
  );
  const noToken = sentryReader({ SENTRY_SECRET: 'test', ALERT_PORT: '1' }, { sentryCount: () => 12 });
  assert.match(await noToken(undefined, ['400']), /웹훅 수신 기록으로는.*확인할 수 없습니다/);
});

test('이슈 URL, PR 번호, 오류 코드 4053, 수량과 기간은 HTTP 상태로 사용하지 않는다', () => {
  assert.deepEqual(
    sentryStatuses('Sentry https://example.test/404 PR #412 4053 400분 500개 400건 401번 PR'),
    [],
  );
  assert.deepEqual(sentryStatuses('Sentry 4XX, 400, 4xx, 501 오류 몇 건?'), ['4xx', '400', '501']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { sentryEvidence, recentEvidenceText, evidenceText } from '../sentry-query.js';

const now = Date.parse('2026-12-23T23:05:00Z');
const environment = 'user-testflight-alpha';
const release = (version) => ({ key: 'release', value: 'private@' + version + '+789' });
function event(n, minutes, patch = {}) {
  return {
    groupID: '123',
    projectID: '42',
    eventID: n.toString(16).padStart(32, '0'),
    dateCreated: new Date(now - minutes * 60000).toISOString(),
    user: { id: 'private-user', email: 'private@example.org' },
    tags: [{ key: 'environment', value: environment }, release('1.0.0')],
    message: 'private',
    ...patch,
  };
}
function fixture(t, rows, { link, latest = event(1, 15), status = 200 } = {}) {
  const urls = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, { redirect }) => {
    const u = new URL(url);
    urls.push(u);
    assert.equal(redirect, 'error');
    if (u.pathname.endsWith('/123/'))
      return Response.json({
        id: 123,
        status: 'unresolved',
        project: { id: 42, slug: 'app' },
        count: '87',
        userCount: 50,
      });
    if (u.pathname.endsWith('/events/latest/'))
      return Response.json({
        ...latest,
        contexts: { api: { method: 'POST', url: '/v1/api/auth/sign-in', status: 400, responseCode: 4052 } },
      });
    if (u.pathname.endsWith('/events/') && typeof rows === 'function') return rows(u);
    if (u.pathname.endsWith('/events/'))
      return Response.json(rows, { status, headers: link ? { link } : {} });
    throw Error('unexpected');
  });
  return {
    urls,
    read: (options) =>
      sentryEvidence(
        { SENTRY_ORG: 'org', SENTRY_READ_TOKEN: 'fake' },
        { app: 'org/Front' },
        '123',
        { environment, status: 400 },
        AbortSignal.timeout(3000),
        options,
      ),
  };
}

test('기존 조회는 추가 요청 없이 동작하고 최근 통계는 같은 이슈·환경·기간만 조회한다', async (t) => {
  const f = fixture(t, [
    event(1, 15),
    event(2, 60),
    event(3, 61, { tags: [{ key: 'environment', value: environment }, release('2.0.0')], user: { id: 2 } }),
    event(4, 1440, {
      user: null,
      tags: [{ key: 'environment', value: environment }, release('private-data')],
    }),
  ]);
  const simple = await f.read();
  assert.equal(f.urls.length, 2);
  assert.deepEqual(simple.stats, { count: 87, userCount: 50 });
  assert.equal(recentEvidenceText(simple.stats), '');
  const result = await f.read({ recent: true });
  const u = f.urls.at(-1);
  assert.equal(u.origin + u.pathname, 'https://sentry.io/api/0/organizations/org/issues/123/events/');
  assert.deepEqual(Object.fromEntries(u.searchParams), {
    environment,
    start: '2026-12-22T23:05:00.000Z',
    end: '2026-12-23T23:05:00.000Z',
    per_page: '100',
  });
  assert.deepEqual(result.stats.recent, {
    start: '2026-12-22T23:05:00.000Z',
    end: '2026-12-23T23:05:00.000Z',
    count: 4,
    hourCount: 2,
    userCount: 2,
    missingUsers: 1,
    partial: false,
    versions: [
      { version: '1.0.0', count: 2 },
      { version: '2.0.0', count: 1 },
    ],
    missingVersions: 1,
  });
  const summary = recentEvidenceText(result.stats);
  assert.equal(summary.split('\n').length, 2);
  assert.match(summary, /24시간.*2026-12-24 08:05 KST.*4건.*1시간 2건.*ID 2개.*없는 이벤트 1건/);
  assert.match(summary, /1\.0\.0 2건.*2\.0\.0 1건.*미확인 1건/);
  assert.ok(evidenceText(result).includes(summary));
  assert.doesNotMatch(JSON.stringify(result.stats) + summary, /private|example|000000000000|789|fake/);
});

test('다른 환경·프로젝트·이슈와 중복, 시각 미확인, 범위 밖 이벤트를 제외하고 부분 표본으로 표시한다', async (t) => {
  const f = fixture(t, [
    event(1, 15, { user: null }),
    event(1, 15),
    event(2, 30, { groupID: '321' }),
    event(3, 30, { projectID: '24' }),
    event(4, 30, { tags: [{ key: 'environment', value: 'prod' }] }),
    event(5, 30, {
      tags: [
        { key: 'environment', value: environment },
        { key: 'environment', value: 'prod' },
      ],
    }),
    event(6, 30, { dateCreated: 'invalid' }),
    event(7, 30, { eventID: null }),
    event(8, 1441),
    event(9, -1),
    null,
  ]);
  const result = await f.read({ recent: true });
  assert.equal(result.stats.recent.count, 1);
  assert.equal(result.stats.recent.userCount, null);
  assert.match(recentEvidenceText(result.stats), /부분 표본 1건.*사용자 수 미확인/);
});

test('추가 페이지가 있으면 표본만 보고하고 응답의 페이지 URL을 호출하지 않는다', async (t) => {
  const f = fixture(
    t,
    Array.from({ length: 6 }, (_, i) =>
      event(i + 1, 15, {
        release: { version: '2.0.' + i },
        tags: [{ key: 'environment', value: environment }],
      }),
    ),
    { link: '<https://untrusted.invalid/>; rel="next"; results="true"' },
  );
  const result = await f.read({ recent: true });
  assert.equal(result.stats.recent.partial, true);
  assert.match(recentEvidenceText(result.stats), /기타 2건/);
  assert.equal(f.urls.length, 3);
});

test('최근 목록 권한 오류가 최신 이벤트의 분석을 막거나 사용자 정보 원문을 노출하지 않는다', async (t) => {
  const f = fixture(t, { detail: 'private' }, { status: 403 });
  const result = await f.read({ recent: true });
  assert.equal(result.details.code, '4052');
  assert.match(evidenceText(result), /24시간.*조회 실패.*403/);
  assert.doesNotMatch(evidenceText(result), /private|조회분 0건/);
});

test('최신 발생이 조회 기간 안인데 목록이 비면 실제 0건이라고 단정하지 않는다', async (t) => {
  const f = fixture(t, []);
  const result = await f.read({ recent: true });
  assert.match(recentEvidenceText(result.stats), /조회 실패/);
});

test('마지막 발생이 전날 이전이고 조회 결과가 비면 복구 판정을 유보한다', async (t) => {
  const f = fixture(t, [], { latest: event(1, 1441) });
  const result = await f.read({ recent: true });
  assert.match(recentEvidenceText(result.stats), /0건.*복구 여부 미확인/);
});

test('최근 이벤트가 없으면 마지막 발생 시점을 포함하는 24시간만 별도로 조회하고 분포를 구분한다', async (t) => {
  const age = 3 * 1440;
  const latest = event(1, age, { dateCreated: '2026-12-20T23:05:00.578123Z' });
  const rows = [
    latest,
    event(2, age + 55, {
      user: { id: 'private-two' },
      tags: [{ key: 'environment', value: environment }, release('1.0.1')],
    }),
    event(3, age + 61, { user: null, tags: [{ key: 'environment', value: environment }] }),
    event(4, age + 1441),
    event(5, age + 126, { tags: [{ key: 'environment', value: 'production' }] }),
  ];
  const f = fixture(t, (url) => Response.json(Date.parse(url.searchParams.get('end')) === now ? [] : rows), {
    latest,
  });
  const result = await f.read({ recent: true, incidentWindow: true });
  assert.equal(f.urls.length, 4);
  const query = f.urls.at(-1);
  assert.equal(query.pathname, f.urls.at(-2).pathname);
  assert.deepEqual(Object.fromEntries(query.searchParams), {
    environment,
    start: '2026-12-19T23:05:01.000Z',
    end: '2026-12-20T23:05:01.000Z',
    per_page: '100',
  });
  assert.equal(result.stats.count, 87);
  assert.equal(result.stats.recent.count, 0);
  assert.equal(result.stats.incidentWindow.count, 3);
  assert.equal(result.stats.incidentWindow.hourCount, 2);
  assert.equal(result.stats.incidentWindow.partial, true);
  assert.equal(result.stats.incidentWindow.userCount, 2);
  const summary = recentEvidenceText(result.stats);
  assert.equal(summary.split('\n').length, 3);
  assert.match(
    summary,
    /최근 24시간.*0건.*복구 여부 미확인.*\n마지막 발생 포함 직전 24시간.*2026-12-21 08:05 KST.*부분 표본 3건.*1시간 2건.*ID 2개.*없는 이벤트 1건/,
  );
  assert.match(summary, /앱 버전별.*1\.0\.0 1건.*1\.0\.1 1건.*미확인 1건/);
  assert.doesNotMatch(JSON.stringify(result.stats) + summary, /private|production|example/);
});

test('옵션 하나만 켜거나 최신 이벤트가 14일 이전이면 과거 표본을 추가 조회하지 않는다', async (t) => {
  const f = fixture(t, [], { latest: event(1, 3 * 1440) });
  assert.equal((await f.read({ incidentWindow: true })).stats.incidentWindow, undefined);
  assert.equal(f.urls.length, 2);
  assert.equal((await f.read({ recent: true })).stats.incidentWindow, undefined);
  assert.equal(f.urls.length, 5);
  const old = fixture(t, [], { latest: event(1, 14 * 1440 + 1) });
  assert.equal((await old.read({ recent: true, incidentWindow: true })).stats.incidentWindow, undefined);
  assert.equal(old.urls.length, 3);
});

test('발생 당시 재조회 실패가 최근 0건과 최신 이벤트를 덮어쓰지 않는다', async (t) => {
  const f = fixture(
    t,
    (url) =>
      Date.parse(url.searchParams.get('end')) === now
        ? Response.json([])
        : Response.json('private', { status: 403 }),
    { latest: event(1, 14 * 1440) },
  );
  const result = await f.read({ recent: true, incidentWindow: true });
  assert.equal(result.details.code, '4052');
  assert.equal(result.stats.recent.count, 0);
  assert.equal(result.stats.incidentWindow.count, undefined);
  assert.match(recentEvidenceText(result.stats), /최근 24시간.*0건.*\n마지막 발생.*조회 실패.*403/);
});

test('현재 구간에 발생이 있거나 최근 목록 검증 실패 시 과거를 조회하지 않는다', async (t) => {
  for (const rows of [[event(1, 15)], []]) {
    const f = fixture(t, rows);
    const result = await f.read({ recent: true, incidentWindow: true });
    assert.equal(result.stats.incidentWindow, undefined);
    assert.equal(f.urls.length, 3);
  }
});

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
        contexts: latest.contexts ?? {
          api: { method: 'POST', url: '/v1/api/auth/sign-in', status: 400, responseCode: 4052 },
        },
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
    tenMinuteCount: 1,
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

const matchOptions = { recent: true, incidentWindow: true, matchEvents: true };
function detailed(row, api = {}) {
  return {
    ...row,
    contexts: {
      api: {
        method: 'POST',
        url: 'https://private.invalid/v1/api/auth/sign-in?user=private',
        status: 400,
        responseBody: { code: 4052, message: 'private' },
        requestBody: { password: 'private' },
        ...api,
      },
    },
  };
}

test('로그인 외의 이슈는 상세 목록을 요청하지 않는다', async (t) => {
  const row = event(1, 15);
  const f = fixture(t, [row], { latest: detailed(row, { url: '/v1/api/auth/sign-up' }) });
  const result = await f.read(matchOptions);
  assert.equal(f.urls.length, 3);
  assert.equal(result.stats.recent.eventMatches, undefined);
  assert.equal(result.loginProof, undefined);
});

test('최신 로그인 증거는 원문 없이 전달하고 상세 응답이 비면 일치 0건으로 단정하지 않는다', async (t) => {
  const row = event(1, 15);
  const latest = detailed(row, {
    url: '/v1/api/auth/sign-in',
    baseURL: 'https://alpha-api.safori.cloud',
    requestBody: { username: 'private', password: 'private' },
  });
  const f = fixture(t, (url) => Response.json(url.searchParams.has('full') ? [] : [row]), { latest });
  const result = await f.read(matchOptions);
  assert.deepEqual(result.loginProof, { bothFields: true, alpha: true });
  assert.match(recentEvidenceText(result.stats), /일치 여부 미확인.*부분 표본/);
  assert.doesNotMatch(JSON.stringify(result) + evidenceText(result), /private|username|password|일치 0건/);
});

test('마지막 발생 포함 24시간의 이슈 7건을 각각 상세 대조하고 이슈 누적·최근과 구분한다', async (t) => {
  const rows = Array.from({ length: 7 }, (_, i) => event(i + 1, 3 * 1440 + i));
  const f = fixture(
    t,
    (url) => {
      if (Date.parse(url.searchParams.get('end')) === now) return Response.json([]);
      return Response.json(
        url.searchParams.has('full')
          ? rows.map((row) => detailed({ ...row, projectID: undefined })).reverse()
          : rows,
      );
    },
    { latest: rows[0] },
  );
  const result = await f.read(matchOptions);
  assert.equal(f.urls.length, 5);
  const url = f.urls.at(-1);
  assert.equal(url.pathname, f.urls.at(-2).pathname);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    ...Object.fromEntries(f.urls.at(-2).searchParams),
    full: 'true',
    per_page: '10',
  });
  assert.equal(result.stats.recent.eventMatches, undefined);
  assert.deepEqual(result.stats.incidentWindow.eventMatches, {
    method: 'POST',
    path: '/v1/api/auth/sign-in',
    status: '400',
    code: '4052',
    matched: 7,
    mismatched: 0,
    unknown: 0,
    partial: false,
  });
  const text = evidenceText(result);
  assert.match(text, /이슈 통계 · 87건/);
  assert.match(text, /최근 24시간.*0건/);
  assert.match(text, /POST \/v1\/api\/auth\/sign-in.*HTTP 400.*코드 4052.*이슈 7건 중 일치 7건/);
  assert.doesNotMatch(JSON.stringify(result) + text, /private|example|000000000000|password|fake/);
});

test('코드·메서드·경로·상태가 모두 일치해야 하고 누락·상충을 최신 이벤트로 채우지 않는다', async (t) => {
  const rows = Array.from({ length: 9 }, (_, i) => event(i + 1, 15 + i));
  const details = [
    detailed(rows[0], { responseCode: '4052', responseBody: undefined }),
    detailed(rows[1], { responseBody: { code: '4053' } }),
    detailed(rows[2], { method: 'GET' }),
    detailed(rows[3], { url: '/auth/sign-in' }),
    detailed(rows[4], { status: 401 }),
    detailed(rows[5], { status: undefined }),
    detailed(rows[6], { responseBody: undefined }),
    detailed(rows[7], { responseCode: 4053 }),
    detailed(rows[8], { method: undefined, url: undefined }),
  ];
  const f = fixture(t, (url) => Response.json(url.searchParams.has('full') ? details : rows));
  const { stats } = await f.read(matchOptions);
  assert.equal(f.urls.length, 4);
  assert.match(recentEvidenceText(stats), /이슈 9건 중 일치 1건.*불일치 4건.*미확인 4건.*부분 표본/);
});

test('상세 대조는 동일한 표본의 고유 이벤트만 사용하며 추가 페이지를 따라가지 않는다', async (t) => {
  const rows = Array.from({ length: 7 }, (_, i) => event(i + 1, 15 + i));
  const details = [
    rows[0],
    rows[1],
    rows[1],
    { ...rows[2], groupID: '124' },
    { ...rows[3], projectID: '99' },
    { ...rows[4], tags: [{ key: 'environment', value: 'prod' }] },
    event(6, 40),
    event(8, 21),
  ].map((row) => detailed(row));
  const f = fixture(t, (url) =>
    url.searchParams.has('full')
      ? Response.json(details, {
          headers: { link: '<https://untrusted.invalid/>; rel="next"; results="true"' },
        })
      : Response.json(rows),
  );
  const { stats } = await f.read(matchOptions);
  assert.equal(f.urls.length, 4);
  assert.match(recentEvidenceText(stats), /이슈 7건 중 일치 1건.*미확인 6건.*부분 표본/);
});

test('부분 표본 또는 10건을 넘는 이슈는 상세 조회하지 않고 사유를 밝힌다', async (t) => {
  const rows = Array.from({ length: 11 }, (_, i) => event(i + 1, 15 + i));
  for (const [sample, reason] of [
    [rows, /미집계.*10건/],
    [rows.slice(0, 2).concat(null), /미집계.*부분 표본/],
  ]) {
    const f = fixture(t, sample);
    const { stats } = await f.read(matchOptions);
    assert.equal(f.urls.length, 3);
    assert.match(recentEvidenceText(stats), reason);
  }
});

test('상세 조회 오류와 본문 크기 초과는 재시도 없이 오류를 표시하고 집계를 보존한다', async (t) => {
  for (const [response, reason] of [
    [Response.json('private', { status: 403 }), /403/],
    [Response.json('private', { status: 503 }), /연결/],
    [Response.json('private'.repeat(300000)), /2 MiB/],
    [Response.json({ private: 'private' }), /검증/],
  ]) {
    const f = fixture(t, (url) => (url.searchParams.has('full') ? response : Response.json([event(1, 15)])));
    const { stats } = await f.read(matchOptions);
    assert.equal(f.urls.length, 4);
    assert.equal(stats.recent.count, 1);
    assert.match(stats.recent.eventMatches.unavailable, reason);
    assert.match(recentEvidenceText(stats), /일치 건수 조회 실패/);
    assert.doesNotMatch(JSON.stringify(stats) + recentEvidenceText(stats), /private|일치 0건/);
  }
});

test('마지막 발생 전 10분의 경계와 중복 이벤트를 제외하고 OTA와 심각도를 확인한다', async (t) => {
  const latest = event(1, 15, {
    level: 'fatal',
    contexts: {
      api: { method: 'POST', url: '/auth/sign-in', status: 400, responseCode: 4052 },
      ota_updates: {
        channel: environment,
        is_embedded_launch: false,
        update_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        created_at: '2026-12-23T22:49:00Z',
      },
    },
  });
  const f = fixture(t, [latest, event(2, 24), event(2, 24), event(3, 25)], { latest });
  const result = await f.read({ recent: true });
  assert.equal(result.stats.recent.tenMinuteCount, 2);
  assert.equal(result.triage.fatal, true);
  assert.equal(result.triage.publishedAt, '2026-12-23T22:49:00.000Z');
});

test('동일 ID의 목록에서 소수 초가 잘려도 마지막 발생 전 10분을 집계한다', async (t) => {
  const latest = event(1, 15, { dateCreated: '2026-12-23T22:50:00.766000Z' });
  const f = fixture(t, [event(1, 15), event(2, 16), event(3, 17), event(4, 18), event(5, 25)], { latest });
  const { stats } = await f.read({ recent: true });
  assert.equal(stats.recent.tenMinuteCount, 4);
  assert.equal(stats.recent.partial, false);
});

test('ID가 같아도 초 단위 시각이 다르면 10분 집계를 보류한다', async (t) => {
  const f = fixture(t, [event(1, 16)]);
  const { stats } = await f.read({ recent: true });
  assert.equal(stats.recent.tenMinuteCount, undefined);
  assert.equal(stats.recent.partial, true);
});

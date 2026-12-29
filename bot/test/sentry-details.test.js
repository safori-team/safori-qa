import assert from 'node:assert/strict';
import test from 'node:test';
import { eventDetails, loginEvidence } from '../sentry-details.js';

const created = '2026-12-22T23:25:12.123456Z';

test('앱 API 오류의 응답 코드와 시간, 앱 릴리스를 복구하며 원문과 동적 경로는 버린다', () => {
  const event = {
    dateCreated: created,
    release: { version: 'com.private@1.17.5+999' },
    contexts: {
      api: {
        durationMs: 289.7,
        responseSchemaValid: false,
        responseCode: '4457',
        requestBody: { private: true },
        responseBody: { message: 'private' },
      },
    },
    entries: [
      {
        type: 'exception',
        data: {
          values: [
            {
              stacktrace: {
                frames: [
                  { filename: '/private/123456789.ts', inApp: true },
                  { filename: '/private/records.tsx?user=private', lineNo: 34, inApp: true },
                  { filename: '/private/sk-abcdefgprivate.js', inApp: true },
                  { filename: '/private/library.ts', inApp: false },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  const tags = {
    endpoint: 'PATCH /v1/api/admin/care-recipients/private/journals/345?token=private',
    http_status: '400',
  };
  const result = eventDetails(event, tags, { status: 400 });
  assert.deepEqual(result.details, {
    method: 'PATCH',
    path: '/v1/api/admin/care-recipients/:id/journals/:id',
    status: '400',
    code: '4457',
    durationMs: 290,
    responseSchemaValid: false,
    version: '1.17.5',
    build: '999',
    occurredAt: '2026-12-22T23:25:12.123Z',
    stack: [{ file: 'records.tsx', line: 34 }],
  });
  assert.deepEqual(result.locations, ['records.tsx']);
  assert.doesNotMatch(JSON.stringify(result), /private|123456789|345/);
});

test('일반 AxiosError는 같은 상태의 최근 HTTP 이력만 후보로 남기고 원인으로 단정하지 않는다', () => {
  const crumb = (url, status_code = 400, timestamp = created) => ({
    category: 'xhr',
    type: 'http',
    timestamp,
    data: { url, method: 'post', status_code, headers: { secret: 'private' } },
  });
  const event = {
    dateCreated: created,
    metadata: { type: 'AxiosError', value: 'Request failed with status code 400' },
    contexts: { api: { responseCode: 4053 } },
    entries: [
      {
        type: 'breadcrumbs',
        data: {
          values: [
            crumb('/v1/api/users/questions', 400, '2026-12-22T23:29:00Z'),
            crumb('/v1/api/users', 400, '2026-12-22T23:20:00Z'),
            crumb('/v1/api/users/voices', 500),
            crumb('/v1/api/chatbot/sessions/10001/extend'),
            crumb('/v1/api/chatbot/sessions/10002/extend'),
            crumb('https://private:private@private.local/v1/api/auth/sign-in?username=private#private'),
            { type: 'debug', data: { url: '/v1/api/tts', method: 'POST', status_code: 400 } },
          ],
        },
      },
    ],
  };
  const result = eventDetails(event, {}, { status: 400 });
  assert.equal(result.details.path, undefined);
  assert.equal(result.details.status, '400');
  assert.equal(result.login, false);
  assert.equal(result.mismatch, false);
  assert.deepEqual(result.details.httpCandidates, [
    { method: 'POST', path: '/v1/api/auth/sign-in', status: '400' },
    { method: 'POST', path: '/v1/api/chatbot/sessions/:id/extend', status: '400' },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|1000[12]|username/);
});

test('AxiosError의 상태가 카드와 다르면 잘못된 이벤트를 거부한다', () => {
  assert.throws(
    () =>
      eventDetails(
        {
          title: 'AxiosError: Request failed with status code 500',
        },
        {},
        { status: 400 },
      ),
    /evidence/,
  );
});

test('예외의 앱 표준 제목에서 API를 찾고, 요청 데이터는 영역별로 분리한다', () => {
  const result = eventDetails(
    {
      entries: [
        { type: 'exception', data: { values: [{ value: '[API] POST /v1/api/auth/sign-in → 400' }] } },
        { type: 'request', data: { url: 'https://private/admin', method: 'GET', data: 'private' } },
      ],
      contexts: { api: { responseCode: '4053' } },
    },
    {},
    { status: 400 },
  );
  assert.equal(result.details.source, 'api-title');
  assert.equal(result.mismatch, true);
  assert.doesNotMatch(JSON.stringify(result), /private|admin/);
});

test('Sentry request와 앱 schema의 경로에서 메서드와 정적 구간만 복구한다', () => {
  const request = {
    url: 'https://private/v1/api/users/voices/1234/analysis?private',
    method: 'get',
    cookies: 'private',
  };
  const result = eventDetails(
    { entries: [{ type: 'request', data: request }] },
    { release: 'xyz@3.0.0+45' },
    {},
  );
  assert.deepEqual(result.details, {
    method: 'GET',
    path: '/v1/api/users/voices/:id/analysis',
    source: 'request',
    stack: [],
    status: undefined,
    code: undefined,
    version: '3.0.0',
    build: '45',
  });
  const schema = eventDetails(
    {
      request,
      contexts: {
        schema: { method: 'PUT', url: '/v1/api/chatbot/messages/778/feedback', issues: ['private'] },
      },
    },
    {},
    {},
  );
  assert.equal(schema.details.source, 'api-schema');
  assert.equal(schema.details.path, '/v1/api/chatbot/messages/:id/feedback');
  assert.doesNotMatch(JSON.stringify(schema), /private|778/);
});

test('불완전한 메타데이터를 임의 조합하거나 자유 형식 원문에서 오류 코드를 만들지 않는다', () => {
  const result = eventDetails(
    {
      dateCreated: 'private',
      release: { version: 'private' },
      contexts: {
        api: {
          method: 'DELETE',
          durationMs: 'private',
          responseCode: 'private',
          responseSchemaValid: 'private',
        },
      },
      title: 'private POST /auth/sign-in 4053',
      entries: [
        null,
        { type: 'request', data: { url: '/auth/sign-in', method: 'POST' } },
        {
          type: 'exception',
          data: { values: [null, { stacktrace: { frames: [null, { filename: {}, inApp: true }] } }] },
        },
      ],
    },
    {},
    { status: 400 },
  );
  assert.equal(result.details.path, undefined);
  assert.equal(result.details.method, 'DELETE');
  assert.equal(result.details.code, undefined);
  assert.equal(result.login, false);
  assert.doesNotMatch(JSON.stringify(result), /private|4053/);
});

test('앱 태그와 응답 코드 또는 경로가 충돌하면 로그인 실패로 확정하지 않는다', () => {
  const tags = { endpoint: 'POST /v1/api/auth/sign-in', http_status: '400' };
  for (const api of [
    { method: 'GET' },
    { url: '/v1/api/users' },
    { status: 200 },
    { responseBody: { code: 4052 } },
    { title: '[API] POST /v1/api/users → 400' },
  ]) {
    assert.throws(
      () => eventDetails({ contexts: { api: { responseCode: 4053, ...api } } }, tags, { status: 400 }),
      /evidence/,
    );
  }
});

test('서버 응답 컨텍스트는 상태만 관측하고 쿠키와 본문은 무시한다', () => {
  const result = eventDetails(
    {
      request: { method: 'GET', url: '/v1/api/operator/organizations/secret' },
      contexts: { response: { status_code: 404, cookies: 'secret', data: 'secret' } },
    },
    {},
    {},
  );
  assert.equal(result.details.status, '404');
  assert.equal(result.details.path, '/v1/api/operator/organizations/:id');
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

const login = { method: 'POST', path: '/v1/api/auth/sign-in', status: '400', code: '4052' };
const alpha = 'https://alpha-api.safori.cloud';
const unlinked = { commitCount: 0, lastCommit: null, deployCount: 0 };

test('로그인 증거에는 요청 필드의 존재만 남기고 값·심볼·원문은 읽거나 반환하지 않는다', () => {
  let reads = 0;
  const requestBody = { [Symbol('private')]: 'private' };
  for (const field of ['username', 'password', 'token']) {
    Object.defineProperty(requestBody, field, {
      enumerable: true,
      get() {
        reads++;
        throw new Error('private');
      },
    });
  }
  const api = { requestBody, url: login.path + '?token=private', baseURL: alpha, responseBody: 'private' };
  const event = { contexts: { api }, release: { ...unlinked, version: 'private' }, user: 'private' };
  const proof = loginEvidence(event, login);
  assert.equal(reads, 0);
  assert.deepEqual(proof, { bothFields: true, alpha: true, noReleaseLink: true });
  assert.deepEqual(Reflect.ownKeys(proof).sort(), ['alpha', 'bothFields', 'noReleaseLink']);
  assert.doesNotMatch(JSON.stringify(proof), /private|username|password|token|safori/i);
});

test('직접 기록된 필드가 일부 없는 경우와 요청 본문을 확인할 수 없는 경우를 구분한다', () => {
  const extract = (requestBody) => loginEvidence({ contexts: { api: { requestBody } } }, login);
  const inherited = Object.assign(Object.create({ password: 'private' }), { username: 'private' });
  for (const body of [{}, { password: 'private' }, inherited, { [Symbol('username')]: 'private' }])
    assert.deepEqual(extract(body), { bothFields: false });
  for (const body of [undefined, null, [], '{"username":"private","password":"private"}'])
    assert.equal(extract(body), undefined);
});

test('로그인 API 주소와 기준 호스트가 함께 일치할 때만 alpha로 확인한다', () => {
  const extract = (baseURL, url) => loginEvidence({ contexts: { api: { baseURL, url } } }, login);
  assert.deepEqual(extract(alpha + '/', alpha + login.path), { alpha: true });
  assert.deepEqual(extract(alpha, '[Filtered]'), { alphaBase: true });
  assert.equal(extract('https://other.invalid', '[Filtered]'), undefined);
  for (const [baseURL, url] of [
    [undefined, alpha + login.path],
    ['https://other.invalid', alpha + login.path],
    [alpha, 'https://other.invalid' + login.path],
    [alpha, '//other.invalid' + login.path],
    [alpha, 'https://private:private@alpha-api.safori.cloud' + login.path],
    [alpha, alpha + '.other.invalid' + login.path],
    [alpha, alpha + ':8443' + login.path],
    [alpha, '/v1/api/auth/sign-up'],
    [alpha, 'https://[invalid'],
  ])
    assert.equal(extract(baseURL, url), undefined);
});

test('릴리스의 커밋·배포가 명시적으로 0건일 때만 연결 정보 부재를 표시한다', () => {
  assert.deepEqual(loginEvidence({ release: unlinked }, login), { noReleaseLink: true });
  for (const release of [
    undefined,
    { commitCount: 0 },
    { deployCount: 0 },
    { ...unlinked, commitCount: 1 },
    { ...unlinked, deployCount: 1 },
    { ...unlinked, lastCommit: { id: 'private' } },
  ])
    assert.equal(loginEvidence({ release }, login), undefined);
});

test('다른 경로·메서드·HTTP 상태에서는 로그인 증거를 만들지 않는다', () => {
  const event = {
    contexts: { api: { url: login.path, baseURL: alpha, requestBody: {} } },
    release: unlinked,
  };
  for (const change of [{ path: '/auth/sign-in' }, { method: 'GET' }, { status: '401' }])
    assert.equal(loginEvidence(event, { ...login, ...change }), undefined);
  assert.equal(loginEvidence(event, undefined), undefined);
});

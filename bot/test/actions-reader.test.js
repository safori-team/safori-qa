import assert from 'node:assert/strict';
import test from 'node:test';
import { actionsReader } from '../actions-reader.js';
import { actionEvidence } from '../action-evidence.js';

const repo = 'safori-team/SAFORI-Front';
const api = 'https://api.github.com/repos/' + repo + '/actions/';
const origin = 'https://productionresultssa11.blob.core.windows.net';
const location = origin + '/actions/log.txt?sig=private-signature';
const run = { id: 160643027079 };
const workflow = { state: 'disabled_manually', path: '.github/workflows/e2e.yml' };
const token = 'private-credential';
const redirect = (url = location) => new Response(null, { status: 302, headers: { location: url } });
const unavailable = { message: 'actions unavailable' };

function fixture(t, respond, config = {}) {
  const calls = [];
  const tokens = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options });
    return respond(url, calls.length);
  });
  const reader = actionsReader({
    repo,
    getToken: async (signal) => {
      tokens.push(signal);
      return token;
    },
    ...config,
  });
  return { ...reader, calls, tokens };
}

test('Front 작업 로그는 고정된 GitHub 경로에만 인증하고 새 요청으로 서명 주소를 한 번 읽는다', async (t) => {
  const log = 'Tests: 9 passed, 9 total\n테스트 완료';
  const f = fixture(t, (_, n) => (n === 1 ? redirect() : new Response(log)));
  assert.equal(await f.readJob({ ...run, url: 'https://other.invalid' }, new AbortController().signal), log);
  assert.equal(f.calls.length, 2);
  const [github, download] = f.calls;
  assert.equal(github.url, api + 'jobs/160643027079/logs');
  assert.equal(github.method, 'GET');
  assert.equal(github.redirect, 'manual');
  assert.equal(github.headers.authorization, 'Bearer ' + token);
  assert.equal(download.url, location);
  assert.equal(download.method, 'GET');
  assert.equal(download.redirect, 'error');
  assert.equal(download.credentials, 'omit');
  assert.equal(download.referrerPolicy, 'no-referrer');
  assert.equal(download.headers, undefined);
  assert.doesNotMatch(JSON.stringify(download), /private-credential|authorization/i);
  assert.equal(f.tokens.length, 1);
  assert.equal(github.signal, f.tokens[0]);
  assert.equal(download.signal, github.signal);
});

test('인증 전에 다른 저장소와 잘못된 작업 ID를 차단한다', async (t) => {
  const f = fixture(t, () => redirect());
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12/logs', '1', null])
    await assert.rejects(f.readJob({ id }), unavailable);
  assert.equal(f.tokens.length, 0);
  const foreign = fixture(t, () => redirect(), { repo: repo + '/other' });
  await assert.rejects(foreign.readJob(run), unavailable);
  await assert.rejects(foreign.readWorkflow(), unavailable);
  assert.equal(foreign.tokens.length, 0);
  assert.equal(foreign.calls.length, 0);
});

test('다른 스토리지, 혼동 가능한 호스트, 사용자 정보, 포트와 우회 리다이렉트를 거부한다', async (t) => {
  const responses = [
    ...[
      'http://productionresultssa11.blob.core.windows.net/log',
      'https://other.blob.core.windows.net/log',
      'https://productionresultssa11.blob.core.windows.net.other.invalid/log',
      'https://user:private@productionresultssa11.blob.core.windows.net/log',
      origin + '@other.invalid/log',
      origin + ':8443/log',
      origin + '/log#private',
      '/log',
    ].map(redirect),
    new Response(null, { status: 302 }),
    new Response(null, { status: 307, headers: { location } }),
    new Response('private', { status: 403 }),
    new Response('private'),
  ];
  const f = fixture(t, (_, n) => responses[n - 1]);
  for (let i = 0; i < responses.length; i++) await assert.rejects(f.readJob(run), unavailable);
  assert.equal(f.calls.length, responses.length);
  assert.ok(f.calls.every((call) => call.url === api + 'jobs/' + run.id + '/logs'));
});

test('이미 받은 로그의 일부, 두 번째 리다이렉트와 길이 제한 초과를 거부한다', async (t) => {
  let cancelled = false;
  const large = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2_000_000));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const responses = [
    new Response('private', { status: 206 }),
    redirect('https://other.invalid/'),
    new Response('private', { headers: { 'content-length': '2000001' } }),
    new Response(large, { headers: { 'content-length': '5' } }),
  ];
  const f = fixture(t, (_, n) => (n % 2 ? redirect() : responses[n / 2 - 1]));
  for (let i = 0; i < responses.length; i++) await assert.rejects(f.readJob(run), unavailable);
  assert.equal(f.calls.length, responses.length * 2);
  assert.equal(cancelled, true);
});

test('워크플로는 상태와 경로만 전달하고 다른 경로·비정상 응답을 거부한다', async (t) => {
  const responses = [
    Response.json({ ...workflow, name: 'private', html_url: location }),
    Response.json({ ...workflow, path: '.github/workflows/other.yml' }),
    Response.json({ ...workflow, state: 'private' }),
    Response.json({ ...workflow, description: 'a'.repeat(65536) }),
    new Response('private'),
    redirect(),
  ];
  const f = fixture(t, (_, n) => responses[n - 1]);
  assert.deepEqual(await f.readWorkflow(), workflow);
  for (let i = 1; i < responses.length; i++) await assert.rejects(f.readWorkflow(), unavailable);
  assert.ok(f.calls.every((call) => call.url === api + 'workflows/e2e.yml' && call.method === 'GET'));
  assert.equal(f.calls.length, responses.length);
});

test('취소와 5초 기한은 토큰 발급 중에도 적용하고 뒤늦게 요청을 재개하지 않는다', async (t) => {
  const timer = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal);
  const pending = Promise.withResolvers();
  const f = fixture(t, () => redirect(), { getToken: () => pending.promise });
  const controller = new AbortController();
  const cancelled = f.readWorkflow(controller.signal);
  controller.abort(new Error('private'));
  await assert.rejects(cancelled, { name: 'AbortError', message: 'actions cancelled' });
  const expired = f.readJob(run);
  assert.deepEqual(timeout.mock.calls[1].arguments, [5000]);
  timer.abort();
  await assert.rejects(expired, { name: 'TimeoutError', message: 'actions timeout' });
  pending.resolve(token);
  await pending.promise;
  assert.equal(f.calls.length, 0);
});

test('취소된 요청은 토큰을 발급하지 않고 발급 오류나 비정상 토큰을 외부로 넘기지 않는다', async (t) => {
  const f = fixture(t, () => redirect());
  await assert.rejects(f.readJob(run, AbortSignal.abort(new Error('private'))), { name: 'AbortError' });
  assert.equal(f.tokens.length, 0);
  for (const getToken of [
    async () => '',
    async () => token + '\r\nprivate',
    async () => {
      throw new Error('private');
    },
  ]) {
    await assert.rejects(actionsReader({ repo, getToken }).readWorkflow(), unavailable);
  }
  assert.equal(f.calls.length, 0);
});

test('302를 받는 동안 요청이 취소되면 서명 주소를 읽지 않는다', async (t) => {
  const controller = new AbortController();
  const f = fixture(t, () => {
    controller.abort(new Error('private'));
    return redirect();
  });
  await assert.rejects(f.readJob(run, controller.signal), {
    name: 'AbortError',
    message: 'actions cancelled',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
});

test('내부 오류와 로그 원문을 보고하지 않고 허용된 CI 집계만 표시한다', async (t) => {
  const f = fixture(t, (url) => {
    if (url === location) return new Response('private\nTests: 4 passed, 4 total');
    if (url.endsWith('/logs')) return redirect();
    throw new Error(location + ' ' + token);
  });
  const sha = 'a'.repeat(40);
  const text = await actionEvidence({
    ...f,
    repo,
    sha,
    signal: new AbortController().signal,
    runs: [
      {
        ...run,
        app: { slug: 'github-actions' },
        name: '테스트 실행',
        head_sha: sha,
        status: 'completed',
        conclusion: 'success',
      },
    ],
  });
  assert.match(text, /Jest.*4\/4/);
  assert.match(text, /워크플로.*조회 실패/);
  assert.doesNotMatch(text, /private|https|Tests:/);
  await assert.rejects(f.readWorkflow(), (error) => {
    assert.equal(error.message, unavailable.message);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack, /private|https/);
    return true;
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inbound, delivery, intent } from '../policy.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';
import { createModels } from '../models.js';
import { createWorker } from '../work.js';
import { grafanaReader, monitoringTargets, sentryReader } from '../monitoring.js';

const config = {
  guild: 'g',
  channel: 'p',
  users: ['1'],
  writers: ['1'],
  operators: ['1'],
};
const thread = { parentId: 'p', id: 't', isThread: () => true };
const root = { id: 'p', isThread: () => false };
function message(content, options = {}) {
  return {
    id: '1',
    author: { id: '2' },
    guildId: 'g',
    channel: thread,
    client: { user: { id: '42' } },
    mentions: { users: { has: (id) => id === '42', some: (fn) => fn({ id: '42' }) } },
    content,
    ...options,
  };
}

function setup(t, extra = {}) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const started = [],
    sent = [],
    calls = [];
  const models = {
    select: (name) => name || 'openai',
    execute: async (provider, _, data) => {
      calls.push({ provider, data });
      return '응답 ' + data.request;
    },
  };
  const tasks = createTasks({
    store,
    models,
    work: createWorker({ models }),
    discord: {
      start: async (id) => {
        started.push(id);
        return 'thread-' + id;
      },
      send: (id, text) => sent.push({ id, text }),
      replyRoot: (id, text) => sent.push({ id, text, root: true }),
    },
    ...extra,
  });
  let id = 0;
  const send = (text, options) =>
    tasks.receive(inbound(message(text, { id: String(++id), ...options }), config));
  return { store, started, sent, calls, send };
}

test('별명 문자열과 자동 답장 멘션은 등록 여부와 관계없이 모델이나 Grafana를 호출하지 않는다', async (t) => {
  const { send, started, sent, calls, store } = setup(t, { readGrafana: () => assert.fail('Grafana 접근') });
  for (const channel of [root, thread]) {
    for (const id of ['1', '2']) {
      // 답장에 사용자가 자동으로 포함돼도 본문에 직접 멘션이 있어야 한다
      for (const content of [
        '@ai 질문',
        '@AI: 멈춰 줘',
        '@safori ai Grafana 분석해 줘',
        'Grafana 분석해 줘',
        '후속 질문',
      ]) {
        await send(content, { channel, author: { id } });
      }
      await send('<@42> 질문', { channel, author: { id }, mentions: { users: new Map() } });
      await send('<@42> 질문', { channel, author: { id }, mentions: undefined });
    }
  }
  assert.deepEqual(started, []);
  assert.deepEqual(sent, []);
  assert.deepEqual(calls, []);
  assert.equal(store.get('t'), null);
});

test('모든 채널 멤버의 실제 Discord 봇 멘션 두 형식을 인식한다', () => {
  for (const channel of [root, thread]) {
    for (const content of [
      '<@42>: 상태 알려줘',
      '<@42> 상태 알려줘',
      '<@!42>상태 알려줘',
      '상태 알려줘 <@42>',
    ]) {
      const event = inbound(message(content, { channel }), config);
      assert.equal(event.text, '상태 알려줘');
      assert.equal(event.mentioned, true);
      assert.equal(event.memberOnly, true);
      assert.equal(event.writer, false);
      assert.equal(event.operator, false);
      assert.equal(event.mentionsOthers, false);
      assert.equal(event.thread, channel === root ? null : 't');
    }
  }
  const explicit = inbound(message('<@42> 재개해 줘', { author: { id: '1' } }), config);
  assert.equal(explicit.operator, true);
  assert.equal(explicit.text, '재개해 줘');
});

test('다른 서버와 채널, 봇, 웹훅, 인용, 다른 멘션과 이름이 비슷한 문자열을 구분한다', () => {
  for (const options of [
    { guildId: 'other' },
    { channel: { ...thread, parentId: 'other' } },
    { channel: { ...root, id: 'other' } },
    { system: true },
    { webhookId: 'h' },
    { author: { id: '2', bot: true } },
  ])
    assert.equal(inbound(message('<@42> 질문', options), config), undefined);
  for (const text of [
    '<@43> 질문',
    '<@&42> 질문',
    '일반 대화',
    '@air 질문',
    'help@ai.com',
    '> <@42> 상태 확인',
    '“<@42> 질문”',
    '남이 @ai 호출',
  ]) {
    assert.equal(inbound(message(text), config), undefined);
  }
  assert.equal(inbound(message('<@42> 질문', { mentions: { users: new Map() } }), config), undefined);
  assert.equal(inbound(message('질문', { author: { id: '1' }, channel: root }), config), undefined);
});

test('일반 멤버가 봇을 멘션해도 작업 이력, 개인 저장소, 변경 권한이나 다른 사람의 작업 제어권을 받지 않는다', async (t) => {
  const { store, send, sent, calls } = setup(t, {
    repositories: { select: () => assert.fail('저장소 접근') },
    readCloudflare: () => assert.fail('운영자 조회'),
  });
  const original = {
    thread: 't',
    owner: '1',
    version: 1,
    history: [{ request: 'private', answer: 'secret' }],
    state: 'running',
    reason: 'internal',
    repo: 'private/repository',
    pr: { number: 123 },
  };
  store.save(original);
  await send('<@42>');
  assert.match(sent.at(-1).text, /질문/);
  await send('<@42> 요약해 줘', { channel: root });
  assert.equal(sent.at(-1).id, 'thread-2');
  await send('<@42> Claude로 설명해 줘');
  assert.deepEqual(calls, [
    { provider: 'openai', data: { request: '요약해 줘' } },
    { provider: 'claude', data: { request: 'Claude로 설명해 줘' } },
  ]);
  for (const text of [
    '중단해 줘',
    '재개해 줘',
    '상태 알려줘',
    'PR 123 검토해 줘',
    '테스트 수정해 줘',
    'Cloudflare 상태 확인',
    'GRAFANA_READ_TOKEN=private',
    'SENTRY_READ_TOKEN=private',
  ])
    await send('<@42> ' + text);
  assert.equal(calls.length, 2);
  assert.deepEqual(store.get('t'), original);
  assert.doesNotMatch(JSON.stringify(sent), /private|secret|internal/);
});

test('보류된 변경을 재개하지 않고 멘션으로 새 질문에 답한다', async (t) => {
  const { store, send, sent, calls } = setup(t);
  const original = {
    thread: 't',
    owner: '1',
    state: 'handoff',
    version: 3,
    pending: { sha: 'private' },
    history: [{ request: '기존 변경', answer: '내부 기록' }],
  };
  store.save(original);
  await send('<@42> 지금 답변 돼?', { author: { id: '1' } });
  assert.equal(sent.at(-1).text, '응답 지금 답변 돼?');
  assert.deepEqual(calls[0].data, { request: '지금 답변 돼?' });
  assert.deepEqual(store.get('t'), original);
});

test('채널 멘션은 내용과 등록 여부에 관계없이 메시지별로 한 스레드에만 답한다', async (t) => {
  const { send, started, sent, store } = setup(t, { work: async () => '작업 완료' });
  await send('<@42>', { channel: root });
  await send('<@42> 상태 알려줘', { channel: root });
  await send('<@42> PR 1 검토해 줘', { channel: root });
  await send('<@42> SENTRY_READ_TOKEN=private', { channel: root });
  await send('<@!42> 안녕', { channel: root, author: { id: '1' } });
  assert.deepEqual(started, ['1', '2', '3', '4', '5']);
  assert.deepEqual(sent.map((m) => m.id), [
    'thread-1', 'thread-2', 'thread-3', 'thread-4', 'thread-5', 'thread-5',
  ]);
  assert.ok(sent.every((m) => !m.root && !m.text.includes('private')));
  assert.equal(store.get('thread-5').history.length, 1);
  await send('<@42> 이어서', { channel: { ...thread, id: 'thread-5' }, author: { id: '1' } });
  assert.equal(store.get('thread-5').history.length, 2);
  assert.equal(started.length, 5);
});

test('중복 수신은 스레드를 생성하는 동안에도 한 번만 처리한다', async (t) => {
  const { send, started, sent } = setup(t);
  const input = { channel: root, id: 'same' };
  await Promise.all([send('<@42> 질문', input), send('<@42> 질문', input)]);
  assert.deepEqual(started, ['same']);
  assert.deepEqual(sent, [{ id: 'thread-same', text: '응답 질문' }]);
});

test('같은 멤버의 채널 멘션은 스레드별로 분리되고 후속 중단은 해당 요청에만 적용된다', async (t) => {
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { send, sent } = setup(t, {
    models: {
      select: () => 'openai',
      execute: async (_, __, { request }) => {
        if (request === '첫 질문') {
          started.resolve();
          return first.promise;
        }
        return '둘째 답변';
      },
    },
  });
  const pending = send('<@42> 첫 질문', { channel: root });
  await started.promise;
  await send('<@42> 둘째 질문', { channel: root });
  await send('<@42> 중단해 줘', { channel: { ...thread, id: 'thread-1' } });
  first.resolve('늦은 답변');
  await pending;
  assert.deepEqual(sent, [
    { id: 'thread-2', text: '둘째 답변' },
    { id: 'thread-1', text: '작업을 중단했습니다' },
  ]);
});

test('스레드를 만들 수 없으면 채널에 오류만 안내하고 질문이나 조회를 실행하지 않는다', async (t) => {
  const replies = [];
  const { send, store, calls } = setup(t, {
    readGrafana: () => assert.fail('Grafana 접근'),
    discord: {
      start: async () => {
        throw Object.assign(new Error('private'), { code: 50013 });
      },
      replyRoot: (id, text) => replies.push([id, text]),
    },
  });
  const options = { channel: root, author: { id: '1' } };
  await send('<@42> 안녕', options);
  await send('<@42> Grafana 분석해 줘', { channel: root });
  assert.equal(replies.length, 2);
  for (const [, text] of replies) assert.match(text, /스레드 생성 권한/);
  assert.deepEqual(calls, []);
  assert.equal(store.get('1'), null);
});

const env = {
  GRAFANA_URL: 'https://example.grafana.net',
  GRAFANA_READ_TOKEN: 'secret',
  ALERT_ENVIRONMENTS: 'alpha,user-dev',
  ALERT_ROUTES: '{"GET /path":"weekly","GET /other":"login"}',
};
const alert = (route, severity, environment = 'alpha') => ({
  fingerprint: 'private',
  startsAt: 'now',
  status: { state: 'active' },
  annotations: { description: 'secret' },
  labels: { environment, route, severity, trace_id: 'a'.repeat(32) },
});

test('두 서비스의 접근 여부를 물으면 모델을 거치지 않고 요청한 API만 조회한다', async (t) => {
  const checked = [];
  const { send, sent, calls, store } = setup(t, {
    readGrafana: async () => {
      checked.push('grafana');
      return 'Grafana 결과';
    },
    readSentry: async () => {
      checked.push('sentry');
      return 'Sentry 결과';
    },
  });
  for (const query of [
    'grafana랑 sentry 접근 가능해',
    '그라파나와 센트리 모두 볼 수 있어?',
    'Sentry랑 Grafana 같이 분석해 줘',
    '최근 배포 이후 Grafana랑 Sentry 오류 확인해 줘',
  ]) {
    await send('<@42> ' + query);
    assert.deepEqual(checked.splice(0).sort(), ['grafana', 'sentry']);
    assert.match(sent.at(-1).text, /Grafana 결과/);
    assert.match(sent.at(-1).text, /Sentry 결과/);
  }
  await send('<@42> Sentry 분석해줘', { channel: root });
  assert.equal(sent.at(-1).id, 'thread-5');
  assert.equal(sent.at(-1).text, 'Sentry 결과');
  await send('<@!42> 센트리도 확인해 줘', { author: { id: '1' } });
  assert.deepEqual(checked.splice(0), ['sentry', 'sentry']);
  assert.equal(calls.length, 0);
  assert.equal(store.get('t'), null);
  for (const text of [
    'Sentry 오류 확인 코드 검토해 줘',
    'Grafana와 Sentry 설정 변경해 줘',
    'Sentry 연동 방법 알려 줘',
    'Sentry 접근하지 마',
    'SENTRY_READ_TOKEN=private',
    '@safori ai Sentry 분석해 줘',
  ])
    await send(text.startsWith('@') ? text : '<@42> ' + text);
  assert.deepEqual(checked, []);
  assert.doesNotMatch(JSON.stringify(calls), /private/);
});

test('Grafana 분석은 보류 상태에서도 지정된 활성 알림만 읽고 모델과 GitHub, Cloudflare를 거치지 않는다', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push([url, options.headers.authorization, options.redirect]);
    return Response.json([
      alert('GET /path', 'P2'),
      alert('GET /other', 'P1'),
      alert('GET /path', 'P2'),
      alert('GET /other', 'P1', 'prod'),
      alert('GET /unknown', 'P1'),
      { ...alert('GET /other', 'P1'), status: { state: 'suppressed' } },
    ]);
  });
  const { store, send, sent, calls } = setup(t, {
    readGrafana: grafanaReader(env),
    readCloudflare: () => assert.fail('Cloudflare 접근'),
    repositories: { select: () => assert.fail('GitHub 접근') },
  });
  const original = { thread: 't', owner: '1', state: 'handoff', waiting: '1', history: [], version: 1 };
  store.save(original);
  await send('<@42> grafana 분석해줘', { author: { id: '1' } });
  await send('<@42> 그라파나 상태 확인 https://untrusted.invalid');
  await send('<@!42> Grafana 알림 요약', { channel: root });
  assert.equal(sent.at(-1).id, 'thread-3');
  assert.equal(sent.length, 3);
  for (const { text } of sent) {
    assert.match(text, /활성 알림 3건.*P1 1건, P2 2건/);
    assert.match(text, /P1 · login · 1건\nP2 · weekly · 2건/);
    assert.doesNotMatch(text, /private|secret|GET |prod|untrusted|a{32}/);
  }
  assert.equal(urls.length, 3);
  for (const [url, auth, redirect] of urls) {
    assert.equal(
      url,
      env.GRAFANA_URL + '/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false',
    );
    assert.equal(auth, 'Bearer secret');
    assert.equal(redirect, 'error');
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(store.get('t'), original);
  assert.deepEqual(monitoringTargets('Grafana 알람 설정을 수정하고 확인해 줘'), []);
});

test('Grafana 조회 설정 누락과 인증 오류, 시간 초과, 알림 없음이 각각 구분된다', async (t) => {
  const signal = new AbortController().signal;
  const read = grafanaReader(env);
  const results = [401, 403, 429, 502, 0, 200];
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    const status = results.shift();
    if (!status) throw new DOMException('private', 'TimeoutError');
    return status === 200 ? Response.json([]) : new Response('secret', { status });
  });
  assert.match(await grafanaReader({})(signal), /GRAFANA_READ_TOKEN/);
  assert.throws(
    () => grafanaReader({ ...env, GRAFANA_URL: 'https://example.grafana.net.invalid' }),
    /Grafana Cloud URL/,
  );
  assert.equal(mock.mock.callCount(), 0);
  for (const pattern of [/권한.*401/, /권한.*403/, /HTTP 429/, /HTTP 502/, /10초/, /활성 알림이 없습니다/]) {
    const result = await read(signal);
    assert.match(result, pattern);
    assert.doesNotMatch(result, /secret|private/);
  }
});

const monitoringEnv = {
  ...env,
  SENTRY_ORG: 'example',
  SENTRY_PROJECT: 'app',
  SENTRY_READ_TOKEN: 'sentry-secret',
};

function sentryEvent(eventID, http_status, endpoint = 'GET /path', environment = 'alpha') {
  return {
    eventID,
    message: 'private',
    contexts: { trace: { trace_id: 'a'.repeat(32) } },
    tags: Object.entries({ environment, endpoint, http_status }).map(([key, value]) => ({ key, value })),
  };
}

test('Sentry 조회는 등록된 환경과 경로의 고유한 5xx와 네트워크 오류 건수만 표시한다', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json([
      sentryEvent('id-1', '500'),
      sentryEvent('id-1', '500'),
      sentryEvent('id-2', '503'),
      sentryEvent('id-3', 'network_error', 'GET /other', 'user-dev'),
      sentryEvent('id-4', '404'),
      sentryEvent('id-5', '500', 'GET /path', 'prod'),
      sentryEvent('id-6', '503', 'GET /unknown'),
      { eventID: 'id-7', message: 'private' },
    ]);
  });
  const { send, sent, calls, store } = setup(t, {
    readSentry: sentryReader(monitoringEnv),
    repositories: { select: () => assert.fail('GitHub 접근') },
  });
  await send('<@42> Sentry 오류 분석해 줘 https://untrusted.invalid');
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url.origin + url.pathname, 'https://sentry.io/api/0/projects/example/app/events/');
  assert.equal(url.searchParams.get('statsPeriod'), '5m');
  assert.equal(url.searchParams.get('per_page'), '100');
  assert.deepEqual(url.searchParams.getAll('environment'), ['alpha', 'user-dev']);
  assert.equal(options.headers.authorization, 'Bearer sentry-secret');
  assert.equal(options.redirect, 'error');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Sentry 조회 성공.*최근 5분/);
  assert.match(sent[0].text, /HTTP 5xx 2건, 네트워크 오류 1건/);
  assert.match(sent[0].text, /HTTP 5xx · weekly · 2건\n네트워크 · login · 1건/);
  assert.doesNotMatch(sent[0].text, /private|secret|GET |id-|prod|untrusted|a{32}/);
  assert.deepEqual(calls, []);
  assert.equal(store.get('t'), null);
});

test('Sentry 토큰이 없거나 한 API만 실패해도 다른 조회 결과가 남는다', async (t) => {
  const requests = [];
  let grafanaStatus = 200,
    sentryStatus = 403;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const host = new URL(url).hostname;
    requests.push(host);
    const status = host === 'sentry.io' ? sentryStatus : grafanaStatus;
    return status === 200 ? Response.json([]) : new Response('private', { status });
  });
  for (const token of ['', 'secret']) {
    const { send, sent, calls } = setup(t, {
      readGrafana: grafanaReader(env),
      readSentry: sentryReader({ ...monitoringEnv, SENTRY_READ_TOKEN: token }),
    });
    await send('<@42> grafana랑 sentry 접근 가능해');
    assert.match(sent[0].text, /Grafana 조회 성공.*활성 알림이 없습니다/);
    assert.match(sent[0].text, token ? /Sentry.*권한.*403/ : /Sentry.*SENTRY_READ_TOKEN/);
    assert.equal(requests.splice(0).length, token ? 2 : 1);
    if (token) {
      grafanaStatus = 401;
      sentryStatus = 200;
      await send('<@42> 그라파나 센트리 같이 봐 줘');
      assert.match(sent[1].text, /Grafana.*401/);
      assert.match(sent[1].text, /Sentry 조회 성공/);
    }
    assert.doesNotMatch(JSON.stringify(sent), /private|secret/);
    assert.deepEqual(calls, []);
  }
});

test('두 API를 병렬로 읽고 긴 경로가 많아도 한 메시지에 두 집계가 들어간다', async (t) => {
  const routes = Array.from({ length: 15 }, (_, i) => 'GET /path/' + i);
  const mapping = Object.fromEntries(routes.map((path, i) => [path, String(i).padStart(80, '가')]));
  const config = { ...monitoringEnv, ALERT_ROUTES: JSON.stringify(mapping) };
  const complete = Promise.withResolvers();
  const hosts = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const host = new URL(url).hostname;
    hosts.push(host);
    await complete.promise;
    return Response.json(
      routes.map((path) => (host === 'sentry.io' ? sentryEvent(path, '502', path) : alert(path, 'P1'))),
    );
  });
  const { send, sent } = setup(t, {
    readGrafana: grafanaReader(config),
    readSentry: sentryReader(config),
  });
  const pending = send('<@42> Grafana Sentry 상태 알려줘');
  assert.deepEqual(hosts.sort(), ['example.grafana.net', 'sentry.io']);
  complete.resolve();
  await pending;
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.length <= 2000);
  assert.match(sent[0].text, /활성 알림 15건/);
  assert.match(sent[0].text, /HTTP 5xx 15건/);
  assert.equal(sent[0].text.match(/외 \d+개 항목/g).length, 2);
});

test('Sentry 조회 취소와 설정 누락, 응답 오류를 구분하고 원문을 전달하지 않는다', async (t) => {
  const read = sentryReader(monitoringEnv);
  const results = [401, 404, 429, 502, 'timeout', 'invalid', 'abort'];
  const request = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    signal.throwIfAborted();
    const status = results.shift();
    if (status === 'timeout') throw new DOMException('private', 'TimeoutError');
    if (status === 'invalid') return Response.json({ message: 'private' });
    return new Response('private', { status });
  });
  assert.match(await sentryReader({ ...monitoringEnv, SENTRY_PROJECT: '' })(), /SENTRY_PROJECT/);
  assert.match(await sentryReader({ ...monitoringEnv, ALERT_ROUTES: '' })(), /환경과 경로/);
  assert.equal(request.mock.callCount(), 0);
  for (const pattern of [/권한.*401/, /HTTP 404/, /HTTP 429/, /HTTP 502/, /10초/, /응답/]) {
    const result = await read();
    assert.match(result, pattern);
    assert.doesNotMatch(result, /private|secret/);
  }
  await assert.rejects(read(AbortSignal.abort()), { name: 'AbortError' });
});

test('모델 API 오류는 서비스와 상태 코드만 표시하고 일반 질문은 바로 다시 시도할 수 있다', async (t) => {
  const models = createModels({ OPENAI_API_KEY: 'secret', OPENAI_MODEL: 'test' });
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++count === 1
      ? new Response('private', { status: 429 })
      : Response.json({ output: [{ content: [{ type: 'output_text', text: '복구' }] }] }),
  );
  const { send, sent, store } = setup(t, { models, work: createWorker({ models }) });
  const options = { author: { id: '1' } };
  await send('<@42> 첫 질문', options);
  assert.match(sent.at(-1).text, /OpenAI.*429.*한도/);
  assert.doesNotMatch(JSON.stringify(sent), /secret|private/);
  assert.equal(store.get('t').state, 'ready');
  await send('<@42> 두 번째 질문', options);
  assert.equal(sent.at(-1).text, '복구');
  assert.equal(count, 2);
});

test('명시한 PR과 코드 조회만 로컬에서 분류하고 질문이나 인용으로 쓰지 않는다', () => {
  for (const input of ['23번 PR 검토해 줘', 'PR #23 리뷰해줘', 'https://github.com/org/repo/pull/23']) {
    assert.equal(intent(input).pr, 23);
    assert.equal(intent(input).action, 'review');
  }
  for (const input of [
    '“PR 만들어 줘”',
    'PR 만들 수 있어?',
    '진행률 23%',
    '수정하지 말고 코드 분석해줘',
    '변경하는 방법을 알려줘',
  ]) {
    assert.equal(intent(input).write, false);
    assert.equal(intent(input).pr, 0);
  }
  assert.equal(intent('코드 구조를 확인해줘').action, 'inspect');
  for (const text of ['시나리오를 작성해 줘', '표로 만들어줘', '답변을 수정해 줘', '체크리스트 만들어 줘'])
    assert.equal(intent(text).action, 'answer');
  assert.equal(intent('README 파일에 표를 추가해 줘').action, 'change');
  assert.deepEqual(delivery('대기: 이어서'), { text: '이어서', queued: true });
  assert.deepEqual(delivery('바로: 요약'), { text: '요약', queued: false });
});

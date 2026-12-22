import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inbound, delivery, intent } from '../policy.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';
import { createModels } from '../models.js';
import { createWorker } from '../work.js';
import { grafanaReader, isGrafanaCheck } from '../monitoring.js';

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
  const sent = [],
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
      start: async (id) => id,
      send: (id, text) => sent.push({ id, text }),
      replyRoot: (id, text) => sent.push({ id, text, root: true }),
    },
    ...extra,
  });
  let id = 0;
  const send = (text, options) =>
    tasks.receive(inbound(message(text, { id: String(++id), ...options }), config));
  return { store, sent, calls, send };
}

test('별명 문자열과 자동 답장 멘션은 등록 여부와 관계없이 모델이나 Grafana를 호출하지 않는다', async (t) => {
  const { send, sent, calls, store } = setup(t, { readGrafana: () => assert.fail('Grafana 접근') });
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
  assert.equal(sent.at(-1).root, true);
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

test('등록된 사용자도 스레드 생성 권한이 없을 때 채널에서 멘션으로 질문할 수 있다', async (t) => {
  const replies = [];
  const { send, store } = setup(t, {
    discord: {
      start: async () => {
        throw Object.assign(new Error('private'), { code: 50013 });
      },
      replyRoot: (id, text) => replies.push([id, text]),
    },
  });
  const options = { channel: root, author: { id: '1' } };
  await send('<@42> 안녕', options);
  assert.deepEqual(replies, [['1', '응답 안녕']]);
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
  assert.equal(isGrafanaCheck('Grafana 알람 설정을 수정하고 확인해 줘'), false);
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

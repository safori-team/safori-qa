import test from 'node:test';
import assert from 'node:assert/strict';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';
import { inbound, intent, command } from '../policy.js';
import { createModels } from '../models.js';
import { createWorker } from '../work.js';

function fixture(t, worker) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [],
    inputs = [],
    jobs = [];
  let seq = 0;
  const tasks = createTasks({
    store,
    discord: { send: (thread, text) => sent.push([thread, text]), start: async (id) => 'new-' + id },
    models: { select: (name) => name || 'openai' },
    work: async (job) => {
      inputs.push(structuredClone(job.task));
      jobs.push(job);
      return worker ? worker(job) : '분석 완료';
    },
  });
  const send = (text, extra = {}) =>
    tasks.receive({ thread: 'a', actor: 'u', id: String(++seq), text, ...extra });
  return { store, send, sent, inputs, jobs };
}

test('등록된 사용자도 지정 채널과 스레드에서 실제 봇 멘션을 포함해야 한다', () => {
  const config = { guild: 'g', channel: 'p', users: ['u'], operators: [], writers: [] };
  const msg = {
    guildId: 'g',
    author: { id: 'u' },
    channel: { id: 't', parentId: 'p', isThread: () => true },
    client: { user: { id: '42' } },
    mentions: { users: new Map([['42', { id: '42' }]]) },
    content: '<@42> 로그인 분석해 줘',
  };
  assert.equal(inbound(msg, config).text, '로그인 분석해 줘');
  assert.equal(inbound({ ...msg, author: { id: 'z' } }, config).memberOnly, true);
  for (const change of [
    { content: '로그인 분석해 줘' },
    { content: '<@43> 로그인 분석해 줘' },
    { mentions: { users: new Map() } },
    { author: { id: 'u', bot: true } },
    { webhookId: 'h' },
    { system: true },
    { guildId: 'other' },
    { channel: { isThread: () => false, id: 'other' } },
    { channel: { ...msg.channel, parentId: 'other' } },
  ])
    assert.equal(inbound({ ...msg, ...change }, config), undefined);
});

test('자연어 후속 답변은 질문 대상자와 해당 스레드에만 연결하고 중복 메시지를 실행하지 않는다', async (t) => {
  const { send, store, inputs, jobs } = fixture(t);
  await send('PR에서 누락된 테스트 찾아줘', { id: 'msg' });
  await send('PR에서 누락된 테스트 찾아줘', { id: 'msg' });
  await send('13번이야', { actor: 'someone' });
  assert.equal(store.get('a').state, 'waiting');
  await send('23번이야. Claude로 봐줘');
  await send('새 질문', { thread: 'b' });
  assert.equal(inputs.length, 2);
  assert.equal(jobs[0].decision.pr, 23);
  assert.equal(jobs[0].decision.action, 'review');
  assert.match(inputs[0].history[0].answer, /PR 번호/);
  assert.equal(jobs[0].decision.provider, 'claude');
  assert.equal(inputs[1].history.length, 0);
  assert.equal(store.get('a').state, 'ready');
});

test('잡담, 인용, 원문 인증값은 작업을 생성하지 않는다', async (t) => {
  const { send, store, inputs } = fixture(t);
  await send('고마워!');
  await send('> 변경해줘');
  await send('Authorization: Bearer fake');
  assert.equal(inputs.length, 0);
  assert.equal(store.get('a'), null);
});

test('코드 변경은 요청자와 현재 메시지의 권한을 모두 검사', async (t) => {
  const { send, jobs } = fixture(t);
  await send('수정하지 말고 검토만 해 줘', { writer: true });
  await send('PR 만들어 줘');
  await send('PR 만들어 줘', { writer: true, actor: 'other' });
  await send('고칠 수 있어?', { writer: true });
  await send('테스트를 추가하고 Draft PR까지 만들어 줘', { writer: true });
  await send('테스트를 추가해 줘', { writer: true });
  const changes = jobs.filter((j) => j.decision.action === 'change');
  assert.equal(changes.length, 2);
  assert.equal(changes[0].request.includes('Draft'), true);
  assert.equal(changes[0].task.publish, true);
  assert.equal(changes[1].task.publish, false);
  assert.equal(intent('멈추지 마').write, false);
  assert.equal(command('이 작업 멈춰 줘.'), 'stop');
  assert.equal(command('멈추지 마'), null);
});

test('자동 장애 수정은 명시적으로 허용한 경우에만 검증하고 PR은 발행하지 않는다', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const runs = [];
  for (const autoFix of [true, false]) {
    const thread = String(autoFix);
    store.save({
      thread,
      owner: null,
      state: 'ready',
      version: 0,
      history: [],
      incident: { evidence: { sha: 'a'.repeat(40), frame: 'method' } },
    });
    const tasks = createTasks({
      store,
      autoFix,
      models: { select: () => 'openai' },
      discord: { send() {} },
      work: async ({ task, decision }) => {
        runs.push([thread, decision.action, task.publish]);
        return '검증 완료';
      },
    });
    await tasks.receive({ thread, id: thread, auto: true, text: '테스트를 추가하고 Draft PR까지 만들어 줘' });
  }
  assert.deepEqual(runs, [['true', 'change', false]]);
});

test('진행 중 즉시 중단하고 대기열과 늦은 결과를 무효화한다. 다른 스레드는 계속된다', async (t) => {
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const { send, store, sent } = fixture(t, async ({ task }) => {
    if (task.thread === 'a') {
      entered.resolve();
      await gate.promise;
      return '늦은 결과';
    }
    return '다른 작업';
  });
  const running = send('조사해줘');
  await entered.promise;
  const queued = send('대기: 다음 질문');
  await send('멈춰 줘', { actor: 'other' });
  assert.equal(store.get('a').state, 'running');
  await send('일단 멈춰 줘');
  await send('독립적으로 검토', { thread: 'b' });
  gate.resolve();
  await Promise.all([running, queued]);
  assert.equal(store.get('a').state, 'stopped');
  assert.equal(store.get('b').state, 'ready');
  assert.ok(!sent.some(([, text]) => text === '늦은 결과'));
  await send('이어서 진행해 줘');
  assert.equal(store.get('a').state, 'ready');
  await send('이 작업은 끝내자');
  assert.equal(store.get('a').state, 'done');
});

test('변경 실패 시 새 요청을 보류하고 모델 없이 상태 조회와 중단 가능', async (t) => {
  const { send, store, inputs } = fixture(t, () => {
    throw new Error('internal payload');
  });
  await send('수정해 줘', { writer: true });
  assert.equal(store.get('a').state, 'handoff');
  await send('어디까지 됐어?');
  await send('멈춰줘');
  assert.equal(inputs.length, 1);
  assert.equal(store.get('a').state, 'stopped');
});

test('외부 분류 없이 선택한 실행기로 한 번만 요청을 보낸다', async (t) => {
  const models = createModels({
    OPENAI_API_KEY: 'demo',
    OPENAI_MODEL: 'test',
    ANTHROPIC_API_KEY: 'demo',
    ANTHROPIC_MODEL: 'test',
  });
  const store = openStore(':memory:');
  t.after(() => store.close());
  const urls = [],
    sent = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    if (url.includes('openai.com'))
      return Response.json({ output: [{ content: [{ type: 'output_text', text: 'openai' }] }] });
    return Response.json({ content: [{ type: 'text', text: 'claude' }] });
  });
  const tasks = createTasks({
    store,
    models,
    work: createWorker({ models }),
    repositories: { select: () => assert.fail('일반 답변에 GitHub 접근') },
    discord: { send: (_, message) => sent.push(message) },
  });
  await tasks.receive({ id: '1', actor: 'u', thread: 't', text: '분석해 줘' });
  await tasks.receive({ id: '2', actor: 'u', thread: 't', text: 'Claude로 답해 줘' });
  assert.deepEqual(urls, ['https://api.openai.com/v1/responses', 'https://api.anthropic.com/v1/messages']);
  assert.deepEqual(sent, ['OpenAI · 답변 작성 중…', 'openai', 'Claude · 답변 작성 중…', 'claude']);
});

test('SQLite 재시작 후 중복 요청은 무시하고 진행 중 작업과 미확인 PR은 인계한다', async (t) => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await fs.mkdtemp(join(tmpdir(), 'qa-db-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'tasks.sqlite');
  const first = openStore(db);
  first.save({ thread: 't', state: 'running', pending: { sha: 'result' } });
  assert.equal(first.seen('id'), false);
  first.close();
  const next = openStore(db);
  assert.equal(next.seen('id'), true);
  assert.equal(next.get('t').state, 'handoff');
  assert.equal(next.get('t').pending.sha, 'result');
  next.clean();
  next.close();
});

test('스레드 입력 표시는 중간 안내 후 재개해 답변 후 종료한다', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const store = openStore(':memory:');
  t.after(() => store.close());
  const calls = [];
  const wait = Promise.withResolvers();
  const started = Promise.withResolvers();
  const tasks = createTasks({
    store,
    openaiLabel: 'Codex',
    discord: { typing: async (id) => calls.push('typing ' + id), send: async (id, s) => calls.push(s) },
    models: { select: () => 'openai' },
    work: async () => {
      started.resolve();
      return wait.promise;
    },
  });
  const job = tasks.receive({ id: 'test', thread: 'thread', actor: 'a', text: '답해줘' });
  await started.promise;
  assert.deepEqual(calls, ['typing thread', 'Codex · 답변 작성 중…', 'typing thread']);
  t.mock.timers.tick(8000);
  await Promise.resolve();
  assert.equal(calls.filter((c) => c === 'typing thread').length, 3);
  wait.resolve('완료');
  await job;
  t.mock.timers.tick(16000);
  assert.equal(calls.at(-1), '완료');
});

test('입력 표시가 실패해도 실행하며 중단하면 표시 타이머와 늦은 응답을 정리한다', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const store = openStore(':memory:');
  t.after(() => store.close());
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const sent = [];
  let ticks = 0;
  const tasks = createTasks({
    store,
    discord: {
      typing: async () => {
        ticks++;
        throw new Error('unavailable');
      },
      send: (id, s) => sent.push(s),
    },
    models: { select: () => 'openai' },
    work: async () => {
      started.resolve();
      return release.promise;
    },
  });
  const job = tasks.receive({ id: 'first', thread: 't', actor: 'u', text: '분석해줘' });
  await started.promise;
  await tasks.receive({ id: 'stop', thread: 't', actor: 'u', text: '중단해줘' });
  t.mock.timers.tick(16000);
  assert.equal(ticks, 2);
  release.resolve('늦은 응답');
  await job;
  assert.deepEqual(sent, ['OpenAI · 답변 작성 중…', 'stopped · 작업을 중단했습니다.']);
});

test('질문은 제어 명령으로 해석하지 않고 타인에게 한 질문은 무시한다', async (t) => {
  const { send, sent, jobs, store } = fixture(t);
  await send('연결 확인 가능해?');
  await send('서버가 정상인가요?');
  await send('중단해도 될까요?');
  await send('어때?', { mentionsOthers: true });
  await send('진행 상황?');
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every((j) => j.decision.action === 'answer'));
  assert.match(sent.at(-1)[1], /ready/);
  assert.equal(store.get('a').state, 'ready');
});

test('진행 중인 작업의 질문형 상태 조회에 응답한다', async (t) => {
  const { send, sent, store } = fixture(t);
  await send('검토해 줘');
  await send('지금 어디쯤 왔어?');
  assert.match(sent.at(-1)[1], /ready/);
  assert.equal(store.get('a').state, 'ready');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';
import { createWorker } from '../work.js';

function fixture(t, execute, readGrafana = async () => '활성 알림 0건') {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [],
    inputs = [];
  const models = {
    select: (provider) => provider || 'openai',
    execute: async (provider, prompt, data, signal, onSteer) => {
      inputs.push({ provider, ...data });
      return execute({ data, signal, onSteer });
    },
  };
  const tasks = createTasks({
    store,
    models,
    work: createWorker({ models }),
    readGrafana,
    discord: { send: (id, text) => sent.push([id, text]) },
  });
  let id = 0;
  const send = (text, extra) =>
    tasks.receive({ id: String(++id), text, actor: 'u', thread: 't', mentioned: true, ...extra });
  return { store, sent, inputs, send };
}

test('같은 작성자의 지시를 현재 턴으로 보내며 명시적으로 대기한 요청만 다음 턴에 실행한다', async (t) => {
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers(),
    steering = [];
  const { store, sent, inputs, send } = fixture(t, async ({ data, onSteer }) => {
    if (data.request !== '첫 요청') return '완료 ' + data.request;
    onSteer(async (text) => {
      steering.push(text);
      return true;
    });
    entered.resolve();
    return gate.promise;
  });
  const first = send('첫 요청');
  await entered.promise;
  const queued = send('대기: 순서 1');
  const queued2 = send('[대기] 순서 2');
  await send('핵심 내용만', { id: 'steer' });
  await send('핵심 내용만', { id: 'steer' });
  await send('바로: 한 줄로 부탁해');
  await send('Grafana 분석해줘');
  await send('api_key=private');
  assert.deepEqual(steering, ['핵심 내용만', '한 줄로 부탁해']);
  assert.equal(inputs.length, 1);
  assert.ok(sent.some(([, s]) => s === '활성 알림 0건'));
  assert.equal(sent.filter(([, s]) => /Codex 작업에 전달/.test(s)).length, 2);
  assert.equal(store.get('t').state, 'running');
  gate.resolve('첫 결과');
  await Promise.all([first, queued, queued2]);
  assert.deepEqual(
    inputs.map((row) => row.request),
    ['첫 요청', '순서 1', '순서 2'],
  );
  assert.equal(store.get('t').history[0].request, '첫 요청\n핵심 내용만\n한 줄로 부탁해');
  assert.equal(store.get('t').version, 3);
  assert.doesNotMatch(JSON.stringify(inputs), /private/);
});

test('현재 턴의 입력을 지원하지 않거나 이미 끝났으면 대기 없이 독립적으로 답한다', async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { store, sent, inputs, send } = fixture(t, async ({ data, onSteer }) => {
    if (data.request === '긴 작업') {
      onSteer(async () => false);
      started.resolve();
      return release.promise;
    }
    return '별도 답변';
  });
  const job = send('긴 작업');
  await started.promise;
  await send('추가 질문');
  await send('Claude로 요약해 줘');
  await send('다른 사용자', { actor: 'b' });
  assert.equal(inputs.length, 4);
  assert.equal(inputs[1].ongoingRequest, '긴 작업');
  assert.equal(inputs[2].provider, 'claude');
  assert.equal(inputs[3].ongoingRequest, undefined);
  assert.equal(sent.filter(([, s]) => s === '별도 답변').length, 3);
  assert.equal(store.get('t').state, 'running');
  release.resolve('원래 결과');
  await job;
  assert.equal(store.get('t').history.length, 1);
  assert.equal(store.get('t').history[0].answer, '원래 결과');
});

test('대기 요청은 먼저 보낸 Grafana 조회와 독립 답변을 모두 기다린다', async (t) => {
  const read = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { send, inputs, sent } = fixture(
    t,
    async ({ data }) => (data.request === '먼저 답변' ? answer.promise : '대기 완료'),
    () => read.promise,
  );
  const grafana = send('Grafana 분석해 줘');
  const first = send('먼저 답변');
  const queued = send('대기: 그다음 질문');
  answer.resolve('먼저 완료');
  await first;
  assert.deepEqual(
    inputs.map((row) => row.request),
    ['먼저 답변'],
  );
  read.resolve('조회 완료');
  await Promise.all([grafana, queued]);
  assert.deepEqual(
    inputs.map((row) => row.request),
    ['먼저 답변', '그다음 질문'],
  );
  assert.equal(sent.at(-1)[1], '대기 완료');
});

test('일반 멤버의 대기 질문은 본인의 직전 답변만 이어받고 작업 이력으로 저장하지 않는다', async (t) => {
  const first = Promise.withResolvers();
  const { send, store, inputs } = fixture(t, async ({ data }) =>
    data.request === '첫 질문' ? first.promise : '정리 완료',
  );
  const member = { memberOnly: true };
  const active = send('첫 질문', member);
  const queued = send('대기: 표로 만들어줘', member);
  await send('대기: 요약해줘', { memberOnly: true, actor: 'another' });
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].history, undefined);
  first.resolve('첫 결과');
  await Promise.all([active, queued]);
  assert.deepEqual(inputs.at(-1).history, [{ request: '첫 질문', answer: '첫 결과' }]);
  assert.equal(store.get('t'), null);
  await send('다른 질문', member);
  assert.equal(inputs.at(-1).history, undefined);
});

test('다른 멤버나 다른 스레드에서 실행 중인 턴을 바꿀 수 없다', async (t) => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers(),
    steered = [];
  const { send, store, sent } = fixture(t, async ({ data, onSteer }) => {
    if (data.request !== '나의 질문') return '다른 응답';
    onSteer(async (text) => {
      steered.push(text);
      return true;
    });
    started.resolve();
    return gate.promise;
  });
  const member = { memberOnly: true, actor: 'member' };
  const own = send('나의 질문', member);
  await started.promise;
  await send('다른 질문', { ...member, actor: 'other' });
  await send('다른 스레드', { ...member, thread: '2' });
  await send('중단해 줘', { ...member, actor: 'other' });
  await send('짧게 부탁', member);
  await send('중단해 줘', member);
  gate.resolve('늦은 응답');
  await own;
  assert.deepEqual(steered, ['짧게 부탁']);
  assert.equal(store.get('t'), null);
  assert.ok(!sent.some(([, text]) => text === '늦은 응답'));
});

test('중단은 병렬로 실행 중인 답변과 명시적으로 대기한 요청을 함께 취소한다', async (t) => {
  const entered = Promise.withResolvers(),
    parallel = Promise.withResolvers(),
    release = Promise.withResolvers();
  const signals = [];
  const { send, store, sent, inputs } = fixture(t, async ({ data, signal }) => {
    signals.push(signal);
    if (data.request === '첫 요청') entered.resolve();
    if (data.request === '두 번째') parallel.resolve();
    return release.promise;
  });
  const first = send('첫 요청');
  await entered.promise;
  const second = send('두 번째');
  await parallel.promise;
  const third = send('큐: 나중에');
  await send('멈춰 줘');
  assert.ok(signals.every((signal) => signal.aborted));
  release.resolve('늦은 응답');
  await Promise.all([first, second, third]);
  assert.equal(inputs.length, 2);
  assert.equal(store.get('t').state, 'stopped');
  assert.ok(!sent.some(([, text]) => text === '늦은 응답'));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../repositories.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';

function channel(t, extra = {}) {
  const rows = ['App-Front', 'App-Server', 'Secret'].map((name) => ({
    name,
    full: 'org/' + name,
    base: 'main',
    private: name === 'Secret',
  }));
  const env = {
    TASK_ORG: 'org',
    DISCORD_CHANNEL_ID: 'qa',
    TASK_REPOSITORIES: JSON.stringify({
      'org/App-Front': {},
      'org/App-Server': {},
      'org/Secret': { publicThreadReadChannel: 'qa' },
    }),
  };
  const store = openStore(':memory:');
  t.after(() => store.close());
  const calls = [],
    sent = [],
    comparisons = [],
    checks = [];
  const models = {
    select: () => 'openai',
    execute: async (_, prompt, input) => {
      if (!input.observations) return '일반 응답';
      comparisons.push(input.observations);
      return '두 저장소의 요청 형식이 일치합니다';
    },
  };
  const repositories = registry(env, models, async () => rows);
  const tasks = createTasks({
    models,
    store,
    repositories,
    discord: { send: (_, text) => sent.push(text) },
    work: async ({ task, decision, canWrite, requested, readers }) => {
      calls.push({ repo: task.repo, action: decision.action, canWrite, publish: task.publish });
      for (const k of requested) await readers[k]();
      if (task.repo === extra.fail) throw Error('github 403');
      return task.repo + ' · 검토 완료';
    },
    readGrafana: async () => {
      checks.push('grafana');
      return 'Grafana 정상 응답';
    },
    readSentry: async () => {
      checks.push('sentry');
      throw new Error('unsafe details');
    },
    readCloudflare: async () => {
      checks.push('cloudflare');
      return '네트워크 정상';
    },
    readHttp: async (_, minutes) => {
      checks.push(minutes);
      return 'HTTP 조회';
    },
  });
  let i = 0;
  const send = (text, props = {}) =>
    tasks.receive({
      id: String(++i),
      actor: 'writer',
      thread: 'thread',
      mentioned: true,
      memberOnly: false,
      publicThreadChannel: 'qa',
      writer: true,
      text,
      ...props,
    });
  return { send, calls, store, sent, checks, comparisons };
}

test('각 repo 수정 제안은 읽기 전용으로 공개 저장소만 대조하고 모니터링 조회를 재사용한다', async (t) => {
  const f = channel(t);
  await f.send('각 repo에 접근할 수 있는 권한을 줬던거 같은데? Grafana 오류 확인 후 수정 제안해줘');
  assert.deepEqual(
    f.calls.map((x) => x.repo),
    ['org/App-Front', 'org/App-Server'],
  );
  assert.ok(f.calls.every((x) => x.action === 'inspect' && !x.canWrite && !x.publish));
  assert.deepEqual(f.checks, ['grafana']);
  assert.equal(f.comparisons[0].length, 2);
  assert.match(f.sent.at(-1), /2\/2곳.*\n두 저장소/);
  assert.doesNotMatch(JSON.stringify(f.sent), /Secret/);
  assert.equal(f.store.get('thread'), null);
});

test('복수 저장소의 부분 실패는 개별 사유를 표시하고 성공한 결과를 보존한다', async (t) => {
  const f = channel(t, { fail: 'org/App-Server' });
  await f.send('App-Front/App-Server 코드 비교해 줘');
  assert.match(f.sent.join('\n'), /App-Front · 검토 완료/);
  assert.match(f.sent.join('\n'), /미확인 · org\/App-Server\n.*403.*권한/);
  assert.match(f.sent.at(-1), /1\/2곳/);
  assert.equal(f.comparisons.length, 0);
  await f.send('App-Front와 App-Server 모두 수정해 줘');
  assert.equal(f.calls.length, 2);
  assert.match(f.sent.at(-1), /한 저장소/);
});

test('교차 조사도 현재 스레드별 비공개 저장소 권한을 확인한다', async (t) => {
  const f = channel(t);
  const text = 'App-Front와 Secret 코드 대조해 줘';
  await f.send(text, { publicThreadChannel: 'other' });
  assert.match(f.sent.at(-1), /비공개 스레드/);
  assert.equal(f.calls.length, 0);
  await f.send(text, { memberOnly: true });
  assert.equal(f.calls.length, 0);
  await f.send(text);
  assert.deepEqual(
    f.calls.map((x) => x.repo),
    ['org/App-Front', 'org/Secret'],
  );
  assert.ok(f.calls.every((x) => !x.canWrite));
});

test('프로필과 기능 단서가 일치하면 코드 조사 대상만 자동 선택한다', async (t) => {
  const f = channel(t);
  await f.send('안드로이드 앱 화면 코드를 분석해줘');
  assert.equal(f.calls[0].repo, 'org/App-Front');
  await f.send('백엔드 로그인 로직을 확인해 줘', { thread: 'other' });
  assert.equal(f.calls[1].repo, 'org/App-Server');
  await f.send('백엔드 로그인 로직을 수정해 줘', { thread: 'change' });
  assert.match(f.sent.at(-1), /저장소 이름/);
  assert.equal(f.calls.length, 2);
});

test('발행 보류 상태를 그대로 두고 같은 스레드의 조회는 처리한다', async (t) => {
  const f = channel(t);
  const held = {
    thread: 'thread',
    repo: 'org/App-Front',
    owner: 'writer',
    pending: { sha: 'x' },
    history: [],
    version: 2,
    state: 'handoff',
  };
  f.store.save(held);
  await f.send('로그인 코드를 분석해 줘');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].canWrite, false);
  assert.deepEqual(f.store.get('thread'), held);
  await f.send('로그인을 수정해 줘');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.store.get('thread'), held);
});

test('서비스 한 곳이 실패해도 다른 결과를 보여주고 같은 사람의 직전 조회만 반복한다', async (t) => {
  const f = channel(t);
  await f.send('Grafana와 Sentry 조회해줘');
  assert.match(f.sent.at(-1), /Grafana 정상 응답[\s\S]*sentry 조회 실패/);
  assert.doesNotMatch(f.sent.at(-1), /unsafe/);
  await f.send('지금은?', { actor: 'other' });
  await f.send('지금은?', { thread: 'other' });
  assert.deepEqual(f.checks, ['grafana', 'sentry']);
  await f.send('다시 확인해줘');
  assert.deepEqual(f.checks, ['grafana', 'sentry', 'grafana', 'sentry']);
  await f.send('최근 30분 HTTP 오류 확인해줘');
  await f.send('한 번 더');
  assert.deepEqual(f.checks.slice(-2), [30, 30]);
  await f.send('Cloudflare 상태 확인', { operator: true });
  await f.send('재조회', { operator: false });
  assert.match(f.sent.at(-1), /운영자 권한/);
  assert.equal(f.checks.filter((x) => x === 'cloudflare').length, 1);
});

test('저장소 목록 다음의 수정 제안은 동일한 작성자와 스레드의 대상만 재검증한다', async (t) => {
  const f = channel(t);
  await f.send('접근 가능한 저장소 목록 알려줘');
  assert.deepEqual(
    f.calls.map((x) => x.action),
    ['access', 'access'],
  );
  await f.send('수정 제안해줘');
  assert.deepEqual(
    f.calls.slice(2).map((x) => x.action),
    ['inspect', 'inspect'],
  );
  assert.equal(f.comparisons.length, 1);
  await f.send('다시 확인해줘');
  assert.equal(f.comparisons.length, 2);
  assert.ok(f.calls.every((x) => !x.canWrite && !x.publish));
  await f.send('App-Front와 Secret 비교해줘');
  await f.send('수정 제안해줘', { publicThreadChannel: 'wrong' });
  assert.match(f.sent.at(-1), /비공개 스레드/);
});

test('실제 작업·저장소 연결 경로는 두 기준 커밋에서 허용 파일을 읽고 출처와 비교 결과를 보낸다', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [],
    calls = [],
    inputs = [];
  const entries = ['App-Front', 'App-Server'].map((name) => ({ name, full: 'org/' + name, base: 'dev' }));
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, method: opts.method ?? 'GET' });
    if (url.endsWith('/git/ref/heads/dev')) return Response.json({ object: { sha: '1234567890' } });
    if (url.endsWith('/git/commits/1234567890')) return Response.json({ tree: { sha: 'tree' } });
    if (url.endsWith('/git/trees/tree?recursive=1'))
      return Response.json({
        tree: [
          { mode: '100644', path: 'src/stats.ts', size: 32, sha: 'yes' },
          { mode: '100644', path: 'src/secrets.ts', size: 32, sha: 'no' },
        ],
      });
    if (url.endsWith('/git/blobs/yes'))
      return Response.json({ content: Buffer.from('const itemCount=1;').toString('base64') });
    throw Error('unexpected request');
  });
  const models = {
    select: () => 'openai',
    execute: async (_, prompt, data) => {
      inputs.push(structuredClone(data));
      if (data.observations) return '양쪽에서 항목 수 확인';
      if (!Object.keys(data.sources).length)
        return JSON.stringify({ tool: 'feature.read', paths: ['src/stats.ts'] });
      return '항목 수는 1입니다';
    },
  };
  const repositories = registry({ TASK_ORG: 'org', PUBLIC_REPOS_ONLY: 'true' }, models, async () => entries);
  const tasks = createTasks({
    store,
    models,
    repositories,
    work: repositories.work,
    discord: { send: (_, msg) => sent.push(msg) },
  });
  await tasks.receive({
    thread: 'thread',
    actor: 'writer',
    id: 'test',
    text: 'App-Front와 App-Server를 비교해서 수정 제안해줘',
    memberOnly: false,
    mentioned: true,
    writer: true,
  });
  assert.equal(calls.length, 8);
  assert.ok(calls.every((x) => x.method === 'GET' && !x.url.includes('/blobs/no')));
  assert.equal(inputs.at(-1).observations.length, 2);
  for (const { full } of entries)
    assert.ok(sent.some((x) => x.includes(full) && x.includes('12345678') && x.includes('src/stats.ts')));
  assert.match(sent.at(-1), /양쪽에서 항목 수 확인/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, editFiles } from '../work.js';
import { github } from '../github.js';

const path = 'src/stats.js';
const change = { path, before: 'throw Error()', after: 'return 0' };
const regression = { path: 'test/stats.test.js', before: '', after: 'assert.equal(stats(), 0)' };
const prefixes = ['src/', 'test/'];
const snapshot = { sha: 'source', baseSha: 'source', entries: [{ path }] };
const sources = { [path]: 'if (!entries) throw Error()' };

test('없는 파일 덮어쓰기, 금지 경로, 임의 삭제와 유일하지 않은 교체를 거절한다', () => {
  for (const edit of [
    { ...change, after: '' },
    { ...change, before: 'wrong' },
    { ...change, before: '' },
    ...[
      'src/../ci.js',
      'src/auth/user.js',
      'src/secret.js',
      'src/.env',
      'test/../../bin.js',
      'scripts/run.js',
    ].map((path) => ({ ...regression, path })),
  ]) {
    assert.throws(() => editFiles([edit], sources, snapshot, prefixes));
  }
  assert.equal(editFiles([change], sources, snapshot, prefixes)[path], 'if (!entries) return 0');
});

function fixture({ passes, recovered = false, enabled = true, incident = false }) {
  const writes = [],
    records = [],
    tests = [];
  const task = {
    thread: '123',
    version: 1,
    publish: true,
    ...(incident ? { incident: { evidence: { sha: 'deployed' }, recovered } } : {}),
  };
  const worker = createWorker({
    models: {
      execute: async (_, prompt) =>
        JSON.stringify(
          prompt.includes('paths')
            ? { tool: 'feature.read', paths: [path] }
            : { edits: [regression, change] },
        ),
    },
    git: {
      repo: 'qa/sample',
      prefixes,
      snapshot: async () => snapshot,
      files: async () => sources,
      publish: async (...args) => {
        writes.push(args);
        return { number: 1, url: 'link' };
      },
    },
    verify: async ({ sha, changes }) => {
      tests.push([sha, Object.keys(changes)]);
      return passes.shift();
    },
    publishEnabled: enabled,
  });
  const run = () =>
    worker({
      task,
      decision: { action: 'change', provider: 'claude' },
      request: 'PR 만들어 줘',
      signal: new AbortController().signal,
      checkpoint: () => {},
      record: (record) => records.push(record),
    });
  return { run, writes, tests, records };
}

test('일반 작업은 배포본 없이 검증하고, 장애 수정은 배포본과 기준 커밋에서 각각 재현한다', async () => {
  const normal = fixture({ passes: [true] });
  await normal.run();
  assert.equal(normal.tests.length, 1);
  assert.equal(normal.writes.length, 1);
  const incident = fixture({ incident: true, passes: [true, false, true, false, true] });
  await incident.run();
  assert.deepEqual(
    incident.tests.map(([sha, paths]) => [sha, paths.length]),
    [
      ['deployed', 0],
      ['deployed', 1],
      ['source', 0],
      ['source', 1],
      ['source', 2],
    ],
  );
  assert.equal(incident.records[0].artifactId, incident.writes[0][3]);
});

test('검증 실패, 재현 불가, 발행 직전 복구, 관찰 모드에서는 PR을 만들지 않는다', async () => {
  for (const options of [
    { passes: [false] },
    { incident: true, passes: [true, true] },
    { incident: true, recovered: true, passes: [true, false, true, false, true] },
  ]) {
    const f = fixture(options);
    await assert.rejects(f.run());
    assert.equal(f.writes.length, 0);
  }
  const f = fixture({ passes: [true], enabled: false });
  assert.match(await f.run(), /관찰 모드/);
  assert.equal(f.writes.length, 0);
});

test('GitHub Draft PR을 한 번만 만들고 후속 수정은 fast-forward만 허용한다', async () => {
  const repo = 'qa/sample',
    branch = 'feat/task-123';
  let head,
    pr,
    calls = [];
  const git = await github(
    { TASK_REPOSITORY: repo, TASK_PATHS: 'src/', TASK_BASE: 'main' },
    async (url, signal, method, data) => {
      calls.push({ url, method, data });
      if (url.endsWith('/heads/main')) return { object: { sha: 'source' } };
      if (url.includes('/git/commits/')) return { tree: { sha: 'base-tree' } };
      if (url === '/git/trees') {
        assert.equal(data.base_tree, 'base-tree');
        return { sha: 'tree' };
      }
      if (url === '/git/commits') return { sha: head ? 'second' : 'first' };
      if (url === '/git/refs') {
        head = data.sha;
        return {};
      }
      if (url.endsWith('/heads/' + branch)) {
        if (method === 'PATCH') {
          assert.equal(data.force, false);
          head = data.sha;
        }
        return { object: { sha: head } };
      }
      if (url === '/pulls') {
        assert.ok(data.draft);
        pr = {
          number: 12,
          user: { type: 'Bot', login: 'safori-bot[bot]' },
          draft: true,
          state: 'open',
          base: { ref: 'main' },
          head: { ref: branch, repo: { full_name: repo } },
        };
        return pr;
      }
      if (url === '/pulls/12') return { ...pr, head: { ...pr.head, sha: head } };
      throw new Error('unexpected request ' + url);
    },
    async () => ({ slug: 'safori-bot', owner: { login: 'qa' } }),
  );
  const task = { thread: '123' },
    signal = new AbortController().signal;
  const publish = (summary) =>
    git.publish(
      task,
      { ...snapshot, sha: task.pr?.sha ?? 'source' },
      sources,
      'verified',
      signal,
      () => {},
      summary,
    );
  task.pr = await publish('통계가 비어 있으면 기본값 반환');
  task.pr = await publish('안전하지 않은 제목\n@user');
  assert.equal(head, 'second');
  assert.equal(calls.filter((x) => x.url === '/pulls').length, 1);
  assert.equal(calls.find((x) => x.url === '/pulls').data.title, '[QA] 통계가 비어 있으면 기본값 반환');
  assert.deepEqual(
    calls.filter((x) => x.url === '/git/commits').map((x) => x.data.message),
    ['feat: 통계가 비어 있으면 기본값 반환', 'feat: stats.js 변경'],
  );
  pr.user = { type: 'User', login: 'developer' };
  await assert.rejects(publish(), /changed head/);
  assert.equal(calls.filter((x) => x.url === '/git/commits').length, 2);
  pr.user = { type: 'Bot', login: 'safori-bot[bot]' };
  head = 'human';
  await assert.rejects(publish(), /changed head/);
  assert.equal(head, 'human');
});

test('종단 흐름: 자연어 요청 → 모델 전환 → 검증 → 같은 Draft PR 갱신', async (t) => {
  const { createTasks } = await import('../tasks.js');
  const { openStore } = await import('../store.js');
  const store = openStore(':memory:');
  t.after(() => store.close());
  const executed = [],
    prIds = [];
  const models = {
    select: (provider) => provider || 'openai',
    execute: async (provider, prompt) => {
      executed.push(provider);
      if (prompt.includes('변경점만')) return '실패 조건 확인';
      return JSON.stringify(
        prompt.includes('paths') ? { tool: 'feature.read', paths: [path] } : { edits: [change] },
      );
    },
  };
  const work = createWorker({
    models,
    publishEnabled: true,
    verify: async () => true,
    git: {
      repo: 'org/sample',
      prefixes,
      files: async () => sources,
      snapshot: async () => snapshot,
      review: async (number) => ({ number, sha: 'commit', diff: 'review' }),
      publish: async (task) => {
        prIds.push(task.pr?.number);
        return { number: 123, url: 'test-link' };
      },
    },
  });
  const tasks = createTasks({ store, models, work, discord: { send: async () => {} } });
  const send = (id, text) => tasks.receive({ thread: 'thread', actor: 'member', writer: true, id, text });
  await send('a', 'OpenAI로 테스트를 추가하고 Draft PR까지 만들어 줘');
  await send('b', 'Claude한테 실패 경로도 검토해 달라고 해줘');
  await send('c', '타임아웃 케이스도 추가해 줘');
  assert.deepEqual(prIds, [undefined, 123]);
  assert.deepEqual(executed, ['openai', 'openai', 'claude', 'openai', 'openai']);
  assert.equal(store.get('thread').pr.number, 123);
});

test('크기 또는 모드 제한으로 목록에서 제외된 파일도 새 파일로 덮어쓰지 않는다', () => {
  const tree = { ...snapshot, existing: new Set([regression.path]) };
  assert.throws(() => editFiles([regression], sources, tree, prefixes), /edit mismatch/);
});

test('Expo 화면을 읽을 때 프로필과 민감 경로를 검사하고 변경 권한은 확장하지 않는다', async () => {
  const page = 'apps/user/app/(tabs-user)/diaries/[id].tsx';
  const paths = [
    page,
    'apps/user/app/(auth)/login.tsx',
    'apps/user/app/(tabs)/../test.tsx',
    'apps/care/app/(tabs-care)/profile.tsx',
    'apps/user/app/(tabs)/[token].tsx',
    'apps/user/app/(tabs)/test.sh',
  ];
  const tree = paths.map((path) => ({ path, sha: 'blob', size: 100, mode: '100644' }));
  const git = await github(
    { TASK_REPOSITORY: 'org/Front', TASK_BASE: 'main', TASK_PATHS: 'apps/user/' },
    async (path) => {
      if (path.startsWith('/git/ref/')) return { object: { sha: 'a' } };
      if (path.startsWith('/git/commits/')) return { tree: { sha: 'b' } };
      if (path.startsWith('/git/trees/')) return { tree };
      if (path.startsWith('/git/blobs/'))
        return { content: Buffer.from('export default Page').toString('base64') };
      throw Error('unexpected');
    },
  );
  const snap = await git.snapshot({}, AbortSignal.timeout(1000));
  assert.deepEqual(
    snap.entries.map((entry) => entry.path),
    [page],
  );
  const files = await git.files(snap, [page], AbortSignal.timeout(1000));
  assert.equal(files[page], 'export default Page');
  assert.throws(
    () => editFiles([{ path: page, before: 'Page', after: 'NewPage' }], files, snap, git.prefixes),
    /invalid edit/,
  );
});

test('CI는 전체 검사 완료 시에만 성공·실패·기타 건수를 구분한다', async () => {
  const result = { check_runs: [], total_count: 3 };
  const git = await github(
    { TASK_REPOSITORY: 'org/Front', TASK_BASE: 'main', TASK_PATHS: 'apps/' },
    async () => result,
  );
  const read = () => git.checks('a', AbortSignal.timeout(1000));
  assert.equal(await read(), null);
  result.check_runs = ['success', 'failure', 'skipped'].map((conclusion) => ({
    status: 'completed',
    conclusion,
  }));
  assert.match(await read(), /실패.*성공 1개.*필요 1개.*기타 1개/);
  result.check_runs[1].status = 'in_progress';
  assert.equal(await read(), null);
  result.check_runs = [{ status: 'completed', conclusion: 'success' }];
  assert.equal(await read(), null);
  result.total_count = 1;
  assert.match(await read(), /통과/);
});

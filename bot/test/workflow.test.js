import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../store.js';
import { createTasks } from '../tasks.js';
import { createWorker } from '../work.js';
import { registry } from '../repositories.js';
import { intent } from '../policy.js';
import { github, githubPermissions } from '../github.js';

const repo = 'demo-team/demo-server';
const path = 'src/stats.js';
const source = 'if (!rows) throw Error()';
const sha = 'a'.repeat(40);
const deployed = 'b'.repeat(40);
const read = { tool: 'feature.read', paths: [path] };
const change = { path, before: 'throw Error()', after: 'return 0' };
const regression = { path: 'test/stats.test.js', before: '', after: 'assert.equal(stats(), 0)' };
const fix = { edits: [change] };

function fixture(t, responses, options = {}) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [],
    calls = [],
    inputs = [],
    writes = [],
    tests = [];
  const entries = options.entries ?? [{ path }];
  const stages = [];
  const record = store.record;
  store.record = (thread, event) => {
    if (event.action === 'step') stages.push(event.name);
    record(thread, event);
  };
  const models = {
    select: (provider) => provider || 'openai',
    execute: async (_, prompt, data) => {
      inputs.push(structuredClone({ prompt, ...data }));
      const response = responses.shift();
      if (!response) throw new Error('unexpected model request');
      return typeof response === 'string' ? response : JSON.stringify(response);
    },
  };
  const repositories = registry(
    {
      TASK_ORG: 'demo-team',
      PUBLIC_REPOS_ONLY: 'true',
      INCIDENT_REPOSITORY: repo,
    },
    models,
    async () => [
      { name: 'demo-server', full: repo, base: 'main' },
      { name: 'demo-hidden', full: 'demo-team/demo-hidden', base: 'main', private: true },
    ],
  );
  const git = {
    repo,
    base: 'main',
    prefixes: ['src/', 'test/'],
    snapshot: async () => {
      calls.push('snapshot');
      return { sha, baseSha: sha, entries };
    },
    files: async (_, [file]) => {
      calls.push(file);
      if (file === 'src/contact.js') throw new Error('sensitive file');
      return { [file]: source };
    },
    publish: async (task, snapshot, changes, artifactId) => {
      calls.push('publish');
      writes.push({ previous: task.pr?.number, changes, artifactId });
      return { number: 7, url: 'draft/7', sha: snapshot.sha };
    },
  };
  const verify = async (input) => {
    calls.push('verify');
    tests.push([input.sha, Object.keys(input.changes)]);
    return options.verify ? options.verify(input, store) : true;
  };
  const work = createWorker({
    models,
    git,
    verify: options.unverified ? null : verify,
    publishEnabled: !options.noTarget && !options.unverified,
  });
  const tasks = createTasks({
    repositories,
    store,
    models,
    work,
    autoPublish: options.autoPublish ?? true,
    autoFix: options.autoFix ?? false,
    discord: { send: async (_, text) => sent.push(text) },
    readHttp: options.readHttp,
    readGrafana: async () => {
      calls.push('grafana');
      return 'Grafana 활성 알림 1건';
    },
    readSentry: async () => {
      calls.push('sentry');
      if (options.sentryFailure) throw new Error('private endpoint');
      return 'Sentry 수신 0건';
    },
    readCloudflare: async () => {
      calls.push('cloudflare');
      return '터널 상태';
    },
  });
  let id = 0;
  const send = (text, extra = {}) =>
    tasks.receive({
      id: String(++id),
      thread: 'thread',
      actor: 'user',
      writer: true,
      mentioned: true,
      text,
      ...extra,
    });
  return { store, send, calls, inputs, sent, stages, writes, tests };
}

test('코드 접근 질문에서 공개 저장소만 안내하고 선택한 저장소의 실제 목록을 모델 없이 확인한다', async (t) => {
  const f = fixture(t, [], { unverified: true });
  await f.send('기존 코드 접근 가능해?', { writer: false });
  assert.match(f.sent.at(-1), /어느 저장소.*\n.*demo-server/);
  assert.doesNotMatch(f.sent.at(-1), /demo-hidden/);
  await f.send('demo-server', { writer: false });
  assert.deepEqual(f.calls, ['snapshot']);
  assert.equal(f.inputs.length, 0);
  assert.match(
    f.sent.at(-1),
    /demo-server · main · aaaaaaaa\n.*1개\n.*조회와 수정안 요청 가능\n격리 검증 미설정.*\n.*꺼짐/,
  );
  assert.equal(f.store.get('thread').repo, repo);
  await f.send('demo-hidden 기존 코드 접근 가능해?', { thread: 'other' });
  assert.match(f.sent.at(-1), /비공개 스레드/);
  assert.deepEqual(f.calls, ['snapshot']);
});

test('프로젝트 변경 가능성은 저장소를 먼저 묻고 원래 질문을 이어서 읽기만 한다', async (t) => {
  const f = fixture(t, ['원문을 첨부해 주세요', read, 'src/stats.js에서 확인했습니다']);
  const question = '최근 배포한 통계 화면에서 빈 항목을 제거할 수 있어?';
  await f.send(question);
  assert.match(f.sent.at(-1), /어느 저장소/);
  assert.deepEqual(f.inputs, []);
  await f.send('demo-server');
  assert.ok(f.inputs[0].request.includes(question));
  assert.match(f.inputs[1].prompt, /아직 소스를 확인하지 않았다/);
  assert.doesNotMatch(f.inputs.at(-1).prompt, /아직 소스를 확인하지 않았다/);
  assert.deepEqual(f.calls, ['snapshot', path]);
  assert.match(f.sent.at(-1), /demo-server · aaaaaaaa/);
  assert.doesNotMatch(f.sent.join(' '), /첨부/);
  assert.equal(f.store.get('thread').publish, false);
});

test('일반 질문도 근거가 필요하면 모델이 저장소 지정을 요청하고 서버가 조회 권한을 확인한다', async (t) => {
  const f = fixture(t, [{ needsRepository: true }, read, 'src/stats.js를 확인했습니다']);
  const question = '통계가 비어 있을 땐 뭘 보여줘?';
  await f.send(question);
  assert.match(f.inputs[0].prompt, /needsRepository/);
  assert.match(f.sent.at(-1), /어느 저장소/);
  assert.doesNotMatch(f.sent.at(-1), /demo-hidden/);
  await f.send('demo-hidden');
  assert.match(f.sent.at(-1), /비공개 스레드/);
  assert.deepEqual(f.calls, []);
  await f.send('demo-server');
  assert.ok(f.inputs[1].request.includes(question));
  assert.deepEqual(f.calls, ['snapshot', path]);
  assert.equal(f.writes.length, 0);
});

test('조사 중 소스를 읽기 전에 계속 일반론을 답하면 한 번만 재시도하고 대상을 좁혀 묻는다', async (t) => {
  const f = fixture(t, [{ question: '원문 첨부 부탁드립니다' }, '원문이 없어 확인하지 못합니다']);
  await f.send('demo-server 통계 코드 확인해 줘');
  assert.equal(f.inputs.length, 2);
  assert.deepEqual(f.calls, ['snapshot']);
  assert.match(f.sent.at(-1), /기능 이름이나 경로/);
  assert.doesNotMatch(f.sent.join(' '), /원문/);
});

test('명시한 두 서비스의 결과를 확보하고 AI가 추가로 경로 검색과 코드 조회를 선택하면 검증 후 같은 Draft PR을 갱신한다', async (t) => {
  const f = fixture(t, [{ tool: 'feature.find', query: 'stats' }, read, fix, read, fix]);
  await f.send('demo-server에서 Sentry와 Grafana 오류를 대조하고 관련 코드 수정해 줘');
  assert.deepEqual(f.stages, [
    'grafana',
    'sentry',
    'feature.snapshot',
    'feature.find',
    'feature.read',
    'feature.patch',
    'verify.tests',
    'feature.publish',
  ]);
  assert.deepEqual(f.calls, ['grafana', 'sentry', 'snapshot', path, 'verify', 'publish']);
  assert.deepEqual(
    f.sent.filter((line) => line.startsWith('진행 중 · ')),
    [
      '진행 중 · Grafana 알림 확인',
      '진행 중 · Sentry 오류 확인',
      '진행 중 · 기준 커밋과 허용된 파일 확인',
      '진행 중 · 기능 관련 파일 검색',
      '진행 중 · 기능 관련 소스 확인',
      '진행 중 · 변경 범위와 원문 확인',
      '진행 중 · 변경 후 격리 테스트 실행',
      '진행 중 · 검증한 변경을 Draft PR로 발행',
    ],
  );
  assert.deepEqual(f.inputs[0].observed, { grafana: 'Grafana 활성 알림 1건', sentry: 'Sentry 수신 0건' });
  assert.deepEqual(
    f.inputs[0].tools.map((v) => v.tool),
    ['feature.find', 'feature.read'],
  );
  assert.equal(f.inputs[2].sources[path], source);
  assert.equal(f.writes[0].changes[path], 'if (!rows) return 0');
  assert.equal(f.store.get('thread').pr.number, 7);
  assert.match(f.sent.at(-1), /Draft PR draft\/7/);
  await f.send('결과가 비어 있을 때 처리도 추가해 줘');
  assert.deepEqual(
    f.writes.map((entry) => entry.previous),
    [undefined, 7],
  );
});

test('등록 사용자가 HTTP 오류와 소스 분석을 함께 요청하면 지정한 기간의 집계와 허용된 코드만 읽는다', async (t) => {
  const reads = [];
  const f = fixture(t, [read, 'src/stats.js를 확인했습니다'], {
    readHttp: async (_, minutes) => {
      reads.push(minutes);
      return '5xx 2건 (1.00%)';
    },
  });
  await f.send('demo-server에서 최근 1시간 Grafana HTTP 오류율과 관련 코드 원인을 확인해 줘', {
    writer: false,
  });
  assert.deepEqual(reads, [60]);
  assert.deepEqual(f.calls, ['snapshot', path]);
  assert.deepEqual(f.inputs[0].observed, { 'grafana.http': '5xx 2건 (1.00%)' });
  assert.deepEqual(f.inputs.at(-1).sources, { [path]: source });
  assert.equal(f.writes.length, 0);
});

test('AI가 추가 근거를 고를 때 직접 실패한 서비스의 응답과 민감한 파일은 전달하지 않는다', async (t) => {
  const entries = Array.from({ length: 850 }, (_, i) => ({ path: 'src/file' + i + '.js' }));
  entries.push({ path }, { path: 'src/contact.js' });
  const f = fixture(
    t,
    [
      { tool: 'sentry' },
      { tool: 'grafana' },
      { tool: 'feature.find', query: 'STATS' },
      { tool: 'feature.read', paths: ['src/contact.js', path] },
      'src/stats.js에서 빈 입력을 확인했습니다',
    ],
    { entries, sentryFailure: true },
  );
  await f.send('demo-server 통계 조회 흐름은 어떻게 돼?', { writer: false });
  assert.equal(f.inputs[0].files.total, 852);
  assert.ok(!f.inputs[0].files.paths.includes(path));
  assert.deepEqual(f.inputs[3].files.paths, [path]);
  assert.deepEqual(f.inputs.at(-1).sources, { [path]: source });
  assert.deepEqual(f.inputs.at(-1).skipped, [{ path: 'src/contact.js', reason: 'sensitive file' }]);
  assert.match(f.inputs.at(-1).observed.sentry, /조회 실패/);
  assert.doesNotMatch(JSON.stringify([f.inputs, f.sent]), /private endpoint/);
  assert.match(f.sent.at(-1), /demo-server · aaaaaaaa\nsrc\/stats/);
  assert.equal(f.writes.length + f.tests.length, 0);
});

test('작성자 권한이나 격리 검증기가 없으면 소스와 수정 방향만 확인한다', async (t) => {
  for (const unverified of [false, true]) {
    const f = fixture(t, [read, 'src/stats.js의 빈 입력 처리를 확인하세요'], { unverified });
    await f.send('demo-server의 빈 입력 처리 구현해 줘', { writer: unverified });
    assert.deepEqual(f.calls, ['snapshot', path]);
    assert.match(f.sent.at(-1), unverified ? /격리 검증 환경이 없어/ : /변경 권한이 없어/);
    assert.match(f.sent.at(-1), /src\/stats/);
    assert.equal(f.store.get('thread').state, 'ready');
  }
  const member = fixture(t, []);
  await member.send('demo-server 코드를 수정해 줘', { writer: false, memberOnly: true });
  assert.match(member.sent.at(-1), /등록된 사용자/);
  assert.deepEqual(member.calls, []);
});

test('PR 제외, 발행 미허용, 검증 실패 중 하나만 있어도 쓰지 않는다', async (t) => {
  for (const [text, options] of [
    ['PR 없이 테스트를 추가해 줘', {}],
    ['코드 수정해 줘', { noTarget: true }],
    ['코드 수정해 줘', { verify: () => false }],
    ['코드 수정해 줘', { autoPublish: false }],
  ]) {
    const f = fixture(t, [read, fix], options);
    await f.send('demo-server ' + text);
    assert.deepEqual(f.calls, ['snapshot', path, 'verify'], text);
    assert.equal(f.writes.length, 0);
    assert.equal(f.store.get('thread').pr, undefined);
  }
});

test('검증 중 작성자가 바로 발행을 취소하면 진행 중인 검증 결과만 보낸다', async (t) => {
  const started = Promise.withResolvers(),
    done = Promise.withResolvers();
  const f = fixture(t, [read, fix], {
    verify: () => {
      started.resolve();
      return done.promise;
    },
  });
  const run = f.send('demo-server에서 통계 오류 고쳐 줘');
  await started.promise;
  await f.send('PR 올리지 마');
  assert.match(f.sent.at(-1), /검증까지만/);
  done.resolve(true);
  await run;
  assert.equal(f.store.get('thread').publish, false);
  assert.equal(f.writes.length, 0);
  assert.match(f.sent.at(-1), /발행은 생략/);
});

function incident(f, evidence) {
  f.store.save({
    thread: 'thread',
    owner: null,
    version: 0,
    repo,
    history: [],
    state: 'ready',
    incident: { evidence },
  });
  return f.send('확인한 서버 예외를 재현하고 회귀 테스트와 수정안을 추가해 줘', {
    actor: 'monitor',
    writer: false,
    auto: true,
  });
}

test('자동 장애 수정은 허용된 경우에만 배포본과 기준 커밋에서 재현하고 수정본 검증 뒤 Draft PR을 연다', async (t) => {
  const evidence = { sha: deployed, frame: 'com.example.Stats.run(Stats.java:5)' };
  const f = fixture(t, [read, { edits: [regression, change] }], {
    autoFix: true,
    verify: ({ changes }) => Object.keys(changes).length !== 1,
  });
  await incident(f, evidence);
  assert.deepEqual(f.tests, [
    [deployed, []],
    [deployed, [regression.path]],
    [sha, []],
    [sha, [regression.path]],
    [sha, [regression.path, path]],
  ]);
  assert.equal(f.writes.length, 1);
  for (const [autoFix, proof] of [
    [false, evidence],
    [true, { sha }],
    [true, { frame: 'only' }],
    [true, { ...evidence, sha: 'invalid' }],
  ]) {
    const denied = fixture(t, [], { autoFix });
    await incident(denied, proof);
    assert.deepEqual(denied.calls, []);
  }
});

test('새 회귀 테스트가 없거나 검증 도중 복구 신호가 오면 장애 PR을 발행하지 않는다', async (t) => {
  const evidence = { sha: deployed, frame: 'Stats.java:5' };
  for (const withRegression of [true, false]) {
    const f = fixture(t, [read, withRegression ? { edits: [regression, change] } : fix], {
      autoFix: true,
      verify: ({ changes }, store) => {
        if (changes[path]) {
          const task = store.get('thread');
          task.incident.recovered = true;
          store.save(task);
        }
        return Object.keys(changes).length !== 1;
      },
    });
    await incident(f, evidence);
    assert.match(f.sent.at(-1), withRegression ? /복구 신호/ : /회귀 테스트/);
    assert.equal(f.writes.length, 0);
  }
});

test('확인 질문의 후속 응답에는 기존 수정 권한이 이어지지 않는다', async (t) => {
  const f = fixture(t, [{ question: '통계 범위를 알려 주세요' }, '기간을 확인했습니다']);
  await f.send('demo-server의 통계 코드를 수정해 줘');
  assert.equal(f.store.get('thread').state, 'waiting');
  assert.match(f.sent.at(-1), /수정 요청/);
  await f.send('이번 주');
  assert.equal(f.store.get('thread').state, 'ready');
  assert.equal(f.store.get('thread').publish, false);
  assert.equal(f.tests.length + f.writes.length, 0);
});

test('명령 실행, 직접 발행, 임의 URL, 제외한 서비스, 운영자 전용 도구, 범위 밖 파일과 중복 조회를 거절한다', async (t) => {
  for (const [text, calls, expected] of [
    ['코드 확인해 줘', [{ tool: 'shell', command: 'echo' }], []],
    ['코드 확인해 줘', [{ tool: 'feature.publish' }], []],
    ['코드 확인해 줘', [{ tool: 'grafana', url: 'https://invalid.example' }], []],
    ['Sentry 빼고 코드 확인해 줘', [{ tool: 'sentry' }], []],
    ['코드 확인해 줘', [{ tool: 'cloudflare' }], []],
    ['코드 확인해 줘', [{ tool: 'feature.read', paths: ['.env'] }], []],
    ['코드 확인해 줘', [{ tool: 'feature.read', paths: Array(7).fill(path) }], []],
    ['코드 확인해 줘', [read, read], [path]],
    ['코드 확인해 줘', [read, fix], [path]],
    ['코드 확인해 줘', [{ tool: 'feature.find', query: '', offset: -1 }], []],
    ['코드 확인해 줘', Array.from({ length: 9 }, (_, i) => ({ tool: 'feature.find', query: String(i) })), []],
  ]) {
    const f = fixture(t, calls);
    await f.send('demo-server ' + text);
    assert.deepEqual(f.calls, ['snapshot', ...expected]);
    assert.match(f.sent.at(-1), /허용된 조회|허용된 파일|조회 범위|반복|응답 형식/);
    assert.equal(f.store.get('thread').state, 'ready');
  }
});

test('조회와 검증을 구분하고 명시적인 변경 요청만 자동 발행 대상으로 삼는다', () => {
  for (const input of [
    '기존 코드 접근 가능해?',
    '코드 수정하지 마',
    'MR #15 검토해 줘',
    '코드 변경안 작성해 줘',
    '코드 수정안 만들어 줘',
    '코드 수정 방법 알려줘',
    'fix/example 브랜치에서 코드 분석해 줘',
    '코드 변경 검토만 해줘',
    '“코드 고쳐 줘”',
    'PR 만들 수 있어?',
    '코드 수정 예시를 만들어 줘',
  ])
    assert.equal(intent(input).write, false, input);
  assert.equal(intent('MR #15 검토해 줘').pr, 15);
  assert.equal(intent('테스트 추가하고 MR 올려 줘').publish, true);
  for (const input of [
    'PR 없이 테스트를 추가해 줘',
    '발행하지 마',
    'MR은 보류',
    'PR 올리지 마',
    '검증까지만 해 줘',
  ])
    assert.equal(intent(input).noPublish, true, input);
  assert.equal(intent('demo-server 로그인 흐름이 어떻게 돼?', true).action, 'inspect');
});

test('GitHub 파일 조회와 PR 검토, 검사에 해당하는 읽기 권한만 요청한다', () => {
  for (const endpoint of ['/git/ref/heads/main', '/git/commits/example', '/git/blobs/example'])
    assert.deepEqual(githubPermissions(endpoint, 'GET'), { contents: 'read' });
  assert.deepEqual(githubPermissions('/pulls/15/files?per_page=100', 'GET'), { pull_requests: 'read' });
  assert.deepEqual(githubPermissions('/commits/abc/check-runs?per_page=100', 'GET'), { checks: 'read' });
  assert.deepEqual(githubPermissions('/pulls', 'POST'), { contents: 'write', pull_requests: 'write' });
});

test('소유 조직과 이름이 일치하는 safori-bot 앱이 아니면 GitHub에 변경을 전송하지 않는다', async () => {
  const env = { TASK_REPOSITORY: repo, TASK_BASE: 'main', TASK_PATHS: 'src/' };
  for (const app of [
    null,
    { slug: 'other', owner: { login: 'demo-team' } },
    { slug: 'safori-bot', owner: { login: 'unrelated' } },
  ]) {
    let calls = 0;
    const git = await github(
      env,
      async () => {
        calls++;
      },
      app && (async () => app),
    );
    await assert.rejects(
      git.publish(
        { thread: '123' },
        { sha, baseSha: sha },
        { [path]: source },
        'record',
        AbortSignal.timeout(1000),
        () => {},
      ),
      /publisher/,
    );
    assert.equal(calls, 0);
  }
});

test('익명 GitHub API의 요청 한도를 설치 권한과 구분하고 오류 본문은 노출하지 않는다', async (t) => {
  const reset = Math.ceil(Date.now() / 1000) + 100;
  let blocked = true;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('private data', {
        status: 403,
        headers: { 'x-ratelimit-remaining': blocked ? '0' : '5', 'x-ratelimit-reset': String(reset) },
      }),
  );
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [];
  const repositories = registry({ TASK_ORG: 'demo-team', PUBLIC_REPOS_ONLY: 'true' }, {});
  const tasks = createTasks({
    store,
    repositories,
    discord: { send: (thread, message) => sent.push(message) },
  });
  for (const id of ['first', 'second']) {
    await tasks.receive({ thread: 'test', id, actor: 'user', text: 'demo-server 코드 접근 가능해?' });
    blocked = false;
  }
  assert.match(sent[0], /한도/);
  assert.ok(sent[0].includes('<t:' + reset + ':R>'));
  assert.match(sent[1], /403.*권한/);
  assert.doesNotMatch(sent.join(''), /private data/);
});

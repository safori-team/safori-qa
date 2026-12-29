import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { github } from '../github.js';
import { sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { createSentryDrafts } from '../sentry-drafts.js';
import { planLoginTest } from '../sentry-login-test.js';
import { sentryReporter, checksEnabled } from '../sentry-report.js';
import { openStore } from '../store.js';

const channel = '20000000000000001';
const origin = '20000000000000002';
const sender = '20000000000000003';
const repeated = '20000000000000004';
const repo = 'safori-team/SAFORI-Front';
const path = 'apps/user/__tests__/login-fail-reason.test.tsx';
const mockTest = readFileSync(new URL('fixtures/login-fail-reason.test.tsx.txt', import.meta.url), 'utf8');
const blob = '3e545c6d6f3b0bd8cb079dda65a2854a4921a679';
const base = 'cdc87666' + 'a'.repeat(32);
const peer = '6f130227' + 'b'.repeat(32);
const head = 'c'.repeat(40);
const command = '테스트 전용 Draft PR 올려줘';
const operator = { author: { id: 'ops' } };
const env = {
  TASK_ORG: 'safori-team',
  TASK_REPOSITORY: repo,
  TASK_BASE: 'dev',
  TASK_PATHS: 'apps/user/__tests__/',
  GITHUB_APP_ID: '1',
  SENTRY_READ_TOKEN: 'fake',
  SENTRY_ORG: 'example',
  ALERT_ENV: 'alpha',
  DISCORD_GUILD_ID: 'guild',
  DISCORD_SENTRY_PRODUCTION_CHANNELS: channel,
  DISCORD_SENTRY_AUTHOR_ID: sender,
  DISCORD_SENTRY_DRAFT_REPOS: JSON.stringify({ app: repo }),
};

async function fixture(t, overrides = {}) {
  const settings = { ...env, ...overrides };
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [],
    writes = [],
    checks = [],
    events = [],
    threads = new Map();
  const state = {
    details: {
      method: 'POST',
      path: '/v1/api/auth/sign-in',
      status: '400',
      code: '4052',
      version: '1.2.3',
      build: '47',
    },
    front: { fields: true, screen: true, reporting: true },
    server: { fields: true, lookup: true },
    blob,
    source: mockTest,
    base,
    snapshotBase: base,
    peer,
    checkHead: head,
    liveHead: head,
    pullReads: 0,
    annotations: false,
    annotationReads: [],
    recentCount: 3,
    modelCalls: 0,
    serverReads: 0,
  };
  const pr = {
    draft: true,
    state: 'open',
    number: 7,
    html_url: 'https://github.com/' + repo + '/pull/7',
    user: { type: 'Bot', login: 'safori-bot[bot]' },
    head: { sha: head, ref: 'feat/task-' + origin, repo: { full_name: repo } },
    base: { ref: 'dev', repo: { full_name: repo } },
    changed_files: 1,
    additions: 17,
    deletions: 0,
  };
  // GitHub 경계만 대체한다. 실제 발행 코드가 검사하는 브랜치, 변경 파일, PR 본문과 CI 커밋을 검증한다.
  async function api(url, signal, method = 'GET', data) {
    signal.throwIfAborted();
    if (method !== 'GET') writes.push({ url, method, data });
    if (url === '/git/blobs/' + state.blob) return { content: Buffer.from(state.source).toString('base64') };
    if (url === '/git/ref/heads/dev') return { object: { sha: state.base } };
    if (url === '/git/ref/heads/' + pr.head.ref) return { object: { sha: head } };
    if (url === '/git/commits/' + state.snapshotBase) return { tree: { sha: 'original' } };
    if (url === '/git/trees') return { sha: 'modified' };
    if (url === '/git/commits') return { sha: head };
    if (url === '/git/refs') return {};
    if (url === '/pulls') {
      if (state.lost) throw new Error('response lost');
      return pr;
    }
    if (url.startsWith('/pulls?'))
      return state.unrelatedPR ? [{ ...pr, head: { ...pr.head, sha: base } }] : [pr];
    if (url === '/pulls/7') {
      state.pullReads++;
      return { ...pr, head: { ...pr.head, sha: state.liveHead } };
    }
    if (url.endsWith('/check-runs?per_page=100')) {
      checks.push(url);
      const success = { head_sha: state.checkHead, status: 'completed', conclusion: 'success' };
      if (!state.annotations) return { total_count: 1, check_runs: [success] };
      const jobs = [160643027079, 160643026674].map((id, index) => ({
        ...success,
        id,
        name: index ? '린트 & 타입체크' : '테스트 실행',
        app: { slug: 'github-actions' },
        html_url: 'https://github.com/' + repo + '/actions/runs/123/job/' + id,
        output: { annotations_count: index ? 1 : 2 },
      }));
      return { total_count: jobs.length, check_runs: jobs };
    }
    if (
      state.annotations &&
      /^\/check-runs\/(160643027079|160643026674)\/annotations\?per_page=100$/.test(url)
    ) {
      state.annotationReads.push(url);
      const rows = [{ annotation_level: 'warning', message: 'private-warning' }];
      if (url.includes('160643027079'))
        rows.push({ annotation_level: 'failure', message: 'Process completed with exit code 1.' });
      return rows;
    }
    throw new Error('Unexpected GitHub request ' + url);
  }
  const git = await github(env, api, async () => ({ slug: 'safori-bot', owner: { login: env.TASK_ORG } }));
  git.snapshot = async () => ({
    sha: state.snapshotBase,
    baseSha: state.snapshotBase,
    entries: [{ path, sha: state.blob }],
    login: state.front,
  });
  git.recentCommits = async () => [{ sha: 'aabbccdd', date: '2026-12-22T00:00:00Z' }];
  const repositories = {
    sentryTarget: async (name) => {
      if (name !== repo) throw Error('unknown repo');
      return git;
    },
    sentryPeer: async () => ({
      repo: 'safori-team/SAFORI-Server',
      snapshot: async () => {
        state.serverReads++;
        const sha = state.changePeer && state.serverReads > 2 ? head : state.peer;
        return { sha, entries: [], login: state.server };
      },
    }),
  };
  const models = {
    select: () => 'mock',
    execute: async () => {
      state.modelCalls++;
      return '일반 질문';
    },
  };
  const drafts = createSentryDrafts({
    env: settings,
    store,
    models,
    repositories,
    evidence: async (_, routes, issue, card, signal, options) => {
      signal.throwIfAborted();
      events.push([issue, card.environment, Boolean(options?.recent)]);
      if (!options) state.onRecheck?.();
      return {
        repo: routes.app,
        login: true,
        mismatch: false,
        loginProof: { bothFields: true, alpha: true, noReleaseLink: true },
        details: { ...state.details },
        stats: {
          count: 75,
          recent: {
            end: '2026-12-23T00:00:00Z',
            count: state.recentCount,
            hourCount: state.recentCount ? 1 : 0,
            userCount: state.recentCount ? 2 : 0,
            versions: state.recentCount ? [{ version: '1.2.3', count: state.recentCount }] : [],
          },
        },
      };
    },
  });
  const handle = sentryDiscord({
    config: sentryDiscordSettings(env),
    store,
    drafts,
    models,
    access: { users: ['writer', 'ops', 'ops2'], writers: ['writer'], operators: ['ops', 'ops2'] },
    readGrafana: async () => 'Grafana 조회 성공 · 활성 알림 없음',
    readHttp: async () => 'Grafana Tempo · alpha · 최근 1시간',
  });
  const client = { user: { id: '42' }, channels: { fetch: async (id) => threads.get(id) } };
  const card = (id = origin) => ({
    client,
    id,
    guildId: 'guild',
    channelId: channel,
    author: { id: sender, bot: true },
    embeds: [
      {
        title: 'AxiosError',
        description: 'Request failed with status code 400',
        url: 'https://example.sentry.io/issues/123/',
        fields: [
          { name: 'Environment', value: 'user-testflight-alpha' },
          { name: 'User', value: 'hidden@example.invalid' },
        ],
      },
    ],
    startThread: async () => {
      const thread = {
        id,
        guildId: 'guild',
        parentId: channel,
        type: 11,
        isThread: () => true,
        sendTyping: async () => {},
        send: async (text) => {
          sent.push(text);
          return { id: 'receipt' };
        },
        messages: { edit: async () => {} },
      };
      threads.set(id, thread);
      return thread;
    },
  });
  const alert = (id) => handle(card(id));
  let serial = 0;
  const ask = (text = command, patch = {}) =>
    handle({
      client,
      id: 'q' + ++serial,
      guildId: 'guild',
      channelId: origin,
      channel: threads.get(origin),
      content: '<@42> ' + text,
      author: { id: 'writer' },
      mentions: { users: new Map([['42', { id: '42' }]]) },
      ...patch,
    });
  const tick = sentryReporter({
    store,
    drafts,
    enabled: checksEnabled(settings),
    allowWatch: settings.SENTRY_REPORT_CHECKS == null,
    resolveThread: async (id) => threads.get(id),
  });
  await alert();
  return { state, store, git, sent, writes, checks, events, threads, card, alert, ask, tick };
}

test('TestFlight 4052 진단과 수정 제안은 읽기만 하고 작성자 요청에 테스트 하나만 발행한 뒤 CI를 추적한다', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.events, [['123', 'user-testflight-alpha', true]]);
  assert.match(f.sent.join('\n'), /Grafana Tempo · alpha/);
  const diagnosis = f.sent.at(-1);
  assert.match(diagnosis, /HTTP 400 \/ 4052/);
  assert.match(diagnosis, /POST \/v1\/api\/auth\/sign-in.*user-testflight-alpha/);
  assert.match(diagnosis, /최근 24시간.*3건.*최근 1시간 1건/);
  assert.match(diagnosis, /필드명.*일치/);
  assert.match(diagnosis, /비밀번호.*불일치.*4053/);
  assert.match(diagnosis, /테스트 전용 Draft PR 올려줘/);
  assert.match(diagnosis, /cdc87666.*6f130227/);
  await f.ask('각 repo에 접근할 수 있는 권한을 줬던거 같은데? 수정 제안해줘');
  assert.match(f.sent.at(-1), /401만 실행/);
  await f.ask('분석해서 Draft PR을 올려');
  assert.match(f.sent.at(-1), /보류/);
  await f.ask('테스트만으로는 Draft PR 올려줘');
  await f.ask('테스트 전용 Draft PR 올려줘. 앱 코드도 수정해줘');
  assert.equal(f.writes.length, 0);
  await Promise.all([f.ask(), f.ask()]);
  assert.deepEqual(
    f.writes.map((x) => x.url),
    ['/git/trees', '/git/commits', '/git/refs', '/pulls'],
  );
  const [tree, commit, ref, pull] = f.writes.map((x) => x.data);
  assert.deepEqual(
    tree.tree.map((x) => x.path),
    [path],
  );
  assert.match(tree.tree[0].content, /code: 4052/);
  assert.match(tree.tree[0].content, /axiosErrorWithStatus\(401\)/);
  assert.match(commit.message, /^test: /);
  assert.deepEqual(commit.parents, [base]);
  assert.equal(ref.ref, 'refs/heads/feat/task-' + origin);
  assert.equal(pull.base, 'dev');
  assert.equal(pull.draft, true);
  assert.match(pull.body, /테스트만/);
  assert.equal(f.store.get(origin).sentry.testOnly, true);
  assert.equal(f.store.get(origin).pr.sha, head);
  assert.match(f.sent.at(-1), /Draft PR.*pull\/7[\s\S]*CI/);
  assert.equal(f.events.at(-1)[2], false);
  await f.tick();
  await f.tick();
  assert.equal(f.checks.length, 1);
  assert.match(f.sent.at(-1), /CI 통과.*cccccccc/);
  await f.ask('CI 결과 확인해줘');
  assert.match(f.sent.at(-1), /CI 통과.*cccccccc/);
  assert.deepEqual(f.checks, Array(2).fill('/commits/' + head + '/check-runs?per_page=100'));
  await f.ask();
  assert.match(f.sent.at(-1), /중복 발행하지 않았습니다/);
  await f.ask('수정 제안해줘');
  assert.match(f.sent.at(-1), /기존 Draft PR.*pull\/7/);
  assert.doesNotMatch(f.sent.at(-1), /테스트 전용 Draft PR 올려줘/);
  await f.ask('다시 수정해 줘');
  await f.alert(repeated);
  assert.equal(f.threads.size, 1);
  assert.equal(f.writes.length, 4);
  assert.equal(f.state.modelCalls, 0);
  assert.doesNotMatch(f.sent.join('\n'), /hidden@|private-login|__tests__|axiosErrorWithStatus|\.tsx/);
});

test('이벤트가 바뀌어도 테스트에 한정한 불명확한 요청을 일반 수정으로 확대하지 않는다', async (t) => {
  const f = await fixture(t);
  f.state.details.path = '/v1/api/auth/sign-up';
  for (const request of [
    '테스트 전용 Draft PR 올려줘~',
    '테스트 전용으로 Draft PR 올려줘',
    '테스트 코드만 Draft PR 올려줘',
  ]) {
    await f.ask(request);
    assert.match(f.sent.at(-1), /변경하지 않았습니다.*테스트 전용 Draft PR/);
  }
  assert.equal(f.events.length, 1);
  assert.equal(f.state.modelCalls, 0);
  assert.equal(f.writes.length, 0);
});

test('운영자 단독 권한, 멘션 누락, 타인 멘션, 채널 추정, 다른 스레드에는 발행하지 않는다', async (t) => {
  const f = await fixture(t);
  const users = new Map([
    ['42', { id: '42' }],
    ['99', { id: '99' }],
  ]);
  users.some = (fn) => [...users.values()].some(fn);
  const channelPost = {
    channelId: channel,
    channel: { id: channel, isThread: () => false },
    reply: async () => {},
  };
  for (const patch of [
    { author: { id: 'ops' } },
    { author: { id: 'guest' } },
    { mentions: { users: new Map() } },
    { content: command },
    { content: '> <@42> ' + command },
    { mentions: { users } },
    { channelId: repeated },
    { channel: { ...f.threads.get(origin), type: 12 } },
    { guildId: 'other' },
    channelPost,
  ])
    await f.ask(command, patch);
  assert.equal(f.events.length, 1);
  await f.alert(repeated);
  assert.deepEqual(f.events[1], ['123', 'user-testflight-alpha', true]);
  await f.ask(command, {
    ...channelPost,
    reference: { messageId: repeated, channelId: channel },
    fetchReference: async () => f.card(repeated),
  });
  assert.match(f.sent.at(-1), /변경 명령/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.events.length, 2);
  await f.ask(command, { ...channelPost, reference: { messageId: origin, channelId: channel } });
  assert.equal(f.writes.filter((x) => x.url === '/pulls').length, 1);
});

for (const request of ['수정 제안해줘', '각 repo에 접근할 수 있는 권한을 줬던거 같은데? 수정 제안해줘']) {
  test('운영자 본인이 확인한 로그인 테스트만 한 번 발행한다 · ' + request, async (t) => {
    const f = await fixture(t);
    await f.ask(request, operator);
    assert.match(f.sent.at(-1), /401만 실행/);
    assert.equal(f.writes.length, 0);
    const edit = planLoginTest(path, mockTest, f.state.details);
    await f.ask(command, operator);
    assert.deepEqual(
      f.writes.map((entry) => entry.url),
      ['/git/trees', '/git/commits', '/git/refs', '/pulls'],
    );
    assert.deepEqual(f.writes[0].data.tree, [
      { path, mode: '100644', type: 'blob', content: mockTest.replace(edit.before, () => edit.after) },
    ]);
    assert.equal(f.writes[3].data.draft, true);
    const saved = f.store.get(origin);
    assert.equal(saved.sentry.testOnly, true);
    assert.equal(saved.pr.sha, head);
    await f.ask(command, operator);
    await f.ask('앱 코드도 수정해줘', operator);
    assert.deepEqual(f.store.get(origin).pr, saved.pr);
    assert.equal(f.writes.length, 4);
    assert.equal(f.state.modelCalls, 0);
  });
}

test('운영자가 확인한 제안은 15분 뒤 만료되며 같은 스레드에서 다시 확인하면 발행할 수 있다', async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.ask('수정 제안해줘', operator);
  now += 15 * 60000;
  await f.ask(command, operator);
  assert.equal(f.writes.length, 0);
  await f.ask('수정 제안해줘', operator);
  await f.ask(command, operator);
  assert.equal(f.writes.filter((x) => x.url === '/pulls').length, 1);
});

test('운영자는 같은 스레드의 다른 운영자나 작성자가 받은 제안을 발행할 수 없다', async (t) => {
  const f = await fixture(t);
  for (const id of ['writer', 'ops2']) {
    await f.ask('수정 제안해줘', { author: { id } });
    assert.match(f.sent.at(-1), /401만 실행/);
    await f.ask(command, operator);
    assert.equal(f.writes.length, 0, id);
    assert.equal(f.store.get(origin).pr, undefined, id);
  }
});

test('운영자 제안 이후 이벤트나 검토 커밋이 바뀌거나 작업이 중단되면 새 제안 없이 발행하지 않는다', async (t) => {
  const changes = {
    '다른 빌드': (f) => (f.state.details.build = '48'),
    '다른 발생 시각': (f) => (f.state.details.occurredAt = '2026-12-23T00:02:00Z'),
    '최종 조회 중 재발': (f) =>
      (f.state.onRecheck = () => (f.state.details.occurredAt = '2026-12-23T00:03:00Z')),
    '다른 API': (f) => (f.state.details.path = '/v1/api/auth/sign-up'),
    // 발행 시점의 기준 브랜치와 스냅샷은 서로 일치하되, 제안 때의 커밋과 다르다.
    'Front 기준 변경': (f) => {
      f.state.base = f.state.snapshotBase = 'd'.repeat(40);
    },
    'Server 기준 변경': (f) => (f.state.peer = 'e'.repeat(40)),
    '작업 중단': (f) => f.ask('중단', operator),
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await fixture(t);
    await f.ask('수정 제안해줘', operator);
    assert.match(f.sent.at(-1), /401만 실행/);
    await change(f);
    await f.ask(command, operator);
    assert.equal(f.writes.length, 0, name);
    assert.equal(f.store.get(origin).pr, undefined, name);
    assert.equal(f.state.modelCalls, 0, name);
  }
});

test('PR이 있는 스레드가 교체되면 이전·재발 스레드에서 새 발행 없이 같은 CI만 조회한다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  const previous = f.threads.get(origin);
  f.threads.delete(origin);
  await f.alert(repeated);
  assert.equal(f.store.alertChat(repeated).readOnly, true);
  await f.ask(command, { channel: previous });
  assert.match(f.sent.at(-1), /이전 알림 스레드/);
  const replacement = { channelId: repeated, channel: f.threads.get(repeated) };
  await f.ask(command, replacement);
  assert.match(f.sent.at(-1), /읽기 전용/);
  await f.ask('CI 결과 확인해줘', replacement);
  assert.match(f.sent.at(-1), /이전 알림 작업[\s\S]*pull\/7[\s\S]*CI 통과/);
  assert.equal(f.writes.length, 4);
});

test('승인 전에 기준·서버·이벤트·권한·테스트가 달라지거나 최신 스레드가 바뀌면 쓰기 전에 멈춘다', async (t) => {
  const cases = {
    '다른 브랜치': (f) => (f.git.base = 'main'),
    '허용 경로 제외': (f) => (f.git.prefixes = ['apps/care/']),
    '다른 테스트 blob': (f) => (f.state.blob = head),
    '이미 보완된 내용': (f) => (f.state.source += '\n// 400 검증 완료\n'),
    '로그인 화면 변경': (f) => (f.state.front.screen = false),
    '앱 요청 명세 변경': (f) => (f.state.front.fields = false),
    '서버 요청 명세 변경': (f) => (f.state.server.fields = false),
    '서버 조회 미확인': (f) => (f.state.server.lookup = false),
    '다른 거절': (f) => (f.state.details.code = '4053'),
    '다른 API': (f) => (f.state.details.path = '/v1/api/auth/sign-up'),
    '최종 조회에서 이슈 변경': (f) => (f.state.onRecheck = () => (f.state.details.code = '4053')),
    '기준 브랜치 이동': (f) => (f.state.base = head),
    '서버 변경': (f) => (f.state.changePeer = true),
    '스레드 교체': (f) =>
      (f.state.onRecheck = () =>
        f.store.startDiscordGroup(
          'guild:example.sentry.io:testflight-alpha:123:user-testflight-alpha',
          channel,
          repeated,
        )),
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = await fixture(t);
    change(f);
    await f.ask();
    assert.equal(f.writes.length, 0, name);
    assert.equal(f.store.get(origin).pr, undefined, name);
  }
});

test('발행 응답이 사라지면 동일 PR을 복구하고 다른 커밋의 CI 결과를 통과로 표시하지 않는다', async (t) => {
  const f = await fixture(t);
  f.state.lost = true;
  await f.ask();
  assert.equal(f.store.get(origin).pending.sha, head);
  f.state.unrelatedPR = true;
  await f.ask('PR 상태 확인해줘');
  assert.match(f.sent.at(-1), /중복 발행하지 않았습니다/);
  assert.equal(f.store.get(origin).pr, undefined);
  assert.equal(f.checks.length, 0);
  f.state.unrelatedPR = false;
  await f.ask();
  assert.equal(f.store.get(origin).pr.sha, head);
  f.state.checkHead = base;
  await f.ask('CI 결과 확인해줘');
  assert.match(f.sent.at(-1), /검사 대상 커밋/);
  assert.doesNotMatch(f.sent.at(-1), /CI 통과/);
  assert.equal(f.writes.length, 4);
});

test('전역 보고가 꺼졌을 때 운영자가 직접 신청한 이번 PR의 CI 결과만 한 번 알린다', async (t) => {
  const f = await fixture(t, { REPORT_CHECKS: 'false' });
  await f.ask('수정 제안해줘', operator);
  assert.match(f.sent.at(-1), /15분 안에/);
  await f.ask(command, operator);
  assert.match(f.sent.at(-1), /CI 끝나면 알려줘/);
  await f.ask('CI 끝나면 알려줘', { author: { id: 'guest' } });
  await f.tick();
  assert.equal(f.checks.length, 0);
  assert.equal(f.store.get(origin).sentry.watchSha, undefined);
  await f.ask('CI 끝나면 알려줘', operator);
  assert.match(f.sent.at(-1), /현재 커밋만 추적/);
  assert.equal(f.store.get(origin).sentry.watchSha, head);
  await f.tick();
  await f.tick();
  assert.match(f.sent.at(-1), /CI 통과.*cccccccc/);
  assert.equal(f.checks.length, 1);
  const reads = f.state.pullReads;
  await f.ask('CI 끝나면 알려줘', operator);
  assert.match(f.sent.at(-1), /CI 통과.*cccccccc/);
  assert.ok(f.state.pullReads > reads);
  const checked = f.checks.length;
  await f.tick();
  assert.equal(f.checks.length, checked);
  assert.equal(f.writes.length, 4);
});

test('PR #7의 성공 작업과 실패 주석, E2E 등록 및 로그인 복구 여부를 함께 대조한다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  f.state.annotations = true;
  await f.ask('PR #7 CI가 성공인데 실패 주석도 있어? E2E랑 로그인 복구도 확인됐어?');
  const answer = f.sent.at(-1);
  assert.match(answer, /pull\/7/);
  assert.match(answer, /성공/);
  assert.match(answer, /실패 1건/);
  assert.match(answer, /경고 2건/);
  assert.match(answer, /Android E2E.*(?:없음|미등록).*미확인/);
  assert.match(answer, /복구.*(?:미확인|확인.*없|확인.*못)/);
  assert.match(answer, /회귀 테스트/);
  assert.match(answer, /actions\/runs\/123\/job\/160643027079/);
  assert.doesNotMatch(answer, /private-warning|Process completed|hidden@/);
  assert.equal(f.state.annotationReads.length, 2);
  assert.ok(f.state.pullReads > 0);
  assert.equal(f.writes.length, 4);
  assert.equal(f.state.modelCalls, 0);
});

test('다른 PR 번호를 물으면 연결된 PR의 검사 결과를 대신 사용하지 않는다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  await f.ask('PR #8 CI 결과는?');
  assert.match(f.sent.at(-1), /연결된 PR|다른 PR/);
  assert.doesNotMatch(f.sent.at(-1), /CI 통과|pull\/8/);
  assert.equal(f.checks.length, 0);
  assert.equal(f.writes.length, 4);
  assert.equal(f.state.modelCalls, 0);
});

test('자동 보고 직전에 원격 PR의 커밋이 바뀌면 이전 결과를 숨기고 추적을 종료한다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  f.state.liveHead = 'd'.repeat(40);
  f.state.annotations = true;
  await f.tick();
  assert.match(f.sent.at(-1), /dddddddd/);
  assert.match(f.sent.at(-1), /커밋.*(?:변경|바뀌|달라)/);
  assert.doesNotMatch(f.sent.at(-1), /CI 통과|작업 .*성공|실패 주석|actions\/runs/);
  assert.equal(f.store.get(origin).poll.done, true);
  await f.tick();
  assert.equal(f.checks.length, 1);
  assert.equal(f.writes.length, 4);
});

test('조회·구독 중 실제 PR의 커밋이 바뀌면 완료된 이전 CI 결과와 주석을 재사용하지 않는다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  await f.tick();
  assert.equal(f.store.get(origin).poll.done, true);
  f.state.liveHead = 'd'.repeat(40);
  f.state.annotations = true;
  for (const text of ['CI 끝나면 알려줘', 'PR #7 CI 결과는?']) {
    await f.ask(text);
    assert.match(f.sent.at(-1), /커밋.*(?:변경|바뀌|달라)/);
    assert.match(f.sent.at(-1), /dddddddd/);
    assert.doesNotMatch(f.sent.at(-1), /CI 통과|작업 .*성공|실패 주석|actions\/runs/);
  }
  assert.equal(f.store.get(origin).pr.sha, head);
  assert.equal(f.writes.length, 4);
  assert.equal(f.state.modelCalls, 0);
});

test('누적 75건의 원인과 최근 0건의 복구 여부를 각각 확인한 범위에서 답한다', async (t) => {
  const f = await fixture(t);
  f.state.recentCount = 0;
  await f.ask('75건이 전부 4052였어? 최근 0건이면 복구된 거야?');
  const answer = f.sent.at(-1);
  assert.match(answer, /75건/);
  assert.match(answer, /4052/);
  assert.match(answer, /다른.*코드|(?:전부|전체).*(?:없|못|미확인|확인되지)|해당 코드만|단정|누적.*아닙/);
  assert.match(answer, /0건/);
  assert.match(answer, /복구.*(?:미확인|판단.*없|단정.*없|확인.*못|확인.*없)/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.state.modelCalls, 0);
});

test('로그인 오타와 비밀번호 오류를 실제 요청 필드·환경 근거로 구분하고 값은 공개하지 않는다', async (t) => {
  const f = await fixture(t);
  await f.ask('아이디 오타인지 비밀번호 불일치인지 구분돼? 실제 요청 필드랑 알파 서버도 확인했어?');
  const answer = f.sent.at(-1);
  assert.match(answer, /4052/);
  assert.match(answer, /4053/);
  assert.match(answer, /오타/);
  assert.match(answer, /미등록|등록되지|계정이 없/);
  assert.match(answer, /필드.*(?:모두|기록|확인)|username.*password/i);
  assert.match(answer, /알파 서버|alpha 서버/i);
  assert.doesNotMatch(answer, /hidden@|private-login|password\s*[:=]/i);
  assert.equal(f.state.modelCalls, 0);
  assert.equal(f.writes.length, 0);
});

test('Sentry 자동 보고를 명시적으로 끄면 구독 요청은 일회성 조회만 하고 이전 구독도 중단한다', async (t) => {
  const f = await fixture(t, { SENTRY_REPORT_CHECKS: 'false', REPORT_CHECKS: 'true' });
  await f.ask();
  await f.ask('CI 끝나면 알려줘', operator);
  assert.match(f.sent.at(-1), /현재 결과만 조회.*[\s\S]*CI 통과/);
  const task = f.store.get(origin);
  assert.equal(task.sentry.watchSha, undefined);
  task.sentry.watchSha = head;
  f.store.save(task);
  await f.tick();
  assert.equal(f.checks.length, 1);
});

test('실제 배포본 확인 한계와 재현 질문을 분리하고 다른 모니터링 질문을 가로채지 않는다', async (t) => {
  const f = await fixture(t);
  await f.ask('앱에서 배포된 빌드도 확인했어?');
  assert.match(f.sent.at(-1), /빌드.*커밋과 배포 기록.*미확인/);
  assert.doesNotMatch(f.sent.at(-1), /누적|GitHub/);
  await f.ask('그럼 어떻게 재현하면 돼?');
  assert.match(f.sent.at(-1), /정상 로그인.*4052.*4053/);
  assert.doesNotMatch(f.sent.at(-1), /누적|배포 기록/);
  assert.equal(f.state.modelCalls, 0);
  await f.ask('Grafana에 최근 서버 요청이 몇 건 있었어?');
  assert.equal(f.state.modelCalls, 1);
  assert.equal(f.writes.length, 0);
});

test('복구 질문에서는 PR의 범위를 설명하고 Sentry를 제외하라는 요청을 지킨다', async (t) => {
  const f = await fixture(t);
  await f.ask();
  const reads = f.events.length;
  await f.ask('Sentry 빼고 이 PR로 로그인 버그를 고친 거야?');
  assert.match(f.sent.at(-1), /테스트만.*인증 동작.*복구 여부는 미확인/);
  assert.equal(f.events.length, reads);
  assert.equal(f.writes.length, 4);
});

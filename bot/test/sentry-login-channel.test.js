import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { github } from '../github.js';
import { sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { createSentryDrafts } from '../sentry-drafts.js';
import { sentryReporter } from '../sentry-report.js';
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

async function fixture(t) {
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
    checkHead: head,
    modelCalls: 0,
    serverReads: 0,
  };
  const pr = {
    draft: true,
    state: 'open',
    number: 7,
    html_url: 'https://example.invalid/pull/7',
    user: { type: 'Bot', login: 'safori-bot[bot]' },
    head: { sha: head, ref: 'feat/task-' + origin, repo: { full_name: repo } },
    base: { ref: 'dev' },
  };
  // GitHub 경계만 대체한다. 실제 발행 코드가 검사하는 브랜치, 변경 파일, PR 본문과 CI 커밋을 검증한다.
  async function api(url, signal, method = 'GET', data) {
    signal.throwIfAborted();
    if (method !== 'GET') writes.push({ url, method, data });
    if (url === '/git/blobs/' + state.blob) return { content: Buffer.from(state.source).toString('base64') };
    if (url === '/git/ref/heads/dev') return { object: { sha: state.base } };
    if (url === '/git/ref/heads/' + pr.head.ref) return { object: { sha: head } };
    if (url === '/git/commits/' + base) return { tree: { sha: 'original' } };
    if (url === '/git/trees') return { sha: 'modified' };
    if (url === '/git/commits') return { sha: head };
    if (url === '/git/refs') return {};
    if (url === '/pulls') {
      if (state.lost) throw new Error('response lost');
      return pr;
    }
    if (url.startsWith('/pulls?'))
      return state.unrelatedPR ? [{ ...pr, head: { ...pr.head, sha: base } }] : [pr];
    if (url.endsWith('/check-runs?per_page=100')) {
      checks.push(url);
      return {
        total_count: 1,
        check_runs: [{ head_sha: state.checkHead, status: 'completed', conclusion: 'success' }],
      };
    }
    throw new Error('Unexpected GitHub request ' + url);
  }
  const git = await github(env, api, async () => ({ slug: 'safori-bot', owner: { login: env.TASK_ORG } }));
  git.snapshot = async () => ({
    sha: base,
    baseSha: base,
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
        const sha = state.changePeer && state.serverReads > 2 ? head : peer;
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
    env,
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
        details: { ...state.details },
        stats: {
          recent: {
            end: '2026-12-23T00:00:00Z',
            count: 3,
            hourCount: 1,
            userCount: 2,
            versions: [{ version: '1.2.3', count: 3 }],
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
    access: { users: ['writer', 'ops'], writers: ['writer'], operators: ['ops'] },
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
  const tick = sentryReporter({ store, drafts, enabled: true, resolveThread: async (id) => threads.get(id) });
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
  await f.alert(repeated);
  await f.ask(command, {
    ...channelPost,
    reference: { messageId: repeated, channelId: channel },
    fetchReference: async () => f.card(repeated),
  });
  assert.match(f.sent.at(-1), /변경 명령/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.events.length, 1);
  await f.ask(command, { ...channelPost, reference: { messageId: origin, channelId: channel } });
  assert.equal(f.writes.filter((x) => x.url === '/pulls').length, 1);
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

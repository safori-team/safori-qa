// 선택 검증. 실제 모델 호출 외에는 네트워크에 접근하지 않는다.
// Discord 전송, GitHub 쓰기, Sentry 조회를 모두 가상의 메모리 어댑터로 대체한다.
import assert from 'node:assert/strict';
import { createModels } from '../models.js';
import { openStore } from '../store.js';
import { sentryDiscord, sentryDiscordSettings } from '../sentry-discord.js';
import { createSentryDrafts } from '../sentry-drafts.js';

if (process.argv[2] !== '--model') throw new Error('실제 Codex 구독을 사용하려면 --model 지정');
const dialogue = process.argv[3] === '--dialogue';
const env = {
  ...process.env,
  OPENAI_MODE: 'codex',
  ANTHROPIC_MODE: 'api',
  ANTHROPIC_API_KEY: '',
  ALERT_ENV: 'alpha',
  DISCORD_GUILD_ID: '10000000000000001',
  DISCORD_SENTRY_PRODUCTION_CHANNELS: '10000000000000002',
  DISCORD_SENTRY_AUTHOR_ID: '10000000000000003',
  DISCORD_SENTRY_CHANNELS: '',
  SENTRY_ORG: 'fixture',
  TASK_ORG: 'fixture',
  GITHUB_APP_ID: '1',
  SENTRY_READ_TOKEN: 'fake',
  DISCORD_SENTRY_DRAFT_REPOS: '{"app":"fixture/Front","backend":"fixture/Server"}',
};
const config = sentryDiscordSettings(env);
const models = createModels(env);
const store = openStore(':memory:');
const records = [];
const channels = new Map();
const sent = [];
const files = {
  'fixture/Front': {
    'src/stats.ts': "export const getStats = (api, date) => api.post('/stats', { day: date });",
  },
  'fixture/Server': {
    'src/StatsController.ts':
      'export function stats(request) { if (!request.body.date) return {status:400, code:4201}; return {status:200}; }',
  },
};
// 재현에 필요한 계약만 있는 예제다. 실제 소스와 이벤트 원문, 사용자 식별자는 전달하지 않는다.
if (dialogue) {
  files['fixture/Front'] = {
    'src/login.ts':
      "export const signIn = (api, credentials) => api.post('/v1/api/auth/sign-in', credentials);",
    'src/axios/telemetry.ts': 'export const report = (status, code) => ({ status, responseCode: code });',
  };
  files['fixture/Server'] = {
    'src/ErrorStatus.java':
      'enum ErrorStatus {\n USER_NOT_FOUND(BAD_REQUEST, 4052, "계정 조회 실패"),\n USER_PASSWORD_NOT_MATCH(BAD_REQUEST, 4053, "비밀번호 불일치");\n}',
    'src/SignInService.java':
      'class SignInService { User lookup(String username) { return users.findByUsername(username).orElseThrow(() -> new ApiError(USER_NOT_FOUND)); } }',
  };
}
const repositories = {
  async sentryTarget(repo) {
    const entries = Object.keys(files[repo]).map((path) => ({ path }));
    return {
      repo,
      base: 'dev',
      prefixes: ['src/', 'test/'],
      snapshot: async () => ({
        sha: 'abc12345',
        baseSha: 'abc12345',
        entries,
        existing: new Set(Object.keys(files[repo])),
      }),
      files: async (_, paths) => Object.fromEntries(paths.map((p) => [p, files[repo][p]])),
      async publish(task, _, changes) {
        records.push({ repo, changes });
        return { url: 'local-dry-run', sha: 'demo' };
      },
    };
  },
};
const drafts = createSentryDrafts({
  env,
  store,
  models,
  repositories,
  evidence: async () =>
    dialogue
      ? {
          repo: 'fixture/Front',
          login: true,
          mismatch: false,
          locations: [],
          details: {
            method: 'POST',
            path: '/v1/api/auth/sign-in',
            status: '400',
            code: '4052',
            version: '1.0.5',
            build: '2',
            stack: [],
          },
        }
      : {
          repo: 'fixture/Front',
          login: false,
          mismatch: false,
          locations: ['stats.ts'],
          details: {
            method: 'POST',
            path: '/stats',
            status: '400',
            code: '4201',
            stack: [{ file: 'stats.ts', line: 1 }],
          },
        },
});
const handle = sentryDiscord({
  config,
  store,
  models,
  drafts,
  access: { users: ['writer'], writers: ['writer'], operators: [] },
  readGrafana: async () => 'Grafana 조회 성공 · 활성 알림 없음',
  readHttp: async () =>
    'Grafana Tempo · alpha · 최근 1시간\n' +
    (dialogue ? '수집된 서버 요청 없음 · 5xx 비율 계산 불가' : 'HTTP 400 1건'),
});
const thread = {
  id: '10000000000000004',
  parentId: env.DISCORD_SENTRY_PRODUCTION_CHANNELS,
  type: 11,
  isThread: () => true,
  guildId: config.guild,
  sendTyping: async () => {},
  send: async (text) => {
    sent.push(text);
    console.log(text);
    return { id: 'dummy' };
  },
};
channels.set(thread.id, thread);
const client = { user: { id: '42' }, channels: { fetch: async (id) => channels.get(id) } };
try {
  await handle({
    id: thread.id,
    client,
    guildId: config.guild,
    author: { bot: true, id: env.DISCORD_SENTRY_AUTHOR_ID },
    channelId: thread.parentId,
    embeds: [
      {
        url: 'https://fixture.sentry.io/issues/123/',
        title: 'AxiosError',
        description: 'Request failed with status code 400',
        fields: [{ name: 'Environment', value: 'user-testflight-alpha' }],
      },
    ],
    startThread: async () => thread,
  });
  let count = 0;
  async function ask(request) {
    const before = sent.length;
    console.log('\n질문 ' + ++count + ' · ' + request);
    await handle({
      id: 'ask' + count,
      client,
      guildId: config.guild,
      author: { id: 'writer' },
      channelId: thread.id,
      channel: thread,
      mentions: { users: new Map([['42', {}]]) },
      content: '<@42> ' + request,
    });
    assert.ok(sent.length > before);
    assert.ok(sent.slice(before).every((answer) => answer.length <= 2000));
    assert.doesNotMatch(
      sent.at(-1),
      /AI 해석을 완료하지 못해|fixture\/|request\.body|export const|private-token/,
    );
    return sent.at(-1);
  }
  const proposal = '각 repo에 접근할 수 있는 권한을 줬던거 같은데? 수정 제안해줘';
  if (dialogue) {
    assert.match(sent.at(-1), /4052.*계정 조회 실패/);
    assert.match(await ask('부족한 정보를 정리해줘'), /4052/);
    await ask('비밀번호가 틀린 거야?');
    assert.match(await ask('지금 각 repo에 접근 권한 있어?'), /허용 파일.*[\s\S]*쓰기 권한은 확인하지/);
    assert.match(await ask(proposal), /수정 제안 · 소스 확인 · 대상 [1-9].*연관 저장소 [1-9]/);
    await ask('그럼 뭘 고치면 돼?');
    assert.match(await ask('분석해서 Draft PR을 올려'), /Draft PR 보류[\s\S]*4052/);
    await ask('왜 보류했어?');
    await ask('Grafana에 요청이 없으면 복구된 거야?');
    assert.match(await ask('CI 결과 확인해줘'), /Draft PR이 없어.*CI 결과[\s\S]*4052/);
    assert.equal(records.length, 0);
    console.log('대화 검증 성공 · 실제 발행 없음');
  } else {
    await ask(proposal);
    assert.equal(records.length, 1);
    assert.equal(records[0].repo, 'fixture/Front');
    assert.match(records[0].changes['src/stats.ts'], /\bdate\s*[:,} ]/);
    assert.doesNotMatch(records[0].changes['src/stats.ts'], /day\s*:/);
    assert.match(sent.at(-1), /^수정 제안 · 소스 확인 · 대상 1개 · 연관 저장소 1개/);
    assert.match(sent.at(-1), /\bday\b/i);
    assert.match(sent.at(-1), /\bdate\b/i);
    console.log('모델 검증 성공 · 실제 발행 없음');
  }
} finally {
  store.close();
}

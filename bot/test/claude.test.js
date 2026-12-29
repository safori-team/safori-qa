import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { createModels } from '../models.js';
import { intent } from '../policy.js';

const settings = {
  ANTHROPIC_MODE: 'claude',
  DISCORD_USERS: '123',
  DISCORD_TOKEN: 'test',
  ANTHROPIC_AUTH_TOKEN: 'test',
  CLAUDE_CODE_OAUTH_TOKEN: 'test',
  ANTHROPIC_BASE_URL: 'https://example.invalid',
  CODEX_HOME: '/private',
};
const account = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  subscriptionType: 'max',
};
const signal = new AbortController().signal;

async function fakeCli(t, auth = account, failure = '') {
  const home = await mkdtemp(join(tmpdir(), 'qa-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const program = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const failure = ${JSON.stringify(failure)};
console.error('private CLI diagnostics');
if (args.slice(-3).join(' ') === 'auth status --json') {
  if (failure === 'logout') process.exit(1);
  console.log(JSON.stringify(${JSON.stringify(auth)}));
} else if (args.includes('--print')) {
  fs.writeFileSync(process.env.HOME+'/called','1');
  const input = fs.readFileSync(0,'utf8');
  if (failure === 'exit') process.exit(1);
  if (failure === 'broken') { console.log('private error'); process.exit(0); }
  const result = JSON.stringify({args,input,cwd:process.cwd(),keys:Object.keys(process.env)});
  console.log(JSON.stringify({type:'result', subtype:'success', is_error:!!failure, result}));
} else process.exit(2);`;
  await writeFile(join(home, 'claude'), program, { mode: 0o700 });
  return { ...settings, HOME: home, PATH: home + delimiter + process.env.PATH };
}

test('Claude만 설정해도 요청을 직접 실행하며 사용할 수 없는 모델은 거절한다', () => {
  const models = createModels(settings);
  assert.equal(models.select(), 'claude');
  assert.throws(() => models.select('openai'), /provider/);
  assert.throws(() => createModels({ ...settings, ANTHROPIC_MODE: 'typo' }), /ANTHROPIC_MODE/);
});

test('두 구독을 연결하면 사용자가 지정한 Claude가 도구 없이 표준 입력으로 실행된다', async (t) => {
  const env = await fakeCli(t);
  const models = createModels({ ...env, OPENAI_MODE: 'codex' });
  const data = { request: '클로드로 요약해 줘 $(echo hello)\n--tools Bash' };
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('외부 분류 호출'));
  assert.equal(models.select(), 'openai');
  const provider = models.select(intent(data.request).provider);
  assert.equal(provider, 'claude');
  const answer = await models.execute(provider, '요약', data, signal);
  const { args, input, cwd, keys } = JSON.parse(answer);
  assert.deepEqual(JSON.parse(input), data);
  assert.ok(!args.join(' ').includes(data.request));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  for (const flag of [
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
  ])
    assert.ok(args.includes(flag));
  assert.ok(!keys.some((k) => /CLAUDE|ANTHROPIC|CODEX|DISCORD/.test(k)));
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(access(cwd), { code: 'ENOENT' });
});

test('구독 인증이 확인되지 않으면 프롬프트를 보내지 않는다', async (t) => {
  for (const overrides of [
    { loggedIn: false },
    { authMethod: 'api_key' },
    { apiProvider: 'bedrock' },
    { apiKeySource: 'ANTHROPIC_API_KEY' },
    { subscriptionType: null },
  ]) {
    const env = await fakeCli(t, { ...account, ...overrides });
    await assert.rejects(createModels(env).execute('claude', '요약', {}, signal), /^Error: claude login$/);
    await assert.rejects(access(join(env.HOME, 'called')), { code: 'ENOENT' });
  }
});

test('로그아웃, CLI 오류, 잘못된 응답에도 API 재시도나 진단 정보 노출이 없다', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected fetch');
  });
  for (const failure of ['logout', 'exit', 'broken', 'error']) {
    const env = await fakeCli(t, { ...account, subscriptionType: 'pro' }, failure);
    const models = createModels({ ...env, ANTHROPIC_API_KEY: 'test', ANTHROPIC_MODEL: 'test' });
    await assert.rejects(models.execute('claude', '요약', {}, signal), {
      message: failure === 'logout' ? 'claude login' : 'claude execution',
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

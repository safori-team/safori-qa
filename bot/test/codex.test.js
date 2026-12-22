import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { cliEnvironment } from '../cli.js';
import { createModels } from '../models.js';
import { intent } from '../policy.js';

const settings = {
  OPENAI_MODE: 'codex',
  DISCORD_USERS: '123',
  GEMINI_API_KEY: 'test',
  GEMINI_MODEL: 'test',
  DISCORD_TOKEN: 'test',
  CODEX_API_KEY: 'test',
};

async function fakeCli(t, status = 'ChatGPT', exitCode = 0) {
  const home = await mkdtemp(join(tmpdir(), 'qa-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const program = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.join(' ') === 'login status') {
  console.error('Logged in using ${status}');
} else if (args[0] === 'exec') {
  const input = fs.readFileSync(0, 'utf8');
  if (${exitCode}) process.exit(${exitCode});
  const output = args[args.indexOf('--output-last-message')+1];
  console.log('diagnostics');
  fs.writeFileSync(output, JSON.stringify({args,input,cwd:process.cwd(),keys:Object.keys(process.env)}));
} else process.exit(2);`;
  await writeFile(join(home, 'codex'), program, { mode: 0o700 });
  return { ...settings, HOME: home, PATH: home + delimiter + process.env.PATH };
}

test('Codex 구독은 한 명의 사용자만 허용하고 Gemini 설정을 요구한다', () => {
  for (const users of ['', '123,234', '*', undefined]) {
    assert.throws(() => createModels({ ...settings, DISCORD_USERS: users }), /Discord/);
  }
  assert.throws(() => createModels({ ...settings, GEMINI_API_KEY: '' }), /model configuration/);
  assert.throws(() => createModels({ ...settings, OPENAI_MODE: 'typo' }), /OPENAI_MODE/);
  assert.equal(intent('코덱스로 검토해 줘').provider, 'openai');
  assert.equal(intent('Codex로 검토해 줘').provider, 'openai');
});

test('API 키 없이 ChatGPT 인증으로 표준 입력을 전달하고 마지막 응답만 읽는다', async (t) => {
  const env = await fakeCli(t);
  const data = { request: '문자 그대로 $(echo test) "안녕"\n--help' };
  const answer = await createModels(env).execute('openai', '요약', data, new AbortController().signal);
  const { args, input, cwd, keys } = JSON.parse(answer);
  assert.ok(input.endsWith(JSON.stringify(data)));
  assert.equal(args.at(-1), '-');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  for (const flag of [
    '--ephemeral',
    '--ignore-user-config',
    'forced_login_method="chatgpt"',
    'shell_tool',
    'plugins',
  ])
    assert.ok(args.includes(flag));
  assert.ok(!keys.some((key) => key.includes('API_KEY') || key.includes('TOKEN')));
  assert.deepEqual(cliEnvironment({ ...env, OPENAI_API_KEY: 'test' }, 'codex'), {
    PATH: env.PATH,
    HOME: env.HOME,
  });
  await assert.rejects(access(cwd), { code: 'ENOENT' });
});

test('API 인증 또는 CLI 오류가 발생해도 OpenAI API를 호출하지 않는다', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected fetch');
  });
  for (const [status, exitCode, error] of [
    ['API key', 0, /codex login/],
    ['ChatGPT', 1, /codex execution/],
  ]) {
    const env = await fakeCli(t, status, exitCode);
    const models = createModels({ ...env, OPENAI_API_KEY: 'test', OPENAI_MODEL: 'test' });
    await assert.rejects(models.execute('openai', '요약', {}, new AbortController().signal), error);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('구독 기본 모델과 추론 강도를 명시하고 환경 설정으로 바꿀 수 있다', async (t) => {
  const env = await fakeCli(t);
  for (const [overrides, model, effort] of [
    [{}, 'gpt-6.3-astra', 'medium'],
    [{ CODEX_MODEL: 'another-model', CODEX_REASONING_EFFORT: 'high' }, 'another-model', 'high'],
  ]) {
    const m = createModels({ ...env, ...overrides });
    const { args } = JSON.parse(await m.execute('openai', '테스트', {}, new AbortController().signal));
    assert.equal(args[args.indexOf('--model') + 1], model);
    assert.ok(args.includes('model_reasoning_effort="' + effort + '"'));
  }
  assert.throws(() => createModels({ ...env, CODEX_MODEL: '--help' }), /CODEX_MODEL/);
  assert.throws(() => createModels({ ...env, CODEX_REASONING_EFFORT: 'custom' }), /CODEX_REASONING/);
});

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

test('Codex 실행 모델만으로 시작하고 활성화하지 않은 실행기는 선택할 수 없다', () => {
  const models = createModels({ OPENAI_MODE: 'codex' });
  assert.equal(models.select(), 'openai');
  assert.throws(() => models.select('claude'), /provider/);
  assert.throws(() => createModels({}), /model configuration/);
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

async function fakeServer(t, mode = 'accept') {
  const home = await mkdtemp(join(tmpdir(), 'qa-codex-stdio-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const program = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
if (args.join(' ') === 'login status') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] !== 'app-server') process.exit(2);
const report = { args, keys:Object.keys(process.env), calls:[] };
const send = (msg) => console.log(JSON.stringify(msg));
const notify = (method, params) => send({ method, params: {threadId:'thread',turnId:'turn',...params} });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const {id, method, params} = JSON.parse(line);
  report.calls.push([method,params]);
  if (method === 'initialize') send({id,result:{}});
  if (method === 'thread/start') {
    send({id,result:{thread:{id:'thread'},approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:mode==='unsafe'}}});
  }
  if (method === 'turn/start') {
    if (mode==='broken') return console.log('invalid private payload');
    send({id,result:{turn:{id:'turn'}}});
    const failures = {
      model: 'modelNotFound',
      limit: 'usageLimitExceeded',
      login: 'unauthorized',
      context: 'contextWindowExceeded',
      overloaded: 'serverOverloaded',
      http: {httpConnectionFailed:{httpStatusCode:403}},
    };
    if (failures[mode]) return notify('turn/completed',{turn:{id:'turn',status:'failed',
      error:{codexErrorInfo:failures[mode],message:'private'}}});
    notify('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'private'}});
    notify('turn/completed',{threadId:'unrelated',turn:{id:'turn',status:'failed'}});
    if(mode==='approval') send({id:44,method:'item/commandExecution/requestApproval',params:{}});
  }
  if (method==='turn/steer') {
    if(mode==='expired') send({id,error:{code:-32600,message:'private'}});
    else send({id,result:{turnId:mode==='mismatch'?'wrong':'turn'}});
    notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:JSON.stringify(report)}});
    notify('item/completed',{turnId:'other',item:{type:'agentMessage',phase:'final_answer',text:'wrong'}});
    notify('turn/completed',{turn:{id:'turn',status:'completed'}});
  }
});`;
  await writeFile(join(home, 'codex'), program, { mode: 0o700 });
  return { ...settings, HOME: home, CODEX_HOME: home, PATH: home + delimiter + process.env.PATH };
}

test(
  'Codex 실패는 모델과 사용량, 인증, 입력 한도, 서버 상태를 원문 없이 구분한다',
  { timeout: 10000 },
  async (t) => {
    for (const mode of ['model', 'limit', 'login', 'context', 'overloaded', 'http']) {
      const env = await fakeServer(t, mode);
      await assert.rejects(
        createModels(env).execute('openai', '요약', {}, new AbortController().signal, () => {}),
        { message: mode === 'http' ? 'Codex 403' : 'codex ' + mode },
      );
    }
  },
);

test(
  'Codex app-server는 같은 턴에만 추가 지시를 보내고 최종 답변만 읽는다',
  { timeout: 10000 },
  async (t) => {
    const env = await fakeServer(t);
    const ready = Promise.withResolvers();
    const bindings = [];
    const output = createModels(env).execute(
      'openai',
      '요약',
      { request: '원래 질문' },
      new AbortController().signal,
      (steer) => {
        bindings.push(steer);
        if (steer) ready.resolve(steer);
      },
    );
    const steer = await ready.promise;
    assert.equal(await steer('핵심만 요약해 줘'), true);
    const { args, keys, calls } = JSON.parse(await output);
    assert.equal(bindings.at(-1), null);
    assert.equal(await steer('늦은 지시'), false);
    assert.deepEqual(
      calls.map(([method]) => method),
      ['initialize', 'initialized', 'thread/start', 'turn/start', 'turn/steer'],
    );
    assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
    for (const flag of ['shell_tool', 'unified_exec', 'plugins', 'apps', 'hooks', 'multi_agent'])
      assert.ok(args.includes(flag));
    assert.ok(!keys.some((key) => key.includes('API_KEY') || key.includes('TOKEN')));
    assert.equal(calls[2][1].sandbox, 'read-only');
    assert.equal(calls[2][1].ephemeral, true);
    assert.deepEqual(calls[2][1].environments, []);
    assert.equal(calls[2][1].model, 'gpt-6.3-astra');
    assert.equal(calls[3][1].effort, 'medium');
    assert.equal(calls[4][1].expectedTurnId, 'turn');
    assert.equal(calls[4][1].threadId, 'thread');
    assert.deepEqual(JSON.parse(calls[4][1].input[0].text), { request: '핵심만 요약해 줘' });
    await assert.rejects(access(calls[2][1].cwd), { code: 'ENOENT' });
  },
);

test('Codex 중간 지시 거절 또는 턴 불일치는 전달 성공으로 표시하지 않는다', { timeout: 10000 }, async (t) => {
  for (const mode of ['expired', 'mismatch']) {
    const env = await fakeServer(t, mode);
    const ready = Promise.withResolvers();
    const reply = createModels(env).execute(
      'openai',
      '요약',
      {},
      new AbortController().signal,
      (steer) => steer && ready.resolve(steer),
    );
    const steer = await ready.promise;
    assert.equal(await steer('새 요청'), false);
    assert.ok(JSON.parse(await reply).calls.length);
  }
});

test(
  '도구 승인 요청, 읽기 전용 조건 불일치, 프로토콜 오류는 원문 없이 차단한다',
  { timeout: 10000 },
  async (t) => {
    for (const mode of ['approval', 'unsafe', 'broken']) {
      const env = await fakeServer(t, mode);
      await assert.rejects(
        createModels(env).execute('openai', '요약', {}, new AbortController().signal, () => {}),
        { message: 'codex execution' },
      );
    }
  },
);

test(
  '중단된 Codex 프로세스에는 입력할 수 없고 사용자 설정이 있으면 격리 실행한다',
  { timeout: 10000 },
  async (t) => {
    const env = await fakeServer(t);
    const ready = Promise.withResolvers();
    const controller = new AbortController();
    const output = createModels(env).execute(
      'openai',
      '요약',
      {},
      controller.signal,
      (steer) => steer && ready.resolve(steer),
    );
    const steer = await ready.promise;
    controller.abort();
    await assert.rejects(output, /codex execution/);
    assert.equal(await steer('뒤늦은 요청'), false);
    const local = await fakeCli(t);
    await writeFile(join(local.HOME, 'config.toml'), '');
    const result = await createModels({ ...local, CODEX_HOME: local.HOME }).execute(
      'openai',
      '요약',
      {},
      new AbortController().signal,
      () => assert.fail('로컬 설정이 있으면 app-server 실행 금지'),
    );
    assert.ok(JSON.parse(result).args.includes('--ignore-user-config'));
  },
);

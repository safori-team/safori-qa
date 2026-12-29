import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const login = '로그인 유지';
const home = '최근 마음일기';
const rejection = '아.*이.*디.*또.*는.*비.*밀.*번.*호.*맞.*지.*않.*습.*니.*다.*';
const scenarios = ['absent', 'wrong', 'ok'];

function check(valid) {
  if (!valid) throw new Error('invalid login evidence');
}

// 입력값·변수·오류 메시지를 열지 않는다. 평가된 명령에서는 화면 검증에 쓰인 선택자만 확인한다.
export function loginWindow(rows, scenario) {
  check(scenarios.includes(scenario) && Array.isArray(rows));
  const steps = [];
  let start,
    last = 0,
    end = 0;
  for (const { command, metadata } of rows) {
    const keys = Object.keys(command);
    check(keys.length === 1);
    const [kind] = keys;
    if (metadata?.status === 'SKIPPED') {
      check(kind === 'runFlowCommand');
      steps.push('skip');
      continue;
    }
    check(metadata?.status === 'COMPLETED');
    const { timestamp, duration = 0 } = metadata;
    check(
      Number.isSafeInteger(timestamp) && timestamp > 0 && Number.isSafeInteger(duration) && duration >= 0,
    );
    check(timestamp >= last);
    start ??= timestamp;
    last = timestamp;
    end = Math.max(end, timestamp + duration);
    let name = kind;
    if (kind === 'assertConditionCommand') {
      const condition = metadata.evaluatedCommand?.assertConditionCommand?.condition;
      const visible = condition?.visible?.textRegex;
      const hidden = condition?.notVisible?.textRegex;
      check((typeof visible === 'string') !== (typeof hidden === 'string'));
      name = visible ? '+' + visible : '-' + hidden;
    }
    steps.push(name);
  }
  const expected = [
    'defineVariablesCommand',
    'applyConfigurationCommand',
    'launchAppCommand',
    '+' + login,
    '-' + rejection,
    'tapOnElement',
    'inputTextCommand',
    'hideKeyboardCommand',
    'tapOnElement',
    'inputTextCommand',
    'hideKeyboardCommand',
    'tapOnElement',
    ...(scenario === 'ok'
      ? ['skip', 'runFlowCommand', '+' + home, '-' + login]
      : ['runFlowCommand', '+' + rejection, '+' + login, '-' + home, 'skip']),
  ];
  check(steps.length === expected.length && steps.every((step, i) => step === expected[i]));
  check(end > start && end <= Date.now());
  return { start, end };
}

export async function recordLogin(sha, apk, ...files) {
  check(/^[a-f0-9]{40}$/.test(sha) && files.length === scenarios.length);
  let end = 0;
  for (const [i, file] of files.entries()) {
    const info = await stat(file);
    check(info.isFile() && info.size <= 4 * 1024 * 1024);
    let rows;
    try {
      rows = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      // JSON 파서의 오류에는 원문 일부가 들어갈 수 있다.
      throw new Error('invalid login evidence');
    }
    const window = loginWindow(rows, scenarios[i]);
    check(window.start > end);
    end = window.end;
  }
  const info = await stat(apk);
  check(info.isFile() && info.size > 0);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(apk)) hash.update(chunk);
  return {
    kind: 'android-login',
    key: createHash('sha256')
      .update(JSON.stringify(['safori-team/SAFORI-Front', sha]))
      .digest('hex'),
    apkHash: hash.digest('hex'),
    verifiedAt: new Date(end).toISOString(),
    scenarios,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await recordLogin(...process.argv.slice(2))));
  } catch {
    console.error('Android 로그인 검증 기록이 올바르지 않습니다.');
    process.exitCode = 1;
  }
}

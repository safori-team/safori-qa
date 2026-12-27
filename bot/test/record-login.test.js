import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loginWindow } from '../scripts/record-login.mjs';

const base = Date.parse('2025-01-01T00:00:00Z');
const sha = 'a'.repeat(40);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const cli = fileURLToPath(new URL('../scripts/record-login.mjs', import.meta.url));
function flow(ok, offset = 0) {
  let time = base + offset;
  function step(kind, status = 'COMPLETED') {
    return { command: { [kind]: {} }, metadata: { status, timestamp: time++, duration: 1 } };
  }
  function screen(textRegex, key = 'visible') {
    const row = step('assertConditionCommand');
    row.metadata.evaluatedCommand = { assertConditionCommand: { condition: { [key]: { textRegex } } } };
    return row;
  }
  const input = () => [step('tapOnElement'), step('inputTextCommand'), step('hideKeyboardCommand')];
  const reject = '아.*이.*디.*또.*는.*비.*밀.*번.*호.*맞.*지.*않.*습.*니.*다.*';
  return [
    step('defineVariablesCommand'),
    step('applyConfigurationCommand'),
    step('launchAppCommand'),
    screen('로그인 유지'),
    screen(reject, 'notVisible'),
    ...input(),
    ...input(),
    step('tapOnElement'),
    ...(ok
      ? [
          step('runFlowCommand', 'SKIPPED'),
          step('runFlowCommand'),
          screen('최근 마음일기'),
          screen('로그인 유지', 'notVisible'),
        ]
      : [
          step('runFlowCommand'),
          screen(reject),
          screen('로그인 유지'),
          screen('최근 마음일기', 'notVisible'),
          step('runFlowCommand', 'SKIPPED'),
        ]),
  ];
}

test('입력과 변수 명령은 원문·평가값을 열지 않고 실행 상태만 확인한다', () => {
  const rows = flow(false);
  const unreadable = { get: () => assert.fail('private') };
  for (const i of [0, 6, 9]) {
    Object.defineProperty(rows[i].command, Object.keys(rows[i].command)[0], unreadable);
    Object.defineProperty(rows[i].metadata, 'evaluatedCommand', unreadable);
  }
  assert.deepEqual(loginWindow(rows, 'absent'), { start: base, end: base + 16 });
});

test('분기·화면·입력·시각·실행 상태가 다르면 증거 생성을 거부한다', () => {
  assert.throws(() => loginWindow(flow(true), 'wrong'));
  assert.throws(() => loginWindow(flow(false), 'ok'));
  for (const mutate of [
    (rows) => rows.splice(6, 1),
    (rows) => rows.splice(9, 0, rows[9]),
    (rows) => {
      rows[12].metadata.status = 'SKIPPED';
    },
    (rows) => {
      rows[9].metadata.status = 'FAILED';
    },
    (rows) => {
      delete rows[14].metadata.timestamp;
    },
    (rows) => {
      rows[15].metadata.timestamp = base;
    },
    (rows) => {
      rows[13].metadata.evaluatedCommand.assertConditionCommand.condition.visible.textRegex = 'private';
    },
    (rows) => {
      rows.pop();
    },
  ]) {
    const rows = flow(false);
    mutate(rows);
    assert.throws(() => loginWindow(rows, 'absent'));
  }
});

test('CLI는 서로 다른 세 실행의 마지막 확인 시각과 해시만 내보내고 중복·손상 파일은 거부한다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'login-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const apk = join(dir, 'private.apk');
  writeFileSync(apk, 'fake APK');
  const files = [0, 1, 2].map((i) => {
    const path = join(dir, 'private' + i + '.json');
    writeFileSync(path, JSON.stringify(flow(i === 2, i * 100)));
    return path;
  });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const good = run(sha, apk, ...files);
  assert.equal(good.status, 0);
  assert.equal(good.stderr, '');
  assert.deepEqual(JSON.parse(good.stdout), {
    kind: 'android-login',
    key: hash(JSON.stringify(['safori-team/SAFORI-Front', sha])),
    apkHash: hash('fake APK'),
    verifiedAt: new Date(base + 216).toISOString(),
    scenarios: ['absent', 'wrong', 'ok'],
  });
  const rejected = [run(sha, apk, files[0], files[0], files[2]), run('dev', apk, ...files)];
  writeFileSync(files[1], 'private');
  rejected.push(run(sha, apk, ...files));
  for (const result of rejected) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private|commands|\//);
  }
});

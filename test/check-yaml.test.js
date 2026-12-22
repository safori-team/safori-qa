import test from 'node:test';
import assert from 'node:assert/strict';
import { checkYaml } from '../shared/steps.js';

test('앱 아이디에 잘못된 접미사가 붙으면 거부한다', () => {
  const r = checkYaml('appId: com.safori.app.dev-other\n---\n', '어르신');
  assert.deepEqual(r.errors, ['어르신 시나리오의 appId 는 com.safori.app.dev 이어야 해요']);
});

test('첫 구분자 뒤에만 앱 아이디가 있으면 거부한다', () => {
  for (const yaml of [
    '---\nappId: com.safori.app.dev\n',
    '# 메모\n\n---\nappId: com.safori.app.dev\n---\n',
    '--- # 본문\r\nappId: com.safori.app.dev\r\n---\r\n',
  ]) {
    assert.deepEqual(checkYaml(yaml, '어르신').errors, ['맨 위에 appId 를 써 주세요']);
  }
});

test('따옴표 없는 값과 짝이 맞는 작은따옴표 및 큰따옴표를 허용한다', () => {
  for (const value of ['com.safori.app.dev', "'com.safori.app.dev'", '"com.safori.app.dev"']) {
    const yaml = `# 메모\r\n\r\nappId: ${value}  # 앱 이름\r\nname: 예제\r\n---  \r\n- back\r\n`;
    assert.deepEqual(checkYaml(yaml, '어르신'), { role: '어르신', errors: [] });
  }
});

test('첫 구분자 뒤의 앱 아이디는 검사하지 않는다', () => {
  const yaml = 'appId: com.safori.app.dev  \n--- # 본문\nappId: com.safori.care.dev\n---\n';
  assert.deepEqual(checkYaml(yaml, '어르신').errors, []);
});

test('헤더에 앱 아이디가 중복되면 거부한다', () => {
  for (const value of ['com.safori.app.dev', 'com.safori.care.dev', '']) {
    const yaml = `appId: com.safori.app.dev\nappId: ${value}\n---\n`;
    assert.deepEqual(checkYaml(yaml, '어르신').errors, ['appId 는 한 번만 써 주세요']);
  }
});

test('따옴표가 맞지 않거나 값 뒤에 다른 문자가 있으면 거부한다', () => {
  for (const value of [
    '"com.safori.app.dev',
    "com.safori.app.dev'",
    `"com.safori.app.dev'`,
    '"com.safori.app.dev"-other',
    'com.safori.app.dev/other',
    'com.safori.app.dev other',
    'com.safori.app.dev#other',
    '\ncom.safori.app.dev',
  ]) {
    assert.ok(checkYaml(`appId: ${value}\n---\n`, '어르신').errors.length > 0);
  }
});

test('잘못된 역할과 앱의 기존 오류 문구를 유지한다', () => {
  const yaml = 'appId: com.safori.app.dev\n---\n';
  assert.deepEqual(checkYaml(yaml, '운영자'), {
    role: null,
    errors: ['역할은 어르신 · 보호자 · 관리자 · 기관관리자 중 하나예요'],
  });
  assert.deepEqual(checkYaml(yaml, '관리자').errors, ['관리자 시나리오의 appId 는 com.safori.care.dev 이어야 해요']);
});

test('구분자가 없으면 기존 오류 문구를 유지한다', () => {
  assert.deepEqual(checkYaml('appId: com.safori.app.dev\n- back\n', '어르신').errors, ["appId 아래에 '---' 줄이 필요해요"]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planLoginTest } from '../sentry-login-test.js';
import { editFiles } from '../work.js';
import { scrub } from '../policy.js';

const path = 'apps/user/__tests__/login-fail-reason.test.tsx';
const source = readFileSync(new URL('fixtures/login-fail-reason.test.tsx.txt', import.meta.url), 'utf8');
const details = { method: 'POST', status: '400', path: '/v1/api/auth/sign-in', code: '4052' };

test('확인된 로그인 4052에만 고정된 검증을 추가하고 401 동작과 나머지 소스를 보존한다', () => {
  const edit = planLoginTest(path, source, details);
  assert.deepEqual(Object.keys(edit).sort(), ['after', 'before', 'path']);
  assert.deepEqual(
    planLoginTest(path, source, {
      ...details,
      path: '/auth/sign-in',
      message: 'untrusted',
      username: 'secret',
    }),
    edit,
  );
  const files = editFiles([edit], { [path]: source }, { entries: [{ path }] }, ['apps/user/']);
  assert.deepEqual(Object.keys(files), [path]);
  const result = files[path];
  assert.equal(scrub(result), result);
  assert.equal(result.replace(edit.after, edit.before), source);
  assert.ok(result.endsWith(source.slice(source.indexOf('401 인증 안내'))));
  assert.match(result, /axiosErrorWithStatus\(400\)[\s\S]*code: 4052,[\s\S]*failLogin\(error\)/);
  assert.match(edit.after, /getByText\(CREDENTIALS_MESSAGE\).*toBeTruthy/);
  for (const name of ['NETWORK_MESSAGE', 'UNAVAILABLE_MESSAGE'])
    assert.ok(edit.after.includes('queryByText(' + name + ')).toBeNull()'));
  assert.match(edit.after, /screen\.toJSON\(\).*not\.toMatch/);
  assert.ok(edit.after.includes('존재하지 않는|미등록|4052|private-login-'));
  assert.equal(planLoginTest(path, result, details), undefined);
  assert.throws(() => editFiles([edit], files, { entries: [{ path }] }, ['apps/user/']), /edit mismatch/);
  assert.throws(
    () => editFiles([edit], { [path]: source }, { entries: [{ path }] }, ['apps/care/']),
    /invalid edit/,
  );
});

test('다른 경로, 다른 서버 오류 코드, 후보 경로, 근거 누락은 지원하지 않는다', () => {
  for (const other of [path.replace('user', 'care'), '../' + path, 'apps/user/login.tsx', undefined])
    assert.equal(planLoginTest(other, source, details), undefined);
  for (const override of [
    { method: 'GET' },
    { method: undefined },
    { path: '/v1/api/auth/sign-up' },
    { path: undefined, httpCandidates: [details] },
    { status: '401' },
    { status: undefined },
    { code: '4053' },
    { code: '4351' },
    { code: undefined },
  ])
    assert.equal(planLoginTest(path, source, { ...details, ...override }), undefined);
  assert.equal(planLoginTest(path, source), undefined);
});

test('이미 보완된 테스트, 중복, 비표준 구조, 불완전한 401 검증에는 손대지 않는다', () => {
  for (const changed of [
    undefined,
    '',
    source + source,
    source.replace('400·401', '401'),
    source.replace('401));', '400));'),
    source.replace('describe(', 'it("별도 검증", () => failLogin(axiosErrorWithStatus(400)));\ndescribe('),
    source.replace('describe(', 'const known = 4052;\ndescribe('),
    source.replace('it("', 'it.skip("'),
    source.replace('describe(', 'describe.only('),
    source.replace('function failLogin', 'function rejectLogin'),
    source.replace('const UNAVAILABLE_MESSAGE', 'const SOMETHING_ELSE'),
    source.replace('toBeTruthy', 'toBeFalsy'),
    source.replace('    failLogin(', '    // failLogin('),
    source.replace('  it("', '  /* it("'),
    source.slice(0, -5),
  ])
    assert.equal(planLoginTest(path, changed, details), undefined);
});

test('줄바꿈이 CRLF인 원본은 새 테스트도 CRLF를 유지한다', () => {
  const edit = planLoginTest(path, source.replaceAll('\n', '\r\n'), details);
  assert.equal(edit.after, planLoginTest(path, source, details).after.replaceAll('\n', '\r\n'));
});

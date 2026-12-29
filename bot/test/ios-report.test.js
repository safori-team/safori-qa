import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { iosReport } from '../ios-report.js';

const card = { environment: 'user-testflight-alpha' };
const question = '최근 배포된 OTA 커밋과 아이폰 로그인 결과는?';
const updateId = '12345678-aabb-40cc-9032-123456abcdef';
const runtimeVersion = 'b'.repeat(40);
const keyFor = (id, runtime = runtimeVersion, channel = card.environment) =>
  createHash('sha256')
    .update(JSON.stringify(['ios', channel, runtime, id]))
    .digest('hex');
const ota = {
  kind: 'ota',
  key: keyFor(updateId),
  commit: 'a'.repeat(40),
  publishedAt: '2025-12-22T23:55:31.000Z',
};
const login = {
  kind: 'ios-login',
  key: ota.key,
  commit: ota.commit,
  updateId,
  runtimeVersion,
  version: '1.0.5',
  build: '2',
  verifiedAt: '2025-12-23T01:30:00Z',
  scenarios: ['absent', 'wrong', 'ok'],
  sentryMatch: true,
};
const ask = (rows) => iosReport(question, card, rows);

test('TestFlight 알파의 최신 검토 기록에 한해 실기기 통과 항목, Sentry 대조와 한계를 답한다', () => {
  const rows = Object.freeze([login, { kind: 'android-login', key: ota.key }, ota]);
  const answer = ask(rows);
  assert.match(answer, /검토.*OTA.*2025-12-23 08:55 KST/);
  assert.match(answer, /커밋 aaaaaaaa.*ID 12345678/);
  assert.match(answer, /iPhone.*2025-12-23 10:30 KST.*1\.0\.5.*빌드 2/);
  assert.match(answer, /3\/3 통과.*미등록 아이디.*틀린 비밀번호.*정상 로그인/);
  assert.match(answer, /Sentry.*일치\n.*이후 배포.*과거 장애 복구.*미확인/);
  assert.doesNotMatch(answer, /aaaaaaaaa|12345678-|bbbbbbbb|https?:|실시간 조회/);
  for (const text of [
    '최근 OTA는?',
    '최신 커밋?',
    '새로 나온 ota',
    '방금 커밋',
    '이번 OTA',
    '아이폰',
    'iPhone에서?',
    '실기기 결과는?',
  ])
    assert.equal(iosReport(text, card, rows), answer);
  for (const text of [
    'OTA는?',
    '커밋',
    '최근 로그인은?',
    '최신 quota',
    '과거 실기기',
    '그 날 아이폰',
    '당시 iPhone',
    '그때 OTA와 이번 OTA',
    null,
  ])
    assert.equal(iosReport(text, card, rows), undefined);
  for (const environment of ['user-dev', 'user-prod', 'alpha', null])
    assert.equal(iosReport(question, { environment }, rows), undefined);
});

test('부분 검증, 화면만 확인한 경우와 Sentry 미확인을 통과나 실패로 추정하지 않는다', () => {
  const partial = ask([ota, { ...login, sentryMatch: false, scenarios: ['ok'] }]);
  assert.match(partial, /1\/3 통과.*정상 로그인.*나머지는 미확인/);
  assert.match(partial, /Sentry.*미확인/);
  assert.doesNotMatch(partial, /미등록|비밀번호|실패/);
  const screen = ask([ota, { ...login, scenarios: [], sentryMatch: false }]);
  assert.match(screen, /화면만 확인.*0\/3/);
  assert.doesNotMatch(screen, /0\/3 통과|정상 로그인|실패/);
});

test('최신 OTA의 검증만 사용하고 중복, 미등록, 키 또는 전체 SHA 불일치 시 과거 기록으로 대체하지 않는다', () => {
  const id = updateId.replace('12345678', 'deadbeef');
  const newer = { ...ota, key: keyFor(id), publishedAt: '2025-12-23T01:00:00Z' };
  const newerTest = { ...login, key: newer.key, updateId: id, scenarios: ['wrong'] };
  const result = ask([newer, login, ota, newerTest]);
  assert.match(result, /deadbeef[\s\S]*1\/3 통과.*틀린 비밀번호/);
  assert.doesNotMatch(result, /12345678|3\/3 통과/);
  for (const rows of [
    undefined,
    [],
    [login],
    [ota],
    [ota, login, newer],
    [ota, login, newer, { ...newerTest, commit: 'a'.repeat(39) + 'e' }],
    [ota, login, { ...newer, commit: null }, { ...newerTest, commit: null }],
    [ota, login, { ...newer, publishedAt: ota.publishedAt }, newerTest],
    [ota, login, { ...ota, publishedAt: '2025-12-22T00:00:00Z' }],
    [ota, login, { ...login, sentryMatch: false }],
    [ota, { ...login, runtimeVersion: 'd'.repeat(40) }],
    [ota, { ...login, updateId: id }],
  ])
    assert.equal(ask(rows), undefined);
  const key = keyFor(updateId, runtimeVersion, 'user-prod');
  assert.equal(
    ask([
      { ...ota, key },
      { ...login, key },
    ]),
    undefined,
  );
});

test('기록 시각, OTA 식별자와 허용된 필드만 검증하며 원문이나 링크를 출력하지 않는다', () => {
  const link = 'https://example.invalid/@everyone';
  assert.doesNotMatch(ask([ota, { ...login, extra: link }]), /https|everyone/);
  for (const publishedAt of [
    'invalid',
    '2025-02-31T00:00:00Z',
    '2025-12-23T03:00:00Z',
    '2999-01-01T00:00:00Z',
  ])
    assert.equal(ask([{ ...ota, publishedAt }, login]), undefined);
  for (const patch of [
    { verifiedAt: '2999-01-01T00:00:00Z' },
    { verifiedAt: '2025-12-23' },
    { version: link },
    { build: link },
    { sentryMatch: 'true' },
    { scenarios: [link] },
    { scenarios: ['ok', 'ok'] },
    { scenarios: null },
  ])
    assert.equal(ask([ota, { ...login, ...patch }]), undefined);
  for (const patch of [{ commit: link }, { runtimeVersion: link }, { updateId: link }]) {
    const changed = { ...login, ...patch };
    const key = keyFor(changed.updateId, changed.runtimeVersion);
    assert.equal(
      ask([
        { ...ota, key, commit: changed.commit },
        { ...changed, key },
      ]),
      undefined,
    );
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, dailyReport, explainTriage } from '../triage.js';
import { openStore } from '../store.js';

const now = Date.parse('2026-12-29T01:00:00Z');
const card = { environment: 'user-testflight-alpha', status: 400 };
const details = {
  path: '/auth/sign-in',
  method: 'POST',
  status: '400',
  code: '4052',
  occurredAt: new Date(now).toISOString(),
};
const sample = {
  details,
  stats: { recent: { tenMinuteCount: 2, partial: false } },
  triage: { publishedAt: new Date(now - 301000).toISOString() },
};
test('배포 시각과 완료된 표본을 확인한 소수 로그인 거절만 요약 후보로 둔다', () => {
  assert.equal(classify(card, sample).route, 'digest');
  for (const delta of [
    { triage: {} },
    { stats: {} },
    { stats: { recent: { partial: true, tenMinuteCount: 2 } } },
    { details: { ...details, path: '/other' } },
    { details: { ...details, code: '123' } },
  ])
    assert.equal(classify(card, { ...sample, ...delta }).route, 'model');
  assert.equal(
    classify({ network: true }, { ...sample, details: { occurredAt: details.occurredAt } }).reason,
    'network',
  );
});
test('동일한 표본이어도 우선 확인 사유가 있으면 중복으로 처리하지 않는다', () => {
  const previous = { ...classify(card, sample), received: now - 59999 };
  const run = (c, s) => classify({ ...card, ...c }, { ...sample, ...s }, previous, now).reason;
  assert.equal(run(), 'duplicate');
  assert.equal(run({ fatal: true }), 'fatal');
  assert.equal(run({ status: 503 }), 'server');
  assert.equal(run({ status: 429 }), 'quota');
  assert.equal(run({}, { stats: { recent: { tenMinuteCount: 6, partial: true } } }), 'burst');
  assert.equal(run({}, { triage: { publishedAt: new Date(now - 300000).toISOString() } }), 'deploy');
  assert.equal(run({}, { details: { ...details, code: '4053' } }), 'change');
  assert.equal(run({}, { details: { ...details, path: '/emergency' } }), 'protected');
  assert.equal(run({}, { loginProof: { ota: { commitConflict: true } } }), 'conflict');
  assert.equal(classify(card, sample, previous, now + 1).route, 'digest');
});
test('일일 보고는 수신 ID를 한 번만 세고 다른 채널과 기간을 제외한다', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const db = store.triage;
  const receipt = { id: '1', channel: 'a', card, issue: '12', received: now - 86400000 + 1 };
  db.record(receipt);
  db.model('1');
  db.record(receipt, sample);
  db.record({ ...receipt, id: '2', channel: 'b', card: { status: 429 } });
  db.record({ ...receipt, id: '3', received: receipt.received - 1 });
  db.record({ ...receipt, id: '4', received: now + 1 });
  const report = dailyReport(store, 'a', now);
  assert.match(report, /2026-12-28 10:00 ~ 2026-12-29 10:00 KST/);
  assert.match(report, /수신 1건 · 초기 분석 모델 요청 1회/);
  assert.match(report, /인증 · 4052 1건/);
  assert.doesNotMatch(report, /429|sign-in/);
  assert.match(dailyReport(store, 'b', now), /429/);
  assert.match(dailyReport(store, 'c', now), /없었다고 단정할 수 없습니다/);
});
test('과거 표본을 재분류할 때 당시 집계를 사용하고 원문은 제외한다', () => {
  const out = explainTriage(card, {
    ...sample,
    details: { ...details, message: 'private' },
    stats: { recent: { count: 0 }, incidentWindow: { tenMinuteCount: 7, partial: false } },
  });
  assert.match(out, /우선 확인/);
  assert.match(out, /같은 이슈 7건/);
  assert.doesNotMatch(out, /private/);
});

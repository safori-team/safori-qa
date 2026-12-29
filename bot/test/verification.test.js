import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { otaEvidence, androidReport } from '../verification.js';
import { github, githubPermissions } from '../github.js';
import { sentryEvidence } from '../sentry-query.js';
import { loginAnswer } from '../sentry-login.js';

const sha = 'b'.repeat(40);
const key = (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const repo = 'safori-team/SAFORI-Front';
const channel = 'user-testflight-alpha';
const id = '12345678-aabb-40cc-9032-123456abcdef';
const card = { environment: channel };
const details = { version: '1.2.3', build: '2', occurredAt: '2025-12-22T23:24:57.000Z' };
const app = { app_identifier: 'com.safori.app', app_id: id, app_version: '1.2.3', app_build: '2' };
const ota = { channel, update_id: id, runtime_version: sha, is_embedded_launch: false };
const update = {
  kind: 'ota',
  key: key(['ios', channel, sha, id]),
  publishedAt: '2025-12-22T10:17:00Z',
  commit: 'a'.repeat(40),
};
const report = { channel, update_id: id, runtime_version: sha, git_sha: update.commit };
const evidence = (change = {}, records = [update], safori_ota) =>
  otaEvidence({ contexts: { app, ota_updates: { ...ota, ...change }, safori_ota } }, card, details, records);
test('Expo에 기록된 업데이트와 런타임, 시각이 맞을 때만 등록한 커밋을 사용한다', () => {
  assert.deepEqual(evidence(), {
    update: '12345678',
    runtime: 'bbbbbbbb',
    published: '2025-12-22 19:17 KST',
    publishedAt: update.publishedAt,
    commit: 'aaaaaaaa',
  });
  for (const records of [[], [update, update], [{ ...update, publishedAt: '2025-12-23T00:00:00Z' }]])
    assert.deepEqual(evidence({}, records), { update: '12345678', runtime: 'bbbbbbbb' });
  assert.equal(evidence({ runtime_version: 'd'.repeat(40) }).commit, undefined);
  assert.equal(evidence({}, [{ ...update, commit: null }]).commit, undefined);
  assert.deepEqual(evidence({ is_embedded_launch: true }), { embedded: true });
  for (const change of [
    { is_emergency_launch: true },
    { channel: 'user-prod' },
    { update_id: 'private' },
    { runtime_version: null },
  ])
    assert.equal(evidence(change), undefined);
});
test('TestFlight 로그인 이벤트에서 온 앱 보고 커밋은 검토 기록과 구분해 앞 8자리만 답한다', async (t) => {
  const event = {
    groupID: '1',
    projectID: '2',
    dateCreated: details.occurredAt,
    tags: [{ key: 'environment', value: channel }],
    contexts: {
      app,
      ota_updates: ota,
      safori_ota: { ...report, private: 'hidden' },
      api: { method: 'POST', url: '/v1/api/auth/sign-in', status: '400', responseCode: '4052' },
    },
  };
  const group = { id: '1', status: 'unresolved', project: { id: '2', slug: 'app' } };
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(url.includes('/events/latest/') ? event : group),
  );
  const found = await sentryEvidence({}, { app: repo }, '1', card, new AbortController().signal);
  assert.deepEqual(found.loginProof.ota, {
    update: '12345678',
    runtime: 'bbbbbbbb',
    reportedCommit: 'aaaaaaaa',
  });
  const ask = () => loginAnswer(found, card, '당시 실행한 Git SHA는 뭐야?');
  assert.match(ask(), /앱 보고.*aaaaaaaa.*Expo.*확인하지 못/);
  assert.doesNotMatch(ask(), /aaaaaaaaa|bbbbbbbbb|12345678-|hidden|Expo에 기록된 Front 커밋/);
  found.loginProof.ota = evidence({}, [{ ...update, commit: null }], report);
  assert.match(ask(), /배포 기록과 일치.*KST\n앱 보고.*aaaaaaaa/);
  found.loginProof.ota = evidence({}, [update], report);
  assert.match(ask(), /Expo에 기록된 Front 커밋 aaaaaaaa/);
  assert.doesNotMatch(ask(), /앱 보고/);
  // 앞 8자리가 같은 SHA도 전체 해시로 대조한다.
  found.loginProof.ota = evidence({}, [update], { ...report, git_sha: 'a'.repeat(39) + 'b' });
  assert.equal(found.loginProof.ota.commit, undefined);
  assert.equal(found.loginProof.ota.reportedCommit, undefined);
  assert.match(ask(), /경고.*앱 보고.*확정할 수 없/);
  assert.doesNotMatch(ask(), /aaaaaaaa/);
});
test('앱 보고는 실제 OTA와 같은 식별자 및 소문자 40자리 SHA만 허용한다', () => {
  for (const bad of [
    { channel: 'user-prod' },
    { update_id: id.toUpperCase() },
    { update_id: undefined },
    { runtime_version: 'd'.repeat(40) },
    { git_sha: 'A'.repeat(40) },
    { git_sha: 'a'.repeat(39) },
    { git_sha: 'a'.repeat(40) + '\n@everyone' },
    { git_sha: null },
  ]) {
    assert.deepEqual(evidence({}, [], { ...report, ...bad }), evidence({}, []));
    assert.deepEqual(evidence({}, [update], { ...report, ...bad }), evidence());
  }
  for (const change of [
    { is_embedded_launch: true },
    { is_embedded_launch: undefined },
    { is_emergency_launch: true },
    { channel: 'user-prod' },
    { update_id: 'private' },
    { runtime_version: 'invalid' },
  ])
    assert.deepEqual(evidence(change, [], { ...report, ...change }), evidence(change, []));
  const event = { contexts: { app, ota_updates: ota, safori_ota: report } };
  assert.equal(otaEvidence(event, { environment: 'user-prod' }, details, []), undefined);
  assert.equal(otaEvidence(event, card, { ...details, build: '3' }, []), undefined);
  for (const rows of [[update, update], [{ ...update, publishedAt: '2025-12-23T00:00:00Z' }]])
    assert.deepEqual(evidence({}, rows, report), evidence({}, []));
});
test('Android 검증은 동일 Head에 세 시나리오가 모두 기록된 건에 한한다', () => {
  const record = {
    key: key([repo, sha]),
    kind: 'android-login',
    verifiedAt: '2025-12-23T00:00:00Z',
    apkHash: 'a'.repeat(64),
    scenarios: ['absent', 'wrong', 'ok'],
  };
  assert.match(androidReport(repo, sha, [record]), /에뮬레이터.*3\/3 통과/);
  assert.equal(androidReport(repo, 'd'.repeat(40), [record]), '');
  assert.equal(androidReport('other/Front', sha, [record]), '');
  for (const rows of [
    [record, record],
    [{ ...record, apkHash: '' }],
    [{ ...record, verifiedAt: '2999-01-01' }],
    [{ ...record, scenarios: ['ok'] }],
  ])
    assert.equal(androidReport(repo, sha, rows), '');
});
test('서버 배포 조회는 고정된 브랜치의 시각 필터와 Actions 읽기만 허용한다', async () => {
  const calls = [];
  const wire = async (path) => calls.push(path);
  const opts = { TASK_REPOSITORY: 'safori-team/SAFORI-Server', TASK_BASE: 'develop', TASK_PATHS: 'src/' };
  const server = await github(opts, wire);
  assert.equal((await github({ ...opts, TASK_REPOSITORY: repo }, wire)).deploymentRuns, undefined);
  await assert.rejects(server.deploymentRuns('2025-12-22T00:00:00Z&branch=prod'));
  await server.deploymentRuns('2025-12-22T00:00:00Z');
  assert.deepEqual(calls, [
    '/actions/workflows/deploy.yml/runs?branch=develop&status=success&event=push&created=%3C2025-12-22T00%3A00%3A00Z&per_page=10',
  ]);
  assert.deepEqual(githubPermissions(calls[0], 'GET'), { actions: 'read' });
});

test('4053의 배포 질문은 해당 이벤트의 OTA를 표시하고 4052 분석을 재사용하지 않는다', () => {
  const found = {
    repo,
    details: { ...details, method: 'POST', status: '400', code: '4053', path: '/v1/api/auth/sign-in' },
    loginProof: { ota: evidence() },
  };
  const answer = loginAnswer(found, card, '해당 오류에서 실행된 OTA와 Git 커밋은?');
  assert.match(answer, /4053.*비밀번호 불일치[\s\S]*12345678[\s\S]*aaaaaaaa/);
  assert.doesNotMatch(answer, /4052|조회 실패/);
  assert.equal(loginAnswer(found, card, '계정 등록 문제야?'), undefined);
  assert.equal(loginAnswer({ ...found, loginProof: {} }, card, 'OTA 커밋은?'), undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { otaEvidence, androidReport } from '../verification.js';
import { github, githubPermissions } from '../github.js';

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
const evidence = (change = {}, records = [update]) =>
  otaEvidence({ contexts: { app, ota_updates: { ...ota, ...change } } }, card, details, records);
test('Expo에 기록된 업데이트와 런타임, 시각이 맞을 때만 등록한 커밋을 사용한다', () => {
  assert.deepEqual(evidence(), {
    update: '12345678',
    runtime: 'bbbbbbbb',
    published: '2025-12-22 19:17 KST',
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

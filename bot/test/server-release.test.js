import test from 'node:test';
import assert from 'node:assert/strict';
import { serverRelease } from '../server-release.js';

const repo = 'safori-team/SAFORI-Server';
const card = { environment: 'user-testflight-alpha' };
const details = {
  occurredAt: '2026-12-22T23:24:00.500Z',
  status: '400',
  method: 'POST',
  path: '/v1/api/auth/sign-in',
};
const found = { repo: 'safori-team/SAFORI-Front', details };
const run = {
  id: 48589599192,
  path: '.github/workflows/deploy.yml',
  event: 'push',
  repository: { full_name: repo },
  head_repository: { full_name: repo },
  head_branch: 'develop',
  head_sha: '6f130227214f6ae5a0c2ebf792f8405a02e32249',
  html_url: 'https://github.com/safori-team/SAFORI-Server/actions/runs/48589599192',
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-10T16:11:32Z',
  run_started_at: '2026-12-10T16:11:32Z',
  updated_at: '2026-12-10T16:16:51Z',
  display_title: 'private-data',
};
const other = {
  ...run,
  id: 12,
  html_url: 'https://github.com/' + repo + '/actions/runs/12',
  head_sha: 'b'.repeat(40),
};
const inspect = (runs) =>
  serverRelease({ git: { repo, deploymentRuns: async () => ({ workflow_runs: runs }) }, found, card });

test('알파 로그인 이벤트 전 마지막 성공 기록의 시각·경과·커밋·검증한 링크만 남긴다', async () => {
  const signal = AbortSignal.timeout(1000);
  const calls = [];
  const git = {
    repo,
    deploymentRuns: async (...args) => {
      calls.push(args);
      return {
        total_count: 58,
        workflow_runs: [
          { ...other, updated_at: '2026-12-10T16:12:00Z' },
          run,
          { ...other, updated_at: '2026-12-22T23:24:01Z' },
        ],
      };
    },
  };
  const text = await serverRelease({ git, found, card, signal });
  assert.deepEqual(calls, [['2026-12-22T23:24:00Z', signal]]);
  assert.match(text, /알파 서버.*2026-12-11 01:16:51 KST.*12일.*6f130227.*실제 처리 인스턴스 미확인/);
  assert.ok(text.includes('<' + run.html_url + '>'));
  assert.doesNotMatch(text, /private|bbbbbbbb/);
});

test('발생 한 달 전보다 오래된 기록도 경과 일수를 표시한다', async () => {
  const date = '2026-11-01T04:00:00Z';
  assert.match(await inspect([{ ...run, created_at: date, run_started_at: date, updated_at: date }]), /52일/);
});

test('대상 저장소·시각·앱·API·응답 상태가 맞지 않으면 읽지 않는다', async () => {
  let count = 0;
  const git = { repo, deploymentRuns: async () => count++ };
  for (const override of [
    { git: { ...git, repo: 'fork/SAFORI-Server' } },
    { git: { repo } },
    { card: { environment: 'user-prod' } },
    { card: { environment: 'care-testflight-alpha' } },
    { found: { ...found, repo: 'other/repo' } },
    ...[
      { method: 'GET' },
      { path: '/auth/sign-in' },
      { status: '401' },
      { occurredAt: null },
      { occurredAt: '2026-02-30T00:00:00Z' },
    ].map((change) => ({ found: { ...found, details: { ...details, ...change } } })),
  ])
    assert.equal(await serverRelease({ git, found, card, ...override }), '');
  assert.equal(count, 0);
});

test('다른 실행·실패·잘못된 시간이나 링크·동시 완료한 서로 다른 커밋은 배포 증거로 쓰지 않는다', async () => {
  for (const runs of [
    null,
    [],
    [null],
    [run, other],
    ...[
      { repository: { full_name: 'other/repo' } },
      { head_repository: { full_name: 'other/repo' } },
      { event: 'workflow_dispatch' },
      { head_branch: 'main' },
      { path: '.github/workflows/docs.yml' },
      { status: 'in_progress' },
      { conclusion: 'skipped' },
      { conclusion: 'failure' },
      { html_url: run.html_url + '?private' },
      { id: 12 },
      { head_sha: 'private-sha' },
      { updated_at: '2026-12-22T23:24:00Z' },
      { updated_at: '2026-12-24T01:02:03Z' },
      { run_started_at: '2026-12-10T15:00:00Z' },
      { created_at: 'invalid' },
    ].map((change) => [{ ...run, ...change }]),
  ]) {
    const text = await inspect(runs);
    assert.match(text, /미확인/);
    assert.doesNotMatch(text, /https:|private|6f130227/);
  }
});

test('조회 오류 본문은 노출하지 않고 상위 취소는 전파한다', async () => {
  const git = {
    repo,
    deploymentRuns: async () => {
      throw Error('private-data');
    },
  };
  const result = await serverRelease({ git, found, card });
  assert.match(result, /미확인/);
  assert.doesNotMatch(result, /private/);
  await assert.rejects(serverRelease({ git, found, card, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
});

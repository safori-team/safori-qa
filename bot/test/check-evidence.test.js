import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEvidence } from '../check-evidence.js';
import { github, githubPermissions } from '../github.js';

const repo = 'safori-team/SAFORI-Front';
const sha = 'a'.repeat(40);
const url = 'https://github.com/' + repo + '/actions/runs/123/job/';
const job = (id, count, name = 'private job') => ({
  app: { slug: 'github-actions' },
  head_sha: sha,
  id,
  name,
  output: { annotations_count: count },
  status: 'completed',
  conclusion: 'success',
  html_url: url + id,
});
const warning = { annotation_level: 'warning', message: 'private warning', path: 'private path' };
const failure = { annotation_level: 'failure', message: 'Process completed with exit code 1.' };
const read = (runs, api, options = {}) =>
  checkEvidence({ runs, api, repo, sha, signal: new AbortController().signal, complete: true, ...options });

test('GitHub 검사 목록과 주석을 Checks 읽기만으로 조회하고 작업 결론과 실패 주석을 함께 안내한다', async () => {
  const calls = [];
  const git = await github(
    { TASK_REPOSITORY: repo, TASK_BASE: 'dev', TASK_PATHS: 'src/' },
    async (path, signal, method = 'GET') => {
      calls.push([method, githubPermissions(path, method)]);
      if (path === '/commits/' + sha + '/check-runs?per_page=100')
        return { total_count: 1, check_runs: [job(12, 1)] };
      if (path === '/check-runs/12/annotations?per_page=100') return [failure];
      throw new Error('unexpected route');
    },
  );
  const result = await git.checks(sha, new AbortController().signal);
  assert.match(result, /성공[\s\S]*실패 1건/);
  assert.deepEqual(calls, Array(2).fill(['GET', { checks: 'read' }]));
});

test('Front #146처럼 작업이 통과해도 실패 주석과 경고를 구분하고 E2E를 미실행으로 단정하지 않는다', async () => {
  const calls = [];
  const text = await read([job(160643026674, 1), job(160643027079, 2)], async (path) => {
    calls.push(path);
    return path.includes('160643027079') ? [warning, failure] : [warning];
  });
  assert.deepEqual(calls, [
    '/check-runs/160643026674/annotations?per_page=100',
    '/check-runs/160643027079/annotations?per_page=100',
  ]);
  assert.match(text, /실패 1건.*종료 코드 1.*경고 2건/);
  assert.match(text, /통과한 작업에 실패 주석/);
  assert.match(text, /이번 커밋의 검사 목록에 Android E2E 없음 · 실행 여부 미확인/);
  assert.ok(text.includes('<' + url + '160643027079>'));
  assert.ok(text.includes('<' + url + '160643026674>'));
  assert.doesNotMatch(text, /private|Process completed|미실행/);
});

test('E2E 작업, APK 빌드만 확인한 경우와 부분 조회를 구별하고 Front 이외에는 추정하지 않는다', async () => {
  const apk = job(1, 0, 'APK 빌드');
  assert.match(await read([apk]), /APK 빌드 등록 확인.*실행 여부 미확인/);
  for (const name of ['E2E (full)', 'E2E (smoke)', 'E2E (custom)', 'Maestro']) {
    const run = job(2, 0, name);
    assert.match(await read([apk, run]), /Android E2E 검사 등록 확인/);
    assert.match(await read([{ ...run, conclusion: 'skipped' }]), /건너뜀/);
  }
  assert.match(await read([job(1, 0)], undefined, { complete: false }), /등록 여부 미확인/);
  assert.equal(await read([apk], undefined, { repo: 'other/SAFORI-Front' }), '');
  assert.equal(await read([{ ...apk, app: undefined }]), '');
  const failed = await read([{ ...apk, conclusion: 'failure' }]);
  assert.ok(failed.includes('실패 작업 <' + url + '1>'));
});

test('다른 앱·커밋·잘못된 ID를 조회하지 않고 임의 링크와 메시지·로그·이름을 버린다', async () => {
  const requests = [];
  const valid = job(4, 1);
  const text = await read(
    [
      { ...job(1, 1), app: { slug: 'foreign' } },
      { ...job(2, 1), head_sha: 'b'.repeat(40) },
      job('../3', 1),
      { ...valid, html_url: url + '4?token=private', details_url: url + '5' },
      { ...job(5, 1), html_url: url.replace('github.com', 'github.com.example.org') + '5' },
      { ...job(6, 1), html_url: url.replace(repo, 'other/SAFORI-Front') + '6' },
    ],
    async (path) => {
      requests.push(path);
      return [{ annotation_level: 'failure', message: '@everyone private', raw_details: 'private' }];
    },
  );
  assert.deepEqual(
    requests,
    [4, 5, 6].map((id) => '/check-runs/' + id + '/annotations?per_page=100'),
  );
  assert.match(text, /실패 3건/);
  assert.doesNotMatch(text, /https:|private|@everyone|Android E2E 없음/);
});

test('작업당 100건, 최대 4개만 조회하고 개별 오류가 나도 확인한 주석만 집계한다', async () => {
  let calls = 0;
  const text = await read([job(1, 101), job(2, 1), job(3, 1), job(4, 1), job(5, 1)], async () => {
    calls++;
    if (calls === 1) return Array(101).fill(warning);
    if (calls === 2) throw Error('private');
    return [failure];
  });
  assert.equal(calls, 4);
  assert.match(text, /실패 2건.*경고 100건/);
  assert.match(text, /일부 주석 미확인/);
  assert.equal(text.match(/https:/g).length, 2);
  assert.doesNotMatch(text, /private/);
});

test('주석 조회 시간이 지나면 대기를 중단하고 작업 취소는 전파한다', async (t) => {
  let deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const stalled = () => new Promise(() => {});
  const result = read([job(1, 1)], stalled);
  assert.deepEqual(timeout.mock.calls[0].arguments, [3500]);
  deadline.abort();
  assert.match(await result, /일부 주석 미확인/);
  deadline = new AbortController();
  const controller = new AbortController();
  const cancelled = read([job(1, 1)], stalled, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
});

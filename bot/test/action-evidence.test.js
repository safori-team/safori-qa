import test from 'node:test';
import assert from 'node:assert/strict';
import { actionEvidence } from '../action-evidence.js';

const sha = 'a'.repeat(40);
const job = (id, name) => ({
  id,
  name,
  head_sha: sha,
  app: { slug: 'github-actions' },
  status: 'completed',
  conclusion: 'success',
});
const tests = job(160643026674, '테스트 실행 (22.x)');
const lint = job(160643027079, '린트 & 타입체크 (22.x)');
const workflow = { path: '.github/workflows/e2e.yml', state: 'disabled_manually', name: 'private' };
const evidence = (config) =>
  actionEvidence({
    repo: 'safori-team/SAFORI-Front',
    sha,
    runs: [lint, tests],
    signal: new AbortController().signal,
    ...config,
  });
const stamp = (lines) => lines.map((line) => '2026-12-26T00:12:33.0000000Z ' + line).join('\r\n');
const testLog = stamp([
  '##[group]Run npm run test:ci',
  'private@example.com',
  'Test Suites: 48 passed, 48 total',
  'Tests:       435 passed, 435 total',
]);
const lintLog = stamp([
  '##[group]Run npx expo-doctor',
  '14/18 checks passed. 4 checks failed. Possible issues detected:',
  '✖ Check Expo config (app.json/ app.config.js) schema',
  'private-path',
  '✖ Check dependencies for packages that should not be installed directly',
  '✖ Check that required peer dependencies are installed',
  '✖ Check that packages match versions required by installed Expo SDK',
  '##[error]Process completed with exit code 1.',
]);

test('Front #146의 통과 작업에서 Jest와 Expo Doctor를 구분하고 E2E 현재 설정만 알린다', async () => {
  const calls = [];
  const text = await evidence({
    readJob: async (run, signal) => {
      calls.push(run.id);
      signal.throwIfAborted();
      return run.id === tests.id ? testLog : lintLog;
    },
    readWorkflow: async (signal) => {
      calls.push('workflow');
      signal.throwIfAborted();
      return workflow;
    },
  });
  assert.deepEqual(calls, [tests.id, lint.id, 'workflow']);
  assert.match(text, /^Jest.*435\/435.*48\/48/);
  assert.match(
    text,
    /Expo Doctor.*14\/18.*4개 실패.*설정 스키마.*직접 설치.*peer 의존성.*SDK 권장 버전.*종료 코드 1/,
  );
  assert.match(text, /Android E2E.*현재 수동 비활성화/);
  assert.doesNotMatch(text, /private|✖|packages|completed with|미실행|로그인|테스트 실행 \(22/);
});

test('다른 저장소·커밋·앱·작업명·상태와 미승인 콜백은 조회하지 않는다', async () => {
  const calls = [];
  const readJob = async () => {
    calls.push('job');
  };
  assert.equal(await evidence({}), '');
  assert.equal(await evidence({ repo: 'other/SAFORI-Front', readJob, readWorkflow: readJob }), '');
  assert.equal(await evidence({ sha: 'dev', readJob, readWorkflow: readJob }), '');
  assert.equal(
    await evidence({
      readJob,
      runs: [
        { ...tests, head_sha: 'b'.repeat(40) },
        { ...tests, app: { slug: 'private' } },
        { ...tests, status: 'in_progress' },
        { ...lint, conclusion: 'skipped' },
        { ...tests, id: 'invalid' },
        { ...lint, name: lint.name + ' private' },
      ],
    }),
    '',
  );
  assert.deepEqual(calls, []);
});

test('다른 실행 단계와 주석 원문은 버리고 확인된 숫자와 항목만 표시한다', async () => {
  const text = await evidence({
    readJob: async (run) =>
      run === tests
        ? stamp([
            '##[group]Run npm ci',
            'Tests: 99 passed, 99 total',
            '##[group]Run npm run test:ci',
            'Tests: 1 failed, 2 passed, 3 total',
          ])
        : stamp([
            '##[group]Run npx expo-doctor',
            '7/9 checks passed. 2 checks failed.',
            '✖ Check that required peer dependencies are installed',
            '✖ Check private @everyone',
            '##[group]Run something else',
            '##[error]Process completed with exit code 1.',
          ]),
    readWorkflow: async () => ({ ...workflow, path: '.github/workflows/other.yml' }),
  });
  assert.match(text, /Jest.*2\/3.*모음 미확인/);
  assert.match(text, /Expo Doctor.*7\/9.*2개 실패.*peer 의존성.*미확인/);
  assert.match(text, /E2E.*상태 미확인/);
  assert.doesNotMatch(text, /private|everyone|99|종료 코드|설정 스키마|수동|435|14\/18/);
});

test('모순된 숫자와 중복 작업은 집계하지 않고 부분 조회 실패와 구분한다', async () => {
  const text = await evidence({
    readJob: async (run) =>
      run === tests ? 'Tests: 9 passed, 3 total' : '7/9 checks passed. 4 checks failed.',
    readWorkflow: async () => {
      throw new Error('private');
    },
  });
  assert.match(text, /Jest.*미확인/);
  assert.match(text, /Expo Doctor.*미확인/);
  assert.match(text, /워크플로.*조회 실패/);
  assert.doesNotMatch(text, /private|9\/3|7\/9/);
  const calls = [];
  const partial = await evidence({
    runs: [tests, ...Array(8).fill(lint)],
    readJob: async (run) => {
      calls.push(run.id);
      return testLog;
    },
  });
  assert.deepEqual(calls, [tests.id]);
  assert.match(partial, /435\/435/);
  assert.match(partial, /Expo Doctor.*미확인/);
});

test('4초 후 완료된 근거는 유지하고 시간 초과와 사용자 취소를 구분한다', async (t) => {
  let timer = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal);
  const pending = () => new Promise(() => {});
  const result = evidence({
    readJob: async (run) => (run === tests ? pending() : '18/18 checks passed. No issues detected!'),
    readWorkflow: async () => ({ state: 'active' }),
  });
  assert.deepEqual(timeout.mock.calls[0].arguments, [4000]);
  timer.abort();
  const text = await result;
  assert.match(text, /Jest.*시간 초과/);
  assert.match(text, /Expo Doctor.*18\/18.*0개 실패/);
  assert.match(text, /E2E.*현재 활성/);
  timer = new AbortController();
  const controller = new AbortController();
  const cancelled = evidence({ signal: controller.signal, readJob: pending, readWorkflow: pending });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
});

test('통과한 작업의 실패 허용 여부는 해당 커밋의 CI 설정까지 확인해야 설명한다', async () => {
  const options = { runs: [lint], readJob: async () => lintLog };
  assert.match(await evidence({ ...options, verifyDoctor: async () => true }), /실패를 허용/);
  for (const verifyDoctor of [
    async () => false,
    async () => {
      throw Error('private');
    },
    undefined,
  ])
    assert.doesNotMatch(await evidence({ ...options, verifyDoctor }), /실패를 허용|private/);
  assert.doesNotMatch(
    await evidence({
      ...options,
      verifyDoctor: async () => true,
      runs: [{ ...lint, conclusion: 'failure' }],
    }),
    /실패를 허용/,
  );
});

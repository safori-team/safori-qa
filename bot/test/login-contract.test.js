import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginReview, frontRepo, serverRepo } from '../login-contract.js';
import { github } from '../github.js';
import { testDraftRequest } from '../sentry-login.js';

const tree = (path, sha) => ({ path, sha, mode: '100644', type: 'blob', size: 100 });
const screen = tree('apps/user/app/(auth)/login.tsx', '2c35587b2ef22f1ed903a4f5ea3e41959dcf8f5f');

test('검토한 경로와 파일 버전, 모드가 모두 일치해야 명세 근거를 사용한다', () => {
  const controller = tree(
    'src/main/java/com/safori/api/auth/controller/SecurityAccessApiController.java',
    'd948234f3611a80ddd9cdd96e3dcc773782ecc88',
  );
  const dto = tree(
    'src/main/java/com/safori/api/auth/dto/SignInRequest.java',
    '60847341d27eca3b31270cbf9949a72a55c37951',
  );
  assert.deepEqual(loginReview(serverRepo, [controller, dto]), { fields: true, lookup: false });
  for (const patch of [{ sha: 'b'.repeat(40) }, { path: 'other' }, { mode: '120000' }, { type: 'commit' }])
    assert.equal(loginReview(serverRepo, [controller, { ...dto, ...patch }]).fields, false);
  assert.equal(loginReview('another/SAFORI-Front', [screen]), undefined);
});

test('제외된 로그인 파일은 트리에서만 대조하고 내용 조회와 모델 입력을 차단한다', async () => {
  const requests = [];
  const git = await github(
    { TASK_REPOSITORY: frontRepo, TASK_PATHS: 'apps/', TASK_BASE: 'dev' },
    async (path) => {
      requests.push(path);
      if (path.startsWith('/git/ref/')) return { object: { sha: 'a'.repeat(40) } };
      if (path.startsWith('/git/commits/')) return { tree: { sha: 'b'.repeat(40) } };
      if (path.startsWith('/git/trees/')) return { tree: [screen] };
      assert.fail('본문 조회 금지');
    },
  );
  const signal = AbortSignal.timeout(1000);
  const snapshot = await git.snapshot({}, signal);
  assert.equal(snapshot.login.screen, true);
  assert.equal(snapshot.login.fields, false);
  assert.deepEqual(snapshot.entries, []);
  await assert.rejects(git.files(snapshot, [screen.path], signal), /file selection/);
  assert.deepEqual(await git.recentCommits(snapshot, [screen.path], signal), []);
  assert.equal(requests.length, 3);
});

test('테스트만 발행하려는 직접 명령과 일반 수정·예시·반문을 구분한다', () => {
  for (const s of [
    '테스트 전용 Draft PR 올려줘',
    '회귀 테스트만 Draft PR로 만들어 주세요',
    '로그인 실패 테스트만 드래프트 PR을 만들어줘',
  ])
    assert.equal(testDraftRequest(s), true, s);
  for (const s of [
    '테스트 전용 Draft PR 올려줘?',
    '“테스트 전용 Draft PR 올려줘”',
    '테스트 전용 Draft PR 올리지 마',
    '분석해서 Draft PR을 올려',
    '테스트 전용 Draft PR 올려줘 그리고 로그인 바꿔줘',
    'PR 없이 분석만 해줘',
  ])
    assert.equal(testDraftRequest(s), false, s);
});

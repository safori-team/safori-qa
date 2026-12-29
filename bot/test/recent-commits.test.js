import test from 'node:test';
import assert from 'node:assert/strict';
import { github, githubPermissions } from '../github.js';

const env = { TASK_REPOSITORY: 'org/Front', TASK_BASE: 'main', TASK_PATHS: 'src/,apps/' };
const screen = 'apps/user/app/(tabs)/diaries/[id].tsx';
const file = 'src/api.ts';
const sha = 'a'.repeat(40);
const snapshot = {
  sha,
  baseSha: 'b'.repeat(40),
  entries: [screen, file, 'src/third.ts'].map((path) => ({ path })),
};
const row = {
  sha: 'AB12CD34' + 'e'.repeat(32),
  commit: {
    message: 'private message',
    author: { name: 'private', email: 'private@example.org' },
    committer: { name: 'private', date: '2026-12-22T23:45:00Z' },
  },
};
const expected = { path: file, sha: 'ab12cd34', date: '2026-12-22T23:45:00.000Z' };

test('선택한 두 파일만 분석 커밋에 고정해 병렬로 조회하고 작성자·메시지를 제외한다', async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  const git = await github(env, async (url, signal, method, body) => {
    calls.push({ url, method, body, permissions: githubPermissions(url, method) });
    if (calls.length === 1) await pending.promise;
    return [row, { sha }];
  });
  const result = git.recentCommits(
    snapshot,
    [screen, screen, file, 'src/third.ts'],
    new AbortController().signal,
  );
  assert.equal(calls.length, 2);
  pending.resolve();
  assert.deepEqual(await result, [{ ...expected, path: screen }, expected]);
  assert.deepEqual(
    calls,
    ['apps%2Fuser%2Fapp%2F%28tabs%29%2Fdiaries%2F%5Bid%5D.tsx', 'src%2Fapi.ts'].map((path) => ({
      url: '/commits?sha=' + sha + '&path=' + path + '&per_page=1',
      method: 'GET',
      body: undefined,
      permissions: { contents: 'read' },
    })),
  );
});

test('브랜치 이름, 미허용·제외된 경로, 스냅숏에 없는 파일은 조회하지 않는다', async () => {
  let calls = 0;
  const git = await github(env, async () => {
    calls++;
  });
  const signal = new AbortController().signal;
  const forbidden = ['src/secret.ts', 'test/api.ts', 'src/../file.ts', 'src/file.ts&sha=main', null];
  const view = { sha, entries: forbidden.map((path) => ({ path })) };
  assert.deepEqual(await git.recentCommits(view, [...forbidden, file], signal), []);
  for (const invalid of ['main', sha + '&path=else', 'abc123', undefined, [sha]]) {
    assert.deepEqual(await git.recentCommits({ ...snapshot, sha: invalid }, [file], signal), []);
  }
  assert.equal(calls, 0);
});

test('한 파일의 조회 실패·잘못된 날짜·커밋 ID가 다른 파일의 확인 결과를 가리지 않는다', async () => {
  const signal = new AbortController().signal;
  for (const invalid of [
    new Error('github 403 private'),
    [],
    row,
    [{ ...row, sha: 'private' }],
    [{ ...row, commit: { committer: { date: '2026-02-30T00:00:00Z' } } }],
    [{ ...row, commit: { committer: { date: 'private' } } }],
  ]) {
    const git = await github(env, async (url) => {
      if (url.includes('src%2Fapi.ts')) return [row];
      if (invalid instanceof Error) throw invalid;
      return invalid;
    });
    assert.deepEqual(await git.recentCommits(snapshot, [screen, file], signal), [expected]);
  }
});

test('인증이 지연되면 4초 제한으로 일부 결과만 반환하고 사용자 취소는 그대로 전달한다', async (t) => {
  let deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let calls = 0;
  const git = await github(env, async (url) => {
    calls++;
    return url.includes('src%2Fapi.ts') ? [row] : new Promise(() => {});
  });
  const controller = new AbortController();
  const result = git.recentCommits(snapshot, [screen, file], controller.signal);
  assert.deepEqual(timeout.mock.calls[0].arguments, [4000]);
  deadline.abort();
  assert.deepEqual(await result, [expected]);
  deadline = new AbortController();
  const blocked = git.recentCommits(snapshot, [screen], controller.signal);
  controller.abort();
  await assert.rejects(blocked, { name: 'AbortError' });
  await assert.rejects(git.recentCommits(snapshot, [file], controller.signal), { name: 'AbortError' });
  assert.equal(calls, 3);
});

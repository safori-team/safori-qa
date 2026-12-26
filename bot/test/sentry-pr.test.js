import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSentryPR } from '../sentry-pr.js';

const repo = 'safori-team/SAFORI-Front';
const pr = {
  number: 7,
  url: 'https://github.com/' + repo + '/pull/7',
  branch: 'feat/task-20000000000000002',
  sha: 'a'.repeat(40),
};
const pull = {
  number: pr.number,
  html_url: pr.url,
  state: 'open',
  draft: true,
  merged: false,
  user: { type: 'Bot', login: 'safori-bot[bot]' },
  head: { ref: pr.branch, sha: pr.sha, repo: { full_name: repo } },
  base: { ref: 'dev', repo: { full_name: repo } },
  changed_files: 1,
  additions: 24,
  deletions: 0,
  title: 'private-title',
  body: 'private-body @everyone',
  comments_url: 'https://example.invalid/private-link',
};

async function inspect(changes = {}, options = {}) {
  const calls = [];
  const signal = AbortSignal.timeout(1000);
  const git = {
    repo,
    base: 'dev',
    pullState: async (number, sent) => {
      calls.push([number, sent]);
      return { ...pull, ...changes };
    },
  };
  const result = await inspectSentryPR({ git, pr, repo, signal, ...options });
  assert.deepEqual(calls, [[pr.number, signal]]);
  assert.doesNotMatch(JSON.stringify(result), /private-|@everyone|example\.invalid|feat\/task/);
  return result;
}

test('열린 Draft의 현재 커밋과 변경 건수를 확인하고 테스트 전용 범위와 복구 미확인을 구분한다', async () => {
  const result = await inspect({}, { testOnly: true });
  assert.equal(result.current, true);
  assert.equal(result.sha, pr.sha);
  assert.ok(result.text.includes(pr.url));
  assert.match(result.text, /Draft PR.*열림/);
  assert.match(result.text, /aaaaaaaa.*변경 파일 1개.*\+24줄.*0줄/);
  assert.match(result.text, /4052.*회귀 테스트만.*인증 동작은 수정하지.*복구 여부는 미확인/);
});

test('검토 가능, 병합됨, 병합 없이 닫힌 PR은 열린 Draft로 안내하지 않는다', async () => {
  for (const [changes, label] of [
    [{ draft: false }, /검토 가능/],
    [{ state: 'closed', merged: true, draft: false }, /병합됨/],
    [{ state: 'closed' }, /병합 없이 닫힘/],
  ]) {
    const result = await inspect(changes);
    assert.equal(result.current, true);
    assert.match(result.text, label);
    assert.doesNotMatch(result.text, /Draft|회귀 테스트|인증 동작/);
  }
});

test('발행 후 커밋이 바뀌면 현재 SHA만 알려주고 저장된 커밋 CI 표시를 금지한다', async () => {
  const sha = 'b'.repeat(40);
  const result = await inspect({ head: { ...pull.head, sha } }, { testOnly: true });
  assert.equal(result.current, false);
  assert.equal(result.sha, sha);
  assert.match(result.text, /bbbbbbbb[\s\S]*커밋이 변경.*이전 CI/);
  assert.doesNotMatch(result.text, /aaaaaaaa|CI 통과|CI 실패/);
});

test('저장된 번호·링크·브랜치·커밋이나 대상 저장소가 잘못되면 GitHub 요청 전에 중단한다', async () => {
  let calls = 0;
  const git = {
    repo,
    base: 'dev',
    pullState: async () => {
      calls++;
      return pull;
    },
  };
  for (const options of [
    { pr: null },
    { pr: { ...pr, number: '7' } },
    { pr: { ...pr, url: pr.url + '?private-data' } },
    { pr: { ...pr, url: 'https://example.invalid/pull/7' } },
    { pr: { ...pr, branch: '' } },
    { pr: { ...pr, sha: 'abc' } },
    { git: { ...git, repo: 'another/fork' } },
    { signal: AbortSignal.abort() },
  ]) {
    const result = await inspectSentryPR({ git, repo, pr, ...options });
    assert.equal(result.current, false);
    assert.equal(result.sha, undefined);
    assert.doesNotMatch(result.text, /https:|private-data/);
  }
  assert.equal(calls, 0);
});

test('다른 PR·계정·저장소·브랜치나 불완전한 응답은 현재 커밋으로 신뢰하지 않는다', async () => {
  for (const changes of [
    { number: 8 },
    { html_url: pr.url + '/private-link' },
    { user: { ...pull.user, type: 'User' } },
    { user: { ...pull.user, login: 'another[bot]' } },
    { base: { ...pull.base, ref: 'main' } },
    { base: { ...pull.base, repo: { full_name: 'another/fork' } } },
    { head: { ...pull.head, ref: 'feat/private-other' } },
    { head: { ...pull.head, repo: { full_name: 'another/fork' } } },
    { head: { ...pull.head, sha: 'private-sha' } },
    { head: null },
    { state: 'private-state' },
    { state: 'open', merged: true },
    { state: 'closed', merged: undefined },
  ]) {
    const result = await inspect(changes);
    assert.equal(result.current, false);
    assert.equal(result.sha, undefined);
    assert.match(result.text, /미확인/);
    assert.doesNotMatch(result.text, /https:|aaaaaaaa/);
  }
});

test('숫자가 아닌 변경량과 GitHub 오류 원문은 공개하지 않는다', async () => {
  const safe = await inspect({ changed_files: 'private-count', additions: -1, deletions: 'private-total' });
  assert.equal(safe.current, true);
  assert.doesNotMatch(safe.text, /변경 파일|줄/);
  const git = {
    repo,
    base: 'dev',
    pullState: async () => {
      throw Error('private-error');
    },
  };
  const result = await inspectSentryPR({ git, repo, pr });
  assert.equal(result.current, false);
  assert.match(result.text, /미확인/);
  assert.doesNotMatch(result.text, /private-/);
});

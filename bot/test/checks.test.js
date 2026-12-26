import test from 'node:test';
import assert from 'node:assert/strict';
import { github } from '../github.js';
import { checkStatus, requestCheckReport, sentryReporter } from '../sentry-report.js';
import { openStore } from '../store.js';

const sha = 'a'.repeat(40);
const signal = new AbortController().signal;
const env = { TASK_REPOSITORY: 'org/Front', TASK_BASE: 'dev', TASK_PATHS: 'src/' };
const runs = (...states) => ({
  total_count: states.length,
  check_runs: states.map((state) => ({
    head_sha: sha,
    name: 'private job',
    ...(['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(state)
      ? { status: state }
      : { status: 'completed', conclusion: state }),
  })),
});

test('CI 질문은 실행 중에도 성공·실패·실행·대기를 집계하고 기본 checks는 완료 전까지 null을 유지한다', async () => {
  const response = runs('success', 'failure', 'in_progress', 'waiting', 'queued', 'skipped');
  const git = await github(env, async (path) => {
    assert.equal(path, '/commits/' + sha + '/check-runs?per_page=100');
    return response;
  });
  assert.equal(await git.checks(sha, signal), null);
  const status = await checkStatus(git, sha, signal);
  assert.match(status, /CI 진행 중.*성공 1개.*실패·조치 필요 1개.*실행 중 1개.*대기 2개.*건너뜀 1개/);
  assert.doesNotMatch(status, /private|통과/);
});

test('검사 미등록, 일부 조회, 응답 이상과 커밋 불일치를 구분한다', async () => {
  for (const [response, pattern] of [
    [runs(), /미등록/],
    [{ ...runs('success'), total_count: 102 }, /일부 조회.*102개 중 1개/],
    [null, /미확인/],
    [{ check_runs: [] }, /미확인/],
    [runs(null), /미확인/],
    [runs('unknown'), /미확인/],
    [
      { total_count: 1, check_runs: [{ ...runs('success').check_runs[0], head_sha: 'other' }] },
      /미확인.*커밋/,
    ],
  ]) {
    const git = await github(env, async () => response);
    assert.equal(await git.checks(sha, signal), null);
    assert.match(await checkStatus(git, sha, signal), pattern);
  }
  assert.match(await checkStatus({ checks: async () => null }, sha, signal), /결과 미확정/);
});

test('완료된 검사의 건너뜀·중립을 실패와 구분하고 미실행·취소된 검사 전체를 통과로 표시하지 않는다', async () => {
  const read = async (...states) => (await github(env, async () => runs(...states))).checks(sha, signal);
  assert.match(await read('success', 'success'), /통과.*2개 성공/);
  assert.match(
    await read('success', 'skipped', 'skipped', 'neutral'),
    /완료.*성공 1개.*필요 0개.*건너뜀 2개.*중립 1개/,
  );
  assert.match(await read('skipped', 'neutral'), /확인 필요.*성공 0개/);
  assert.match(await read('success', 'cancelled', 'stale'), /확인 필요.*취소 1개.*만료 1개/);
  assert.match(await read('success', 'action_required'), /확인 필요.*조치 필요 1개/);
  assert.match(
    await read('failure', 'timed_out', 'startup_failure', 'skipped'),
    /실패.*필요 3개.*건너뜀 1개/,
  );
});

function reporter(t, poll, enabled = true) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const thread = 'alert';
  const job = {
    thread,
    version: 1,
    sentry: { issue: '123' },
    state: 'ready',
    repo: env.TASK_REPOSITORY,
    pr: { number: 12, sha, branch: 'feat/task-' + thread, url: 'https://github.com/org/Front/pull/12' },
    poll,
  };
  store.save(job);
  const sent = [],
    reads = [];
  let now = Date.now(),
    response;
  const tick = sentryReporter({
    store,
    enabled,
    now: () => now,
    resolveThread: async () => ({ send: async (text) => sent.push(text) }),
    drafts: {
      target: () =>
        github(env, async (path) => {
          if (path === '/pulls/12')
            return {
              number: 12,
              draft: true,
              state: 'open',
              html_url: job.pr.url,
              user: { type: 'Bot', login: 'safori-bot[bot]' },
              head: { sha, ref: job.pr.branch, repo: { full_name: job.repo } },
              base: { ref: env.TASK_BASE, repo: { full_name: job.repo } },
            };
          reads.push(path);
          return typeof response === 'function' ? response() : response;
        }),
    },
  });
  return {
    sent,
    reads,
    update(change) {
      const item = store.get(thread);
      change(item);
      store.save(item);
    },
    poll: () => store.get(thread).poll,
    async check(value) {
      response = value;
      now += 301000;
      await tick();
    },
  };
}

test('완료 보고는 명시적인 한 줄 요청에만 해당하며 상태 질문·인용·부정문은 제외한다', () => {
  for (const text of ['CI 끝나면 알려줘', ' ci  끝나면 알려 줘! ', 'CI 끝나면 알려줘.'])
    assert.equal(requestCheckReport(text), true);
  for (const text of [
    undefined,
    ['CI 끝나면 알려줘'],
    'CI 상태 알려줘',
    'CI 끝나면 알려줘?',
    'CI 끝나면 알려주지 마',
    '다른 PR CI 끝나면 알려줘',
    'CI 끝나면 알려줘 그리고 수정해줘',
    'CI 끝나면 알려줘\n발행해줘',
    '> CI 끝나면 알려줘',
    '"CI 끝나면 알려줘"',
    'CI\n끝나면 알려줘',
  ])
    assert.equal(requestCheckReport(text), false);
});

test('전역 보고가 꺼져도 구독한 PR 커밋만 진행과 완료를 각각 한 번 보고한다', async (t) => {
  const f = reporter(t, undefined, false);
  await f.check(runs('success'));
  f.update((item) => {
    item.sentry.watchSha = 'other';
  });
  await f.check(runs('success'));
  assert.equal(f.reads.length, 0);
  f.update((item) => {
    item.sentry.watchSha = sha;
  });
  await f.check(runs('queued'));
  await f.check(runs('in_progress'));
  await f.check(runs('success'));
  await f.check(runs('success'));
  assert.deepEqual(f.reads, Array(3).fill('/commits/' + sha + '/check-runs?per_page=100'));
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0], /CI 진행 중.*aaaaaaaa/);
  assert.match(f.sent[1], /CI 통과.*aaaaaaaa/);
  assert.equal(f.poll().done, true);
});

test('구독 직후 안내한 진행 상태는 반복하지 않고 다음 커밋으로 구독을 넘기지 않는다', async (t) => {
  const f = reporter(t, { sha, progressSent: true, attempts: 0 }, false);
  f.update((item) => {
    item.sentry.watchSha = sha;
  });
  await f.check(runs('in_progress'));
  f.update((item) => {
    item.pr.sha = 'b'.repeat(40);
  });
  await f.check(runs('success'));
  assert.equal(f.reads.length, 1);
  assert.equal(f.sent.length, 0);
});

test('조회 중 구독·대상·작업 상태가 바뀌면 이전 응답을 보내거나 저장하지 않는다', async (t) => {
  for (const change of [
    (item) => {
      delete item.sentry.watchSha;
    },
    (item) => {
      item.pr.sha = 'new';
    },
    (item) => {
      item.pr.number = 13;
    },
    (item) => {
      item.state = 'stopped';
    },
    (item) => {
      item.poll = { sha, done: true, note: '기존 결과' };
    },
  ]) {
    const f = reporter(t, undefined, false);
    f.update((item) => {
      item.sentry.watchSha = sha;
    });
    await f.check(() => {
      f.update(change);
      return runs('success');
    });
    assert.equal(f.reads.length, 1);
    assert.equal(f.sent.length, 0);
    assert.equal(f.poll()?.attempts, undefined);
  }
});

test('자동 보고는 미등록 및 일부 조회를 추적하고 진행 현황과 완료 결과를 각각 한 번만 보낸다', async (t) => {
  const f = reporter(t);
  await f.check(runs());
  assert.equal(f.sent.length, 0);
  assert.match(f.poll().note, /미등록/);
  await f.check(runs('success', 'queued'));
  assert.match(f.sent[0], /CI 진행 중.*대기 1개.*aaaaaaaa/);
  assert.ok(!f.poll().done);
  await f.check(runs('success', 'in_progress'));
  assert.match(f.poll().note, /실행 중 1개/);
  await f.check({ ...runs('success'), total_count: 2 });
  assert.equal(f.sent.length, 1);
  await f.check(runs('success', 'failure', 'skipped'));
  assert.equal(f.poll().done, true);
  assert.match(f.sent[1], /CI 실패.*건너뜀 1개.*aaaaaaaa/);
  await f.check(runs('success'));
  assert.equal(f.sent.length, 2);
});

test('최대 17회 이후 자동 확인이 끝나도 미완료 사유와 수동 조회 방법을 남긴다', async (t) => {
  for (const [response, reason] of [
    [runs(), /미등록/],
    [runs('in_progress'), /실행 중 1개/],
    [null, /미확인/],
  ]) {
    const f = reporter(t, { sha, attempts: 16 });
    await f.check(response);
    assert.equal(f.poll().done, true);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0], reason);
    assert.match(f.sent[0], /자동 확인 종료.*다시 조회/);
    assert.doesNotMatch(f.sent[0], /통과/);
  }
});

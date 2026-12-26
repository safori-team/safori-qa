import { inspectSentryPR } from './sentry-pr.js';

// 조회만 재시도한다. 응답이 유실된 PR을 다시 만들거나 다른 head의 CI를 보고하지 않는다.
export const checksEnabled = (env) => (env.SENTRY_REPORT_CHECKS ?? env.REPORT_CHECKS ?? 'true') === 'true';

export function requestCheckReport(text) {
  return typeof text === 'string' && /^CI[ \t]+끝나면[ \t]+알려[ \t]*줘[.!]?$/iu.test(text.trim());
}

export async function checkStatus(git, sha, signal) {
  let progress;
  const result = await git.checks(sha, signal, (status) => {
    progress = status;
  });
  return 'CI ' + (result || progress?.message || '결과 미확정 · 실행 전이거나 진행 중 또는 일부만 조회됨');
}

export function withCommit(note, sha) {
  return note.replace(/^[^\n]*/, (line) => line + ' · ' + sha.slice(0, 8));
}

// Checks가 끝난 뒤 현재 GitHub PR을 다시 읽어 작업 중 외부에서 바뀐 커밋도 걸러낸다.
export async function currentPR(git, job, signal) {
  return inspectSentryPR({ git, repo: job.repo, pr: job.pr, testOnly: job.sentry?.testOnly, signal });
}

export function sentryReporter({ store, resolveThread, drafts, enabled, allowWatch = true, now = Date.now }) {
  let busy = false;
  const watching = (job) => enabled || (allowWatch && job.pr?.sha && job.sentry?.watchSha === job.pr.sha);
  async function inspect(job) {
    const id = job.thread;
    const marker = job.pending?.sha || job.pr?.sha;
    const current = () => {
      const item = store.get(id);
      if (
        !item ||
        item.version !== job.version ||
        item.state === 'running' ||
        item.state === 'stopped' ||
        item.state === 'done' ||
        (item.poll?.sha === marker && item.poll.done) ||
        (!job.pending && (!watching(item) || item.repo !== job.repo || item.pr?.number !== job.pr?.number)) ||
        (item.pending?.sha || item.pr?.sha) !== marker
      )
        return;
      return item;
    };
    const signal = AbortSignal.timeout(20000);
    const poll = job.poll?.sha === marker ? job.poll : { sha: marker, attempts: 0 };
    if (poll.next > now() || poll.done || !marker) return;
    const thread = await resolveThread(id, job.sentry);
    if (!thread || !current()) return;
    let git, note, progress, live;
    try {
      git = await drafts.target(job.repo);
      if (job.pending) {
        const pr = await git.reconcile(job.pending, signal);
        const task = current();
        if (!task?.pending || task.pending.branch !== job.pending.branch) return;
        task.pr = pr;
        delete task.pending;
        task.reason = '기존 Draft PR 발행 확인 완료';
        task.state = 'ready';
        delete task.poll;
        store.save(task);
        await thread.send(task.reason + ' · ' + pr.url);
        return;
      }
      const result = await git.checks(marker, signal, (status) => {
        progress = status;
      });
      if (result || (progress?.active && !poll.progressSent) || poll.attempts >= 16) {
        live = await currentPR(git, job, signal);
        if (!live.current && live.sha) note = live.text;
        else if (!live.current) progress = { message: live.text };
        else if (result) note = 'CI ' + result;
      }
    } catch (error) {
      if (/^github 40[13]$/.test(error.message))
        note = job.pending
          ? '기존 PR 조회 권한 확인 필요 · 중복 발행하지 않았습니다'
          : 'CI 조회 권한 확인 필요 · GitHub App Checks 읽기 권한을 확인하세요';
    }
    const task = current();
    if (!task || !!task.pending !== !!job.pending) return;
    poll.attempts++;
    poll.next = now() + (poll.attempts < 6 ? 60000 : 300000);
    const expired = poll.attempts >= (task.pending ? 4 : 17);
    if (!note && expired) {
      note = task.pending
        ? '기존 PR 발행 여부 미확인 · 중복 발행하지 않았습니다'
        : 'CI ' +
          (progress?.message ?? '결과 미확정 · 완료된 검사 전체를 확인하지 못했습니다') +
          '\n자동 확인 종료 · 멘션으로 CI 상태를 다시 조회할 수 있습니다';
    }
    // 커밋마다 최초 진행 현황과 최종 결과만 보낸다. 미등록과 일시적인 조회 실패는 계속 추적한다.
    if (progress) poll.note = 'CI ' + progress.message;
    if (task.poll?.sha === marker && task.poll.progressSent) poll.progressSent = true;
    if (note || (progress?.active && !poll.progressSent)) {
      const report =
        live && !live.current
          ? note || poll.note
          : withCommit(note || poll.note, marker) + (job.pending ? '' : '\n' + (live?.text ?? job.pr.url));
      await thread.send(report.slice(0, 1950));
      const latest = current();
      if (!latest) return;
      latest.poll = note ? { ...poll, done: true, note } : { ...poll, progressSent: true };
      store.save(latest);
    } else {
      task.poll = poll;
      store.save(task);
    }
  }
  return async function tick() {
    if (busy || !drafts) return;
    busy = true;
    try {
      for (const job of store.sentryJobs()) {
        if (!job.pending && !watching(job)) continue;
        try {
          await inspect(job);
        } catch {
          console.error('Sentry PR report unavailable');
        }
      }
    } finally {
      busy = false;
    }
  };
}

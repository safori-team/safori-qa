import { frontRepo, serverRepo } from './login-contract.js';

const unknown = '알파 서버 · 발생 직전 배포 기록 미확인';

// Sentry 정규화 시각과 GitHub UTC 형식만 허용한다. 잘못된 날짜를 다음 달로 보정하지 않는다.
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && new Date(time).toISOString() === value.replace(/(:\d\d)Z$/, '$1.000Z'))
    return time;
}

function deployment(run, cutoff) {
  if (
    run?.repository?.full_name !== serverRepo ||
    run.head_repository?.full_name !== serverRepo ||
    run.path !== '.github/workflows/deploy.yml' ||
    run.event !== 'push' ||
    run.head_branch !== 'develop' ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    typeof run.head_sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(run.head_sha)
  )
    return;
  const url = 'https://github.com/' + serverRepo + '/actions/runs/' + run.id;
  if (run.html_url !== url) return;
  const created = timestamp(run.created_at);
  const updated = timestamp(run.updated_at);
  const started = run.run_started_at == null ? created : timestamp(run.run_started_at);
  if (!(created <= started && started <= updated && updated < cutoff)) return;
  return { updated, sha: run.head_sha, url };
}

export async function serverRelease({ git, found, card, signal }) {
  const details = found?.details;
  const time = timestamp(details?.occurredAt);
  if (
    git?.repo !== serverRepo ||
    typeof git.deploymentRuns !== 'function' ||
    (found?.repo != null && found.repo !== frontRepo) ||
    card?.environment !== 'user-testflight-alpha' ||
    details?.method !== 'POST' ||
    details.path !== '/v1/api/auth/sign-in' ||
    details.status !== '400' ||
    time == null
  )
    return '';

  // created 필터만으로는 뒤늦게 끝난 실행을 제외할 수 없다. 시각 정밀도가 같은 초도 제외한다.
  const cutoff = Math.floor(time / 1000) * 1000;
  const before = new Date(cutoff).toISOString().replace('.000Z', 'Z');
  try {
    signal?.throwIfAborted();
    const data = await git.deploymentRuns(before, signal);
    signal?.throwIfAborted();
    const runs = data?.workflow_runs;
    if (!Array.isArray(runs) || !runs.length || runs.length > 10) return unknown;
    const records = runs
      .map((run) => deployment(run, cutoff))
      .filter(Boolean)
      .sort((a, b) => b.updated - a.updated);
    const latest = records[0];
    if (!latest || records.some((r) => r.updated === latest.updated && r.sha !== latest.sha)) return unknown;
    const kst = new Date(latest.updated + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
    const seconds = (time - latest.updated) / 1000;
    const gap =
      seconds >= 86400
        ? Math.round(seconds / 86400) + '일'
        : seconds >= 3600
          ? Math.round(seconds / 3600) + '시간'
          : seconds >= 60
            ? Math.round(seconds / 60) + '분'
            : Math.round(seconds) + '초';
    return (
      '알파 서버 · 발생 직전 확인된 배포 성공 기록 ' +
      kst +
      ' KST (발생 약 ' +
      gap +
      ' 전) · ' +
      latest.sha.slice(0, 8) +
      ' · <' +
      latest.url +
      '> · 실제 처리 인스턴스 미확인'
    );
  } catch {
    signal?.throwIfAborted();
    return unknown;
  }
}

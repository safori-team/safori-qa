// 검사 이름과 주석 본문은 신뢰하지 않는다. 같은 저장소·작업 ID의 GitHub 링크만 재구성한다.
function jobLink(repo, run) {
  for (const link of [run.html_url, run.details_url]) {
    if (typeof link !== 'string' || link.length > 300) continue;
    const match =
      /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d{0,15})\/job\/([1-9]\d{0,15})$/.exec(
        link,
      );
    if (match && match[1].toLowerCase() === repo.toLowerCase() && match[3] === String(run.id))
      return '<https://github.com/' + repo + '/actions/runs/' + match[2] + '/job/' + match[3] + '>';
  }
}

// Front의 e2e.yml에서 APK 빌드와 실제 E2E 작업을 구분한다.
function android(runs, complete) {
  const named = (regex) => runs.filter((run) => typeof run.name === 'string' && regex.test(run.name));
  const tests = named(/^(?:Android E2E|Maestro|E2E)(?: \((?:full|smoke|custom)\))?$/i);
  if (tests.length) {
    if (tests.every((r) => r.status === 'completed' && r.conclusion === 'skipped'))
      return 'Android E2E 검사 · 건너뜀';
    if (tests.some((r) => r.status !== 'completed')) return 'Android E2E 검사 · 진행 또는 대기 중';
    return 'Android E2E 검사 등록 확인 · 개별 시나리오 결과 미확인';
  }
  if (named(/^APK 빌드$/).length) return 'Android E2E · APK 빌드 등록 확인 · 테스트 실행 여부 미확인';
  return complete
    ? '이번 커밋의 검사 목록에 Android E2E 없음 · 실행 여부 미확인'
    : 'Android E2E 검사 등록 여부 미확인';
}

export async function checkEvidence({ api, repo, sha, runs, signal, complete }) {
  signal.throwIfAborted();
  if (
    typeof repo !== 'string' ||
    !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) ||
    typeof sha !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(sha) ||
    !Array.isArray(runs)
  )
    return '';
  const actions = new Map();
  let partial = false;
  for (const run of runs) {
    if (!run?.app?.slug || run.head_sha !== sha) {
      complete = false;
      continue;
    }
    if (run.app.slug !== 'github-actions') continue;
    if (typeof run.name !== 'string' || !run.name.trim()) complete = false;
    if (!Number.isSafeInteger(run.id) || run.id <= 0) {
      complete = false;
      partial = true;
      continue;
    }
    actions.set(run.id, run);
  }
  const jobs = [...actions.values()];
  if (!jobs.length && !partial) return '';
  const selected = jobs.filter((run) => {
    const n = run.output?.annotations_count;
    if (!Number.isSafeInteger(n) || n < 0) {
      partial = true;
      return false;
    }
    return n > 0;
  });
  const limit = 4;
  if (selected.length > limit) partial = true;
  const links = new Map();
  for (const run of jobs) {
    if (!['failure', 'timed_out', 'startup_failure'].includes(run.conclusion)) continue;
    const url = jobLink(repo, run);
    if (url) links.set(url, 1);
  }
  let failures = 0,
    warnings = 0,
    passedWithFailure = false,
    exitOne = false;
  if (selected.length) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    const stopped = new Promise((resolve) =>
      deadline.addEventListener('abort', () => resolve(), { once: true }),
    );
    await Promise.all(
      selected.slice(0, limit).map(async (run) => {
        try {
          const path = '/check-runs/' + run.id + '/annotations?per_page=100';
          const rows = await Promise.race([api(path, deadline), stopped]);
          if (!Array.isArray(rows)) {
            partial = true;
            return;
          }
          if (rows.length !== run.output.annotations_count || rows.length > 100) partial = true;
          let failed = false,
            warned = false;
          for (const row of rows.slice(0, 100)) {
            if (row?.annotation_level === 'failure') {
              failures++;
              failed = true;
              if (row.message === 'Process completed with exit code 1.') exitOne = true;
              if (run.conclusion === 'success') passedWithFailure = true;
            } else if (row?.annotation_level === 'warning') {
              warnings++;
              warned = true;
            } else if (row?.annotation_level !== 'notice') partial = true;
          }
          const url = jobLink(repo, run);
          if (url && failed) links.set(url, 0);
          else if (url && warned && !links.has(url)) links.set(url, 2);
        } catch {
          partial = true;
        }
      }),
    );
    signal.throwIfAborted();
  }
  const lines = [];
  if (failures || warnings)
    lines.push(
      'GitHub Actions 주석 · 실패 ' +
        failures +
        '건' +
        (exitOne ? ' (종료 코드 1 포함)' : '') +
        ' · 경고 ' +
        warnings +
        '건',
    );
  if (passedWithFailure)
    lines.push(
      '통과한 작업에 실패 주석이 있습니다. Checks만으로는 실패 단계를 특정할 수 없습니다. 작업 로그에서 실패한 명령과 필수 검사 여부를 확인하세요.',
    );
  if (partial) lines.push('일부 주석 미확인 · 확인된 건수만 집계');
  if (repo.toLowerCase() === 'safori-team/safori-front') lines.push(android(jobs, complete));
  const labels = ['실패 주석', '실패 작업', '경고 주석'];
  const ordered = [...links].sort(([a, x], [b, y]) => x - y || a.localeCompare(b));
  for (const [url, rank] of ordered.slice(0, 2)) {
    const name = jobs.find((run) => jobLink(repo, run) === url)?.name;
    const known = typeof name === 'string' && /^(린트 & 타입체크|테스트 실행) \(\d{1,2}\.x\)$/.exec(name);
    lines.push(labels[rank] + (known ? ' · ' + known[1] : '') + ' ' + url);
  }
  return lines.join('\n');
}

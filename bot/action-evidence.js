// 로그에서 숫자와 고정된 진단 분류만 가져온다. 출력문, 파일명, 패키지 이름은 전달하지 않는다.
const expoChecks = new Map([
  ['✖ Check Expo config (app.json/ app.config.js) schema', 'Expo 설정 스키마'],
  ['✖ Check dependencies for packages that should not be installed directly', '직접 설치 금지 패키지'],
  ['✖ Check that required peer dependencies are installed', '필수 peer 의존성'],
  ['✖ Check that packages match versions required by installed Expo SDK', 'Expo SDK 권장 버전'],
]);

function stepLines(log, command) {
  if (typeof log !== 'string' || !log.length || log.length > 2_000_000) return [];
  const lines = [];
  let active = !log.includes('##[group]Run ');
  for (const [raw] of log.matchAll(/[^\r\n]+/g)) {
    const line = raw
      .replace(/\u001b\[[\d;]*m/g, '')
      .trim()
      .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z +/, '');
    if (line.startsWith('##[group]Run ')) active = line === '##[group]Run ' + command;
    if (
      active &&
      /^(?:Test Suites:|Tests:|\d+\/\d+ checks passed|✖ Check |##\[error\]Process completed)/.test(line)
    ) {
      if (lines.length > 100) return [];
      lines.push(line);
    }
  }
  return lines;
}

function jest(log) {
  const lines = stepLines(log, 'npm run test:ci');
  const count = (label) => {
    const rows = lines.filter((line) => line.startsWith(label));
    if (rows.length !== 1) return;
    const match =
      /^ *(?:(\d{1,6}) failed, )?(?:(\d{1,6}) skipped, )?(?:(\d{1,6}) todo, )?(\d{1,6}) passed, (\d{1,6}) total$/.exec(
        rows[0].slice(label.length),
      );
    if (!match) return;
    const [, failed = 0, skipped = 0, todo = 0, passed, total] = match;
    if (!Number(total) || Number(failed) + Number(skipped) + Number(todo) + Number(passed) !== Number(total))
      return;
    return Number(passed) + '/' + Number(total) + '개 통과';
  };
  const tests = count('Tests:');
  if (!tests) return '테스트 결과 미확인';
  return '테스트 ' + tests + ' · 테스트 모음 ' + (count('Test Suites:') || '미확인');
}

function expo(log) {
  const lines = stepLines(log, 'npx expo-doctor');
  const summaries = lines.filter((line) => /^\d+\//.test(line));
  if (summaries.length !== 1) return '검사 결과 미확인';
  const match =
    /^(\d{1,3})\/(\d{1,3}) checks passed\.(?: (\d{1,3}) checks? failed\.(?: Possible issues detected:)?| No issues detected!)?$/.exec(
      summaries[0],
    );
  if (!match) return '검사 결과 미확인';
  const passed = Number(match[1]),
    total = Number(match[2]),
    failed = Number(match[3] ?? 0);
  if (!total || passed + failed !== total) return '검사 결과 미확인';
  const summary = [passed + '/' + total + '개 통과', failed + '개 실패'];
  if (failed) {
    const issues = [...new Set(lines.map((line) => expoChecks.get(line)).filter(Boolean))];
    if (issues.length && issues.length <= failed) summary.push(issues.join(', '));
    if (issues.length !== failed) summary.push('일부 항목 미확인');
    if (lines.includes('##[error]Process completed with exit code 1.')) summary.push('종료 코드 1');
  }
  return summary.join(' · ');
}

function workflow(data) {
  if (data?.path != null && data.path !== '.github/workflows/e2e.yml') return '현재 상태 미확인';
  if (data?.state === 'disabled_manually') return '현재 수동 비활성화됨';
  if (data?.state === 'active') return '현재 활성화됨';
  return '현재 상태 미확인';
}

export async function actionEvidence({ repo, sha, runs, signal, readJob, readWorkflow, verifyDoctor }) {
  if (
    typeof repo !== 'string' ||
    repo.toLowerCase() !== 'safori-team/safori-front' ||
    typeof sha !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(sha) ||
    !Array.isArray(runs) ||
    (!readJob && !readWorkflow)
  )
    return '';
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const expired = Symbol();
  const stopped = new Promise((resolve) =>
    deadline.addEventListener('abort', () => resolve(expired), { once: true }),
  );
  async function read(label, request, parse) {
    try {
      const result = await Promise.race([request(), stopped]);
      return label + ' · ' + (result === expired ? '조회 시간 초과' : parse(result));
    } catch {
      return label + ' · ' + (deadline.aborted ? '조회 시간 초과' : '조회 실패');
    }
  }

  // 동일 종류의 작업이 여러 개면 어떤 실행의 결과인지 단정하지 않는다. 최대 작업 2개와 워크플로 1개.
  const jobs = runs.filter(
    (run) =>
      run?.app?.slug === 'github-actions' &&
      run.head_sha === sha &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      typeof run.name === 'string' &&
      run.status === 'completed' &&
      ['success', 'failure'].includes(run.conclusion),
  );
  const tasks = [];
  if (readJob) {
    for (const [label, name, parse] of [
      ['Jest', /^테스트 실행(?: \(\d{1,2}\.x\))?$/, jest],
      ['Expo Doctor', /^린트 & 타입체크(?: \(\d{1,2}\.x\))?$/, expo],
    ]) {
      const matches = jobs.filter((run) => name.test(run.name));
      if (matches.length > 1) tasks.push(label + ' · 여러 작업의 결과 미확인');
      else if (matches.length === 1) {
        const result = read(label, () => readJob(matches[0], deadline), parse);
        if (parse === expo && verifyDoctor && matches[0].conclusion === 'success') {
          const optional = Promise.race([
            Promise.resolve().then(() => verifyDoctor(deadline)),
            stopped,
          ]).catch(() => false);
          tasks.push(
            Promise.all([result, optional]).then(([summary, verified]) =>
              verified === true && /[1-9]\d*개 실패/.test(summary)
                ? summary + '\n이 커밋의 CI 설정은 Expo Doctor 실패를 허용하므로 작업은 성공으로 끝났습니다.'
                : summary,
            ),
          );
        } else tasks.push(result);
      }
    }
  }
  if (readWorkflow) tasks.push(read('Android E2E 워크플로', () => readWorkflow(deadline), workflow));
  const lines = await Promise.all(tasks);
  signal.throwIfAborted();
  return lines.join('\n');
}

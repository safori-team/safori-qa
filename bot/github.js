import { readFileSync } from 'node:fs';
import { scrub } from './policy.js';
import { loginReview } from './login-contract.js';
import { checkEvidence } from './check-evidence.js';
import { actionsReader } from './actions-reader.js';
import { actionEvidence } from './action-evidence.js';

const appSlug = 'safori-bot';
const isBotDraft = (pr) =>
  pr.draft === true && pr.state === 'open' && pr.user?.type === 'Bot' && pr.user.login === appSlug + '[bot]';

export function checkGitHubResponse(response) {
  if (response.ok) return;
  if (
    response.status === 429 ||
    (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
  ) {
    const error = new Error('github rate limit');
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
    if (Number.isSafeInteger(reset) && reset > Date.now() && reset < Date.now() + 86400000)
      error.retryAt = reset;
    throw error;
  }
  throw new Error('github ' + response.status);
}

async function authenticatedApp(auth, signal, path = '/app') {
  const { token } = await auth({ type: 'app' });
  const response = await fetch('https://api.github.com' + path, {
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  checkGitHubResponse(response);
  return response.json();
}

// 설치에 승인된 권한만 설명한다. 쓰기 토큰을 만들거나 저장소에 시험 커밋을 남기지 않는다.
export function permissionSummary(installation, env) {
  if (
    !installation?.id ||
    !installation.app_id ||
    String(installation.id) !== env.GITHUB_INSTALLATION_ID ||
    String(installation.app_id) !== env.GITHUB_APP_ID ||
    installation.account?.login?.toLowerCase() !== env.TASK_REPOSITORY.split('/')[0].toLowerCase()
  )
    return '설치 권한 미확인 · 저장소와 앱 설치 정보가 일치하지 않습니다.';
  if (installation.suspended_at) return 'GitHub App 설치가 일시 중지되어 있습니다.';
  if (!installation.permissions) return 'GitHub App 설치 권한 미확인';
  const { contents, pull_requests, checks, actions } = installation.permissions;
  const missing = [];
  if (contents !== 'write') missing.push('코드 쓰기');
  if (pull_requests !== 'write') missing.push('PR 쓰기');
  const draft = missing.length ? missing.join('·') + ' 부족' : '코드·PR 쓰기 승인됨';
  const ci = ['read', 'write'].includes(checks) ? 'CI 읽기 승인됨' : 'CI 읽기 부족';
  return (
    '설치 권한 · ' +
    draft +
    ' · ' +
    ci +
    (['read', 'write'].includes(actions) ? ' · Actions 로그 읽기 승인됨' : '')
  );
}

export async function describePermissions(git, signal) {
  if (!git?.installationPermissions) return;
  try {
    signal.throwIfAborted();
    const result = await git.installationPermissions(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    return (
      '설치 권한 미확인' +
      (/^github (?:40[134]|rate limit)$/.test(error.message) ? ' · ' + error.message : '')
    );
  }
}

// 조회마다 해당 API에 필요한 읽기 권한만 발급받는다
export function githubPermissions(path, method) {
  if (method !== 'GET') return { contents: 'write', pull_requests: 'write' };
  if (path.startsWith('/actions/workflows/deploy.yml/runs?')) return { actions: 'read' };
  if (path.startsWith('/pulls')) return { pull_requests: 'read' };
  if (
    path.endsWith('/check-runs?per_page=100') ||
    /^\/check-runs\/[1-9]\d*\/annotations\?per_page=100$/.test(path)
  )
    return { checks: 'read' };
  return { contents: 'read' };
}

export function allowed(path, prefixes) {
  return (
    typeof path === 'string' &&
    path.length < 220 &&
    scrub(path) === path &&
    prefixes.some((p) => p.endsWith('/') && path.startsWith(p)) &&
    path.split('/').every((part) => /^[\w-][\w.-]*$/.test(part)) &&
    !/(auth|permission|security|migration|infra|secret|token|password|credential|deploy|config|package(-lock)?\.json)/i.test(
      path,
    ) &&
    /\.(java|js|jsx|ts|tsx|md|py)$/.test(path)
  );
}

export async function github(env, api, identify, readers) {
  if (!env.TASK_REPOSITORY) return null;
  const repo = env.TASK_REPOSITORY;
  const base = env.TASK_BASE;
  let installationPermissions;
  const prefixes = env.TASK_PATHS?.split(',').map((p) => p.trim()) ?? [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^(?!.*\.\.)[\w.-]+(?:\/[\w.-]+)*$/.test(base) || !prefixes.length)
    throw new Error('repository config');
  if (!api && !env.GITHUB_APP_ID && env.PUBLIC_REPOS_ONLY === 'true') {
    api = async (path, signal, method = 'GET') => {
      if (method !== 'GET') throw new Error('read only');
      const res = await fetch('https://api.github.com/repos/' + repo + path, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      });
      checkGitHubResponse(res);
      return res.json();
    };
  }
  if (!api) {
    const { createAppAuth } = await import('@octokit/auth-app');
    const auth = createAppAuth({
      appId: env.GITHUB_APP_ID,
      installationId: Number(env.GITHUB_INSTALLATION_ID),
      privateKey: readFileSync(env.GITHUB_PRIVATE_KEY_FILE, 'utf8'),
    });
    identify = (signal) => authenticatedApp(auth, signal);
    if (repo === 'safori-team/SAFORI-Front') {
      readers = actionsReader({
        repo,
        getToken: async (signal) => {
          signal.throwIfAborted();
          const { token } = await auth({
            type: 'installation',
            repositoryNames: [repo.split('/')[1]],
            permissions: { actions: 'read' },
          });
          return token;
        },
      });
    }
    installationPermissions = async (signal) =>
      permissionSummary(await authenticatedApp(auth, signal, '/repos/' + repo + '/installation'), env);
    api = async (path, signal, method = 'GET', data) => {
      const { token } = await auth({
        type: 'installation',
        repositoryNames: [repo.split('/')[1]],
        permissions: githubPermissions(path, method),
      });
      signal.throwIfAborted();
      const res = await fetch('https://api.github.com/repos/' + repo + path, {
        method,
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
        },
      });
      checkGitHubResponse(res);
      return res.json();
    };
  }
  const ref = async (branch, signal) => (await api('/git/ref/heads/' + branch, signal)).object.sha;
  async function deploymentRuns(before, signal) {
    if (
      repo !== 'safori-team/SAFORI-Server' ||
      typeof before !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(before) ||
      !Number.isFinite(Date.parse(before))
    )
      throw Error('deployment scope');
    const params = new URLSearchParams({
      branch: 'develop',
      status: 'success',
      event: 'push',
      created: '<' + before,
      per_page: '10',
    });
    return api('/actions/workflows/deploy.yml/runs?' + params, signal);
  }
  const pull = (number, signal) => api('/pulls/' + number, signal);
  // Expo의 그룹·동적 화면 파일은 조회만 허용한다. 발행 조건은 기존 allowed로 다시 검사한다.
  function readable(path) {
    if (allowed(path, prefixes)) return true;
    if (
      !/^apps\/(?:user|care)\/app\//.test(path) ||
      !/\.tsx?$/.test(path) ||
      path.length >= 220 ||
      !prefixes.some((p) => p.endsWith('/') && path.startsWith(p))
    )
      return false;
    const normalized = path
      .replace(/(^|\/)\(([\w-]+)\)(?=\/)/g, '$1$2')
      .replace(/\/\[([a-zA-Z_]\w*)\](?=\/|\.tsx?$)/g, '/$1');
    return allowed(normalized, ['apps/']);
  }
  async function snapshot(task, signal) {
    const baseSha = await ref(base, signal);
    if (task.pr) {
      const pr = await pull(task.pr.number, signal);
      if (
        !isBotDraft(pr) ||
        pr.head.sha !== task.pr.sha ||
        pr.base.ref !== base ||
        pr.head.ref !== task.pr.branch ||
        task.pr.baseSha !== baseSha ||
        pr.head.repo?.full_name !== repo
      )
        throw new Error('changed head');
    }
    const sha = task.pr?.sha ?? baseSha;
    const commit = await api('/git/commits/' + sha, signal);
    const tree = await api('/git/trees/' + commit.tree.sha + '?recursive=1', signal);
    if (tree.truncated) throw new Error('tree truncated');
    const entries = tree.tree.filter((f) => f.mode === '100644' && readable(f.path) && f.size <= 48000);
    const login = loginReview(repo, tree.tree);
    return {
      sha,
      baseSha,
      entries,
      existing: new Set(tree.tree.map((entry) => entry.path)),
      ...(login && { login }),
    };
  }
  async function files(snapshot, paths, signal) {
    if (!Array.isArray(paths) || paths.length > 6) throw new Error('file selection');
    const result = {};
    for (const path of new Set(paths)) {
      const entry = snapshot.entries.find((f) => f.path === path);
      if (!entry) throw new Error('file selection');
      const blob = await api('/git/blobs/' + entry.sha, signal);
      const source = Buffer.from(blob.content, 'base64').toString('utf8');
      if (scrub(source) !== source) throw new Error('sensitive file');
      result[path] = source;
    }
    if (JSON.stringify(result).length > 80000) throw new Error('too much source');
    return result;
  }
  // 보조 근거만 조회한다. 브랜치가 이동해도 분석한 커밋을 기준으로 하고 작성자·메시지는 버린다.
  async function recentCommits(snapshot, paths, signal) {
    signal.throwIfAborted();
    const validSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
    const { sha, entries } = snapshot ?? {};
    if (!validSha(sha) || !Array.isArray(entries) || !Array.isArray(paths)) return [];
    const selected = new Set();
    for (const path of paths) {
      if (typeof path === 'string' && readable(path) && entries.some((entry) => entry?.path === path))
        selected.add(path);
      if (selected.size === 2) break;
    }
    if (!selected.size) return [];
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    // 설치 토큰 발급이 지연되어도 이미 확인한 파일의 결과는 반환한다.
    const stopped = new Promise((resolve) =>
      deadline.addEventListener('abort', () => resolve(), { once: true }),
    );
    const history = await Promise.all(
      [...selected].map(async (path) => {
        try {
          const query = new URLSearchParams({ sha, path, per_page: '1' });
          const rows = await Promise.race([api('/commits?' + query, deadline, 'GET'), stopped]);
          const latest = Array.isArray(rows) ? rows[0] : undefined;
          const date = latest?.commit?.committer?.date;
          if (!validSha(latest?.sha) || typeof date !== 'string') return;
          const iso = new Date(date).toISOString();
          if (date !== iso && date !== iso.replace('.000Z', 'Z')) return;
          return { path, sha: latest.sha.slice(0, 8).toLowerCase(), date: iso };
        } catch {
          return;
        }
      }),
    );
    signal.throwIfAborted();
    return history.filter(Boolean);
  }
  async function review(number, signal) {
    const pr = await pull(number, signal);
    const changed = await api('/pulls/' + number + '/files?per_page=100', signal);
    const patches = changed
      .filter(
        (f) =>
          allowed(f.filename, prefixes) &&
          f.patch &&
          (!f.previous_filename || allowed(f.previous_filename, prefixes)),
      )
      .map((f) => ({ path: f.filename, patch: scrub(f.patch) }));
    if (!patches.length || (await pull(number, signal)).head.sha !== pr.head.sha)
      throw new Error('review unavailable');
    return {
      number,
      sha: pr.head.sha,
      total: pr.changed_files,
      partial: pr.changed_files !== patches.length || JSON.stringify(patches).length > 50000,
      diff: JSON.stringify(patches).slice(0, 50000),
    };
  }
  async function publish(task, before, changes, artifactId, signal, checkpoint, summary) {
    if (!Object.keys(changes).length || !Object.keys(changes).every((path) => allowed(path, prefixes)))
      throw new Error('scope');
    if (!identify) throw new Error('publisher required');
    const app = await identify(signal);
    if (app?.slug !== appSlug || app.owner?.login?.toLowerCase() !== repo.split('/')[0].toLowerCase())
      throw new Error('wrong publisher');
    const branch = 'feat/task-' + task.thread;
    const previous = task.pr;
    const paths = Object.keys(changes);
    const file = paths[0].split('/').at(-1);
    const safeSummary =
      typeof summary === 'string' &&
      /^[가-힣a-zA-Z0-9 ,()-]{5,72}$/u.test(summary) &&
      /[가-힣]/u.test(summary) &&
      !/[A-Za-z0-9]{24,}/u.test(summary) &&
      scrub(summary) === summary;
    const subject = safeSummary
      ? summary.trim()
      : file +
        (paths.length > 1 ? ' 외 ' + (paths.length - 1) + '개 파일' : '') +
        (task.incident || task.sentry ? ' 장애 수정과 회귀 테스트' : ' 변경');
    const post = (path, data) => api(path, signal, 'POST', data);
    if ((await ref(base, signal)) !== before.baseSha) throw new Error('changed base');
    if (previous) {
      const pr = await pull(previous.number, signal);
      if (
        !isBotDraft(pr) ||
        pr.head.sha !== before.sha ||
        pr.head.ref !== branch ||
        pr.base.ref !== base ||
        pr.head.repo?.full_name !== repo
      )
        throw new Error('changed head');
    }
    const parent = await api('/git/commits/' + before.sha, signal);
    signal.throwIfAborted();
    checkpoint();
    const tree = await post('/git/trees', {
      base_tree: parent.tree.sha,
      tree: Object.entries(changes).map(([path, content]) => ({
        path,
        content,
        mode: '100644',
        type: 'blob',
      })),
    });
    const commit = await post('/git/commits', {
      message:
        (task.sentry?.testOnly ? 'test: ' : task.incident || task.sentry ? 'fix: ' : 'feat: ') + subject,
      tree: tree.sha,
      parents: [before.sha],
    });
    if ((await ref(base, signal)) !== before.baseSha) throw new Error('changed base');
    signal.throwIfAborted();
    const pending = { branch, sha: commit.sha, baseSha: before.baseSha, artifactId };
    checkpoint(pending);
    if (previous) {
      if ((await ref(branch, signal)) !== before.sha) throw new Error('changed head');
      checkpoint(pending);
      await api('/git/refs/heads/' + branch, signal, 'PATCH', { sha: commit.sha, force: false });
      return { ...previous, ...pending };
    }
    await post('/git/refs', { ref: 'refs/heads/' + branch, sha: commit.sha });
    if ((await ref(branch, signal)) !== commit.sha) throw new Error('changed head');
    if ((await ref(base, signal)) !== before.baseSha) throw new Error('changed base');
    checkpoint(pending);
    const pr = await post('/pulls', {
      base,
      head: branch,
      draft: true,
      title: '[QA] ' + subject,
      body: [
        ...(task.sentry?.testOnly
          ? [
              '## 로그인 실패 안내 회귀 테스트',
              '기존 검증은 401만 입력했습니다. 400과 코드 4052에서도 같은 안내가 표시되고 계정 정보와 서버 원문이 화면에 노출되지 않는지 확인합니다.',
              '테스트만 추가합니다. 로그인 처리나 오류 수집 정책은 변경하지 않습니다.',
              '',
            ]
          : []),
        '## 변경 파일',
        ...paths.map((path) => '- `' + path + '`'),
        '',
        '## 검증 결과',
        '- 기준 커밋 `' + before.baseSha + '`',
        '- 검증 기록 `' + artifactId + '`',
        task.sentry
          ? '- Sentry 알림 기반 변경 범위와 원문 일치 확인. 테스트는 저장소 CI 결과를 확인해 주세요.'
          : '- 격리 환경에서 저장소 검사 통과',
        ...(task.incident ? ['- 배포본과 기준 브랜치에서 회귀 테스트 실패 후 수정본 통과'] : []),
        '',
        '변경 범위와 회귀 위험을 검토한 뒤 병합해 주세요',
      ].join('\n'),
    });
    if (
      !isBotDraft(pr) ||
      (task.sentry?.testOnly &&
        (pr.head?.sha !== pending.sha ||
          pr.head?.ref !== branch ||
          pr.head?.repo?.full_name !== repo ||
          pr.base?.ref !== base))
    )
      throw new Error('publication uncertain');
    return { ...pending, number: pr.number, url: pr.html_url };
  }
  async function reconcile(pending, signal) {
    const prs = await api(
      '/pulls?state=open&head=' + encodeURIComponent(repo.split('/')[0] + ':' + pending.branch),
      signal,
    );
    const match = prs.find(
      (p) =>
        isBotDraft(p) &&
        p.head.ref === pending.branch &&
        p.head.sha === pending.sha &&
        p.base.ref === base &&
        p.head.repo?.full_name === repo,
    );
    if (!match) throw new Error('publication uncertain');
    return { ...pending, number: match.number, url: match.html_url };
  }
  // 미완료는 null로 유지한다. 중간 현황을 읽어도 기존 자동 보고가 완료로 기록하지 않는다.
  async function checks(sha, signal, onProgress) {
    const result = await api('/commits/' + sha + '/check-runs?per_page=100', signal);
    const incomplete = (message, active = false) => {
      onProgress?.({ message, active });
      return null;
    };
    const { check_runs: runs, total_count: total } = result ?? {};
    if (!Array.isArray(runs) || !Number.isSafeInteger(total) || total < runs.length)
      return incomplete('결과 미확인 · 검사 목록과 전체 건수를 확인할 수 없습니다');
    if (!total) return incomplete('검사 미등록 · 이 커밋에 아직 등록된 검사가 없습니다');
    if (runs.some((r) => !r || (r.head_sha != null && r.head_sha !== sha)))
      return incomplete('결과 미확인 · 검사 대상 커밋을 확인할 수 없습니다');
    const count = (value) => runs.filter((r) => r.status === 'completed' && r.conclusion === value).length;
    const passed = count('success');
    const finish = async (summary) => {
      // 검토한 CI 파일의 Git blob만 대조한다. 임의 워크플로 본문은 출력하지 않는다.
      const verifyDoctor = async (deadline) => {
        const config = await api('/contents/.github/workflows/ci.yml?ref=' + sha, deadline);
        return (
          config?.path === '.github/workflows/ci.yml' &&
          config.sha === 'a391a523b753638eaad27b1a7b6e886105b769b1'
        );
      };
      const [annotations, details] = await Promise.all([
        checkEvidence({ api, repo, sha, runs, signal, complete: runs.length === total }),
        actionEvidence({ repo, sha, runs, signal, verifyDoctor, ...readers }),
      ]);
      const evidence = [annotations, details].filter(Boolean).join('\n');
      if (!evidence) return summary;
      // 작업의 결론과 개별 단계의 오류는 별개다.
      const headline =
        passed === total && runs.some((r) => r.app?.slug === 'github-actions')
          ? '등록 작업 ' + passed + '개 성공'
          : summary;
      return headline + '\n' + evidence;
    };
    if (passed === total) return finish('통과 · ' + passed + '개 성공');
    const failed = count('failure') + count('timed_out') + count('startup_failure');
    const action = count('action_required');
    const running = runs.filter((r) => r.status === 'in_progress').length;
    const waiting = runs.filter((r) =>
      ['queued', 'waiting', 'pending', 'requested'].includes(r.status),
    ).length;
    const other = [
      ['건너뜀', count('skipped')],
      ['중립', count('neutral')],
      ['취소', count('cancelled')],
      ['만료', count('stale')],
    ].filter(([, n]) => n);
    const sum = other.reduce((n, [, amount]) => n + amount, 0);
    const parts = ['성공 ' + passed + '개', '실패·조치 필요 ' + (failed + action) + '개'];
    if (running || waiting) parts.push('실행 중 ' + running + '개', '대기 ' + waiting + '개');
    if (sum)
      parts.push('기타 ' + sum + '개 (' + other.map(([label, n]) => label + ' ' + n + '개').join(', ') + ')');
    const detail = parts.join(', ');
    if (runs.length < total)
      return incomplete('일부 조회 · 전체 ' + total + '개 중 ' + runs.length + '개 · ' + detail);
    if (passed + failed + action + running + waiting + sum < total)
      return incomplete('결과 미확인 · 분류할 수 없는 검사 포함 · ' + detail);
    if (running || waiting) return incomplete('진행 중 · ' + detail, true);
    if (failed) return finish('실패 · ' + detail);
    if (!passed || action || count('cancelled') || count('stale')) return finish('확인 필요 · ' + detail);
    return finish('완료 · ' + detail);
  }
  return {
    repo,
    base,
    prefixes,
    snapshot,
    files,
    recentCommits,
    review,
    pullState: pull,
    ...(repo === 'safori-team/SAFORI-Server' && { deploymentRuns }),
    publish,
    reconcile,
    checks,
    installationPermissions,
  };
}

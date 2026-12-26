import { readFileSync } from 'node:fs';
import { scrub } from './policy.js';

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
  const { contents, pull_requests, checks } = installation.permissions;
  const missing = [];
  if (contents !== 'write') missing.push('코드 쓰기');
  if (pull_requests !== 'write') missing.push('PR 쓰기');
  const draft = missing.length ? missing.join('·') + ' 부족' : '코드·PR 쓰기 승인됨';
  const ci = ['read', 'write'].includes(checks) ? 'CI 읽기 승인됨' : 'CI 읽기 부족';
  return '설치 권한 · ' + draft + ' · ' + ci;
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
  if (path.startsWith('/pulls')) return { pull_requests: 'read' };
  if (path.endsWith('/check-runs?per_page=100')) return { checks: 'read' };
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

export async function github(env, api, identify) {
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
    return { sha, baseSha, entries, existing: new Set(tree.tree.map((entry) => entry.path)) };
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
      message: (task.incident || task.sentry ? 'fix: ' : 'feat: ') + subject,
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
    if (!isBotDraft(pr)) throw new Error('publication uncertain');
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
  async function checks(sha, signal) {
    const result = await api('/commits/' + sha + '/check-runs?per_page=100', signal);
    const runs = result.check_runs;
    if (!runs.length || result.total_count > runs.length || runs.some((r) => r.status !== 'completed'))
      return null;
    const passed = runs.filter((r) => r.conclusion === 'success').length;
    if (passed === runs.length) return '통과 · ' + passed + '개 성공';
    const failed = runs.filter((r) =>
      ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(r.conclusion),
    ).length;
    return (
      (failed ? '실패' : '확인 필요') +
      ' · 성공 ' +
      passed +
      '개, 실패·조치 필요 ' +
      failed +
      '개, 기타 ' +
      (runs.length - passed - failed) +
      '개'
    );
  }
  return {
    repo,
    base,
    prefixes,
    snapshot,
    files,
    review,
    publish,
    reconcile,
    checks,
    installationPermissions,
  };
}

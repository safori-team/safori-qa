import { readFileSync } from 'node:fs';
import { scrub } from './policy.js';

export function allowed(path, prefixes) {
  return (
    typeof path === 'string' &&
    path.length < 220 &&
    prefixes.some((p) => p.endsWith('/') && path.startsWith(p)) &&
    path.split('/').every((part) => /^[\w-][\w.-]*$/.test(part)) &&
    !/(auth|permission|security|migration|infra|secret|token|password|credential|deploy|config|package(-lock)?\.json)/i.test(
      path,
    ) &&
    /\.(java|js|jsx|ts|tsx|md|py)$/.test(path)
  );
}

export async function github(env, api) {
  if (!env.TASK_REPOSITORY) return null;
  const repo = env.TASK_REPOSITORY;
  const base = env.TASK_BASE;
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
      if (!res.ok) throw new Error('github ' + res.status);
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
    api = async (path, signal, method = 'GET', data) => {
      const mode = method === 'GET' ? 'read' : 'write';
      const { token } = await auth({
        type: 'installation',
        repositoryNames: [repo.split('/')[1]],
        permissions: {
          contents: mode,
          pull_requests: mode,
          ...(mode === 'read' && env.REPORT_CHECKS === 'true' ? { checks: 'read' } : {}),
        },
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
      if (!res.ok) throw new Error('github ' + res.status);
      return res.json();
    };
  }
  const ref = async (branch, signal) => (await api('/git/ref/heads/' + branch, signal)).object.sha;
  const pull = (number, signal) => api('/pulls/' + number, signal);
  async function snapshot(task, signal) {
    const baseSha = await ref(base, signal);
    if (task.pr) {
      const pr = await pull(task.pr.number, signal);
      if (
        pr.state !== 'open' ||
        !pr.draft ||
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
    const entries = tree.tree.filter(
      (f) => f.mode === '100644' && allowed(f.path, prefixes) && f.size <= 48000,
    );
    return { sha, baseSha, entries };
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
  async function publish(task, before, changes, artifactId, signal, checkpoint) {
    if (!Object.keys(changes).length || !Object.keys(changes).every((path) => allowed(path, prefixes)))
      throw new Error('scope');
    const branch = 'fix/task-' + task.thread;
    const previous = task.pr;
    const post = (path, data) => api(path, signal, 'POST', data);
    if ((await ref(base, signal)) !== before.baseSha) throw new Error('changed base');
    if (previous) {
      const pr = await pull(previous.number, signal);
      if (
        !pr.draft ||
        pr.state !== 'open' ||
        pr.head.sha !== before.sha ||
        pr.head.ref !== branch ||
        pr.base.ref !== base ||
        pr.head.repo?.full_name !== repo
      )
        throw new Error('changed head');
    }
    const parent = await api('/git/commits/' + before.sha, signal);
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
      message: 'fix: 검증된 작업 반영 (' + task.thread + ')',
      tree: tree.sha,
      parents: [before.sha],
    });
    if ((await ref(base, signal)) !== before.baseSha) throw new Error('changed base');
    signal.throwIfAborted();
    const pending = { branch, sha: commit.sha, baseSha: before.baseSha, artifactId };
    checkpoint(pending);
    if (previous) {
      if ((await ref(branch, signal)) !== before.sha) throw new Error('changed head');
      await api('/git/refs/heads/' + branch, signal, 'PATCH', { sha: commit.sha, force: false });
      return { ...previous, ...pending };
    }
    await post('/git/refs', { ref: 'refs/heads/' + branch, sha: commit.sha });
    if ((await ref(branch, signal)) !== commit.sha) throw new Error('changed head');
    const pr = await post('/pulls', {
      base,
      head: branch,
      draft: true,
      title:
        '[QA] ' +
        (task.incident ? '장애 회귀 테스트와 수정' : '스레드 요청 반영') +
        ' · ' +
        artifactId.slice(0, 10),
      body: [
        '자동 검증을 통과한 검토용 변경입니다.',
        '',
        '- 기준 커밋 ' + before.baseSha,
        '- 검증 기록 ' + artifactId,
        '- 격리 환경에서 저장소 검사 통과',
        ...(task.incident ? ['- 배포본과 기준 브랜치에서 회귀 테스트 실패 후 수정본 통과'] : []),
        '- 변경 경로',
        ...Object.keys(changes).map((path) => '  - ' + path),
        '',
        '사람이 변경 범위와 회귀 위험을 검토한 뒤 병합해 주세요.',
      ].join('\n'),
    });
    return { ...pending, number: pr.number, url: pr.html_url };
  }
  async function reconcile(pending, signal) {
    const prs = await api(
      '/pulls?state=open&head=' + encodeURIComponent(repo.split('/')[0] + ':' + pending.branch),
      signal,
    );
    const match = prs.find(
      (p) => p.draft && p.head.sha === pending.sha && p.base.ref === base && p.head.repo?.full_name === repo,
    );
    if (!match) throw new Error('publication uncertain');
    return { ...pending, number: match.number, url: match.html_url };
  }
  async function checks(sha, signal) {
    const result = await api('/commits/' + sha + '/check-runs?per_page=100', signal);
    const runs = result.check_runs;
    if (!runs.length || result.total_count > runs.length || runs.some((r) => r.status !== 'completed'))
      return null;
    return runs.every((r) => r.conclusion === 'success') ? '통과' : '확인 필요';
  }
  return { repo, base, prefixes, snapshot, files, review, publish, reconcile, checks };
}

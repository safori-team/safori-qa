import { readFileSync } from 'node:fs';
import { github, checkGitHubResponse } from './github.js';
import { dockerVerifier } from './verify.js';
import { createWorker } from './work.js';

const lower = (s) => s.toLowerCase();
const safeName = /^[A-Za-z0-9_.-]+$/;
const safeBranch = /^(?!.*\.\.)[\w.-]+(?:\/[\w.-]+)*$/;
const discoveryTTL = 300000;

async function discover(env) {
  const org = env.TASK_ORG;
  let token;
  if (env.GITHUB_APP_ID) {
    const { createAppAuth } = await import('@octokit/auth-app');
    const auth = createAppAuth({
      appId: env.GITHUB_APP_ID,
      installationId: Number(env.GITHUB_INSTALLATION_ID),
      privateKey: readFileSync(env.GITHUB_PRIVATE_KEY_FILE, 'utf8'),
    });
    // Only metadata is needed across the installation. File and PR calls mint a separate, single-repo token.
    ({ token } = await auth({ type: 'installation', permissions: { metadata: 'read' } }));
  } else if (env.PUBLIC_REPOS_ONLY !== 'true') throw new Error('app required');
  const path = token ? 'installation/repositories' : 'orgs/' + org + '/repos';
  const result = [];
  for (let page = 1; page <= 100; page++) {
    const res = await fetch('https://api.github.com/' + path + '?per_page=100&page=' + page, {
      headers: token ? { authorization: 'Bearer ' + token } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    checkGitHubResponse(res);
    const body = await res.json();
    const entries = token ? body.repositories : body;
    for (const r of entries) {
      if (
        lower(r.owner.login) !== lower(org) ||
        !safeName.test(r.name) ||
        !safeBranch.test(r.default_branch) ||
        r.disabled
      )
        continue;
      if ((!token || env.PUBLIC_REPOS_ONLY === 'true') && r.private !== false) continue;
      result.push({
        name: r.name,
        full: r.full_name,
        base: r.default_branch,
        private: r.private !== false,
        archived: r.archived,
      });
    }
    if (entries.length < 100) break;
  }
  if (!result.length) throw new Error('repository list');
  return result;
}

function matchesFor(entries, org, text, profiles) {
  const byName = new Map(entries.map((r) => [lower(r.name), r]));
  const matches = new Set();
  const explicit =
    /\bgithub\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)|(?:^|\s)([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?=\s|#|$)/gi;
  for (const m of text.matchAll(explicit)) {
    const owner = m[1] ?? m[3],
      name = (m[2] ?? m[4]).replace(/\.git$/i, '');
    if (!m[1] && byName.has(lower(owner)) && byName.has(lower(name))) continue;
    if (!m[1] && lower(owner) !== lower(org) && /\.(?:java|jsx?|tsx?|py|md)$/i.test(name)) continue;
    if (lower(owner) !== lower(org) || !byName.has(lower(name))) throw new Error('unknown repo');
    matches.add(byName.get(lower(name)));
  }
  const tokens = new Set((lower(text).match(/[a-z0-9_.-]+/g) ?? []).map((s) => s.replace(/\.$/, '')));
  for (const r of entries) {
    if (tokens.has(lower(r.name))) matches.add(r);
    for (const alias of profiles[r.full]?.aliases ?? []) {
      if (tokens.has(lower(alias)) || (/[가-힣]/.test(alias) && text.includes(alias))) matches.add(r);
    }
  }
  return matches;
}

export function selectRepo(entries, org, text, pinned, profiles) {
  const matches = matchesFor(entries, org, text, profiles);
  if (matches.size > 1) throw new Error('multiple repos');
  const chosen = [...matches][0];
  if (!pinned) return chosen;
  const saved = entries.find((r) => r.full === pinned);
  if (!saved) throw new Error('unknown repo');
  if (chosen && chosen !== saved) throw new Error('different repo');
  return saved;
}

export function registry(env, models, load = discover) {
  if (!env.TASK_ORG || !safeName.test(env.TASK_ORG)) throw new Error('invalid org');
  const profiles = JSON.parse(env.TASK_REPOSITORIES || '{}');
  const sentryRepos = new Set(Object.values(JSON.parse(env.DISCORD_SENTRY_DRAFT_REPOS || '{}')));
  const profilesOnly = env.TASK_PROFILE_ONLY === 'true';
  if (profilesOnly && !Object.keys(profiles).length) throw new Error('repository profiles required');
  let cache,
    pending,
    expires = 0;
  async function list() {
    if (Date.now() < expires) return cache;
    pending ??= load(env)
      .then((entries) => {
        cache = profilesOnly ? entries.filter((item) => Object.hasOwn(profiles, item.full)) : entries;
        expires = Date.now() + discoveryTTL;
        return cache;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }
  async function select(text, task, event, action) {
    const pinned = task?.repo || (task?.incident ? env.INCIDENT_REPOSITORY : null);
    if (task?.incident && !pinned) throw new Error('unknown repo');
    return authorize(selectRepo(await list(), env.TASK_ORG, text, pinned, profiles), event, action);
  }

  function authorize(selected, event, action) {
    if (selected?.private && !event.privateThread) {
      const channel = profiles[selected.full]?.publicThreadReadChannel;
      if (
        !channel ||
        channel !== env.DISCORD_CHANNEL_ID ||
        channel !== event.publicThreadChannel ||
        !event.thread ||
        !event.mentioned ||
        event.memberOnly !== false ||
        event.auto ||
        env.PUBLIC_REPOS_ONLY === 'true'
      )
        throw new Error('private repo');
      if (!['access', 'answer', 'documents', 'inspect', 'review'].includes(action))
        throw new Error('private read only');
    }
    return selected?.full;
  }
  // 여러 저장소는 읽기 전용으로만 비교한다. 변경·장애·PR은 기존 단일 대상 규칙을 따른다.
  async function readTargets(text, task, event, action) {
    if (
      event.memberOnly ||
      !event.mentioned ||
      event.auto ||
      !['inspect', 'access'].includes(action) ||
      task?.incident ||
      task?.pr ||
      task?.pending ||
      task?.reviewNumber
    )
      return [];
    const entries = await list();
    const matches = matchesFor(entries, env.TASK_ORG, text, profiles);
    const visible = entries.filter((item) => !item.private && !item.archived);
    const all =
      /(?:각|모든|전체|연결된|접근\s*가능한)\s*(?:repo|저장소|레포)|(?:repo|저장소|레포)(?:를|가|는|에)?\s*(?:모두|전부|전체|목록|리스트|별)/iu.test(
        text,
      );
    if (!matches.size && all) {
      for (const item of visible) matches.add(item);
    }
    if (!matches.size && !task?.repo && !all) {
      // 등록한 프로필과 명확한 기능 단서가 모두 있을 때만 자동 선택한다.
      const candidates = visible.filter((item) => Object.hasOwn(profiles, item.full));
      const roles = [
        [
          /프론트|클라이언트|안드로이드|테스트플라이트|testflight|앱\s*화면|\b(?:ios|android|frontend)\b/iu,
          /(?:^|[-_])front(?:end)?$/i,
        ],
        [/백엔드|서버\s*(?:코드|저장소|구현|로직)|컨트롤러|\bbackend\b/iu, /(?:^|[-_])(?:server|backend)$/i],
        [/홈페이지|웹사이트|웹\s*프론트/iu, /(?:^|[-_])web$/i],
      ];
      for (const [cue, suffix] of roles) {
        if (!cue.test(text)) continue;
        const role = candidates.filter((item) => suffix.test(item.name));
        if (role.length === 1) matches.add(role[0]);
      }
    }
    if (!matches.size || (task?.repo && ![...matches].some((item) => item.full === task.repo))) return [];
    return [...matches].map((item) => authorize(item, event, action));
  }
  function mentions(text) {
    const tokens = lower(text).match(/[a-z0-9_.-]+/g) ?? [];
    const prefix = lower(env.TASK_ORG).split('-')[0] + '-';
    if (
      tokens.some(
        (token) =>
          token.startsWith(prefix) ||
          token === lower(env.TASK_ORG) ||
          /[-_](?:front|frontend|server|backend|web|qa)$/.test(token),
      )
    )
      return true;
    if (cache?.some((item) => tokens.includes(lower(item.name)))) return true;
    return Object.entries(profiles).some(
      ([repo, profile]) =>
        tokens.includes(lower(repo.split('/').at(-1))) ||
        profile.aliases?.some(
          (alias) => tokens.includes(lower(alias)) || (/[가-힣]/.test(alias) && text.includes(alias)),
        ),
    );
  }
  async function choices(event) {
    // 비공개 저장소 이름은 지정 없이 목록으로 안내하지 않는다
    if (event.memberOnly) return [];
    return (await list())
      .filter((item) => !item.private)
      .slice(0, 8)
      .map((item) => item.name);
  }
  async function target(repo, action) {
    const item = (await list()).find((r) => r.full === repo);
    if (action === 'sentry-peer' && (!item || item.private !== false || item.archived))
      throw new Error('peer unavailable');
    if (!item) throw new Error('unknown repo');
    const cfg = profiles[repo] ?? {};
    const base = cfg.base ?? item.base;
    if (!safeBranch.test(base)) throw new Error('invalid base');
    const website = !item.private && lower(repo) === 'safori-team/safori-web';
    const readPages = website && ['access', 'inspect'].includes(action);
    const options = {
      ...env,
      TASK_REPOSITORY: repo,
      TASK_BASE: base,
      TASK_PATHS:
        cfg.paths?.join(',') ??
        'src/,apps/,shared/,test/,tests/,web/,bot/,features/,entities/,widgets/,docs/' +
          (readPages ? ',app/privacy/,app/terms/' : ''),
      TASK_MIRROR: cfg.mirror,
      TASK_TEST_IMAGE: cfg.image,
    };
    const git = await github(options);
    const verify = item.archived || action === 'sentry-peer' ? null : dockerVerifier(options);
    const publishEnabled = !!(
      verify &&
      env.GITHUB_APP_ID &&
      env.PUBLISH_DRAFT === 'true' &&
      cfg.publish === true
    );
    return { git, verify, publishEnabled, privateRepo: !!item.private };
  }
  async function work(job) {
    const options =
      job.task.repo && job.decision.action !== 'documents'
        ? await target(job.task.repo, job.decision.action)
        : {};
    if (options.privateRepo && !job.privateThread) {
      if (job.decision.action === 'change') throw new Error('private read only');
      return createWorker({ models, git: options.git })({ ...job, canWrite: false });
    }
    return createWorker({ models, ...options })(job);
  }
  // 알림 전용 발행은 앱 설치 목록과 기존 프로필의 교집합에만 허용한다.
  async function sentryTarget(repo) {
    if (!env.GITHUB_APP_ID) throw new Error('app required');
    if (!Object.hasOwn(profiles, repo)) throw new Error('missing profile');
    const item = (await list()).find((entry) => entry.full === repo);
    if (!item) throw new Error('missing installation repo');
    if (item.archived) throw new Error('archived repo');
    return (await target(repo, 'change')).git;
  }
  // 매핑된 대상 저장소가 없어도 공개된 상대편의 API 계약은 조사할 수 있다.
  // 일반 채널의 공개 읽기 예외는 여기로 가져오지 않는다.
  async function sentryPeer(repo) {
    if (typeof repo !== 'string' || !sentryRepos.has(repo) || !repo.startsWith(env.TASK_ORG + '/')) return;
    const match = /^([\w.-]+\/[\w.-]*?)(Front|Server)$/i.exec(repo);
    if (!match) return;
    const name = lower(match[1]) + (lower(match[2]) === 'front' ? 'server' : 'front');
    const candidates = Object.keys(profiles).filter((full) => lower(full) === name);
    if (!candidates.length) return;
    const [peer] = candidates;
    const cfg = profiles[peer];
    if (candidates.length !== 1 || !cfg || typeof cfg !== 'object' || Array.isArray(cfg))
      throw new Error('peer unavailable');
    let git;
    try {
      ({ git } = await target(peer, 'sentry-peer'));
    } catch (error) {
      if (['repository list', 'app required', 'invalid base'].includes(error.message))
        throw new Error('peer unavailable');
      throw error;
    }
    // 발행·PR 조회 도구를 제외하고 이 기준 브랜치에서 필터를 통과한 파일만 읽는다.
    const snapshots = new WeakMap();
    return {
      repo: git.repo,
      base: git.base,
      prefixes: [...git.prefixes],
      ...(git.deploymentRuns && { deploymentRuns: git.deploymentRuns }),
      async snapshot(_task, signal) {
        const current = await git.snapshot({}, signal);
        const view = {
          sha: current.sha,
          entries: current.entries.map(({ path }) => ({ path })),
          ...(current.login && { login: current.login }),
        };
        snapshots.set(view, current);
        return view;
      },
      async files(view, paths, signal) {
        const current = snapshots.get(view);
        if (!current) throw new Error('file selection');
        return git.files(current, paths, signal);
      },
      async recentCommits(view, paths, signal) {
        signal.throwIfAborted();
        const current = snapshots.get(view);
        return current ? git.recentCommits(current, paths, signal) : [];
      },
    };
  }

  return { list, select, readTargets, target, sentryTarget, sentryPeer, work, mentions, choices };
}

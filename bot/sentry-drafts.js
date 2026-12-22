import { createHash } from 'node:crypto';
import { runWorkflow } from './workflow.js';
import { editFiles } from './work.js';
import { command } from './policy.js';

const testPath = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:spec|test)\.|Test\.java$/;
const changeRequest = [
  'Sentry 알림의 원인을 코드와 대조하고 재현 가능한 오류만 최소 범위로 수정해 줘.',
  '기존 구현 파일을 직접 읽고 수정하며 독립적인 회귀 테스트 파일을 추가한다.',
  '정상적인 오류 응답 자체를 결함으로 단정하거나 예외 처리, 인증, 로깅을 일괄 해제하지 않는다.',
  '근거가 부족하거나 수정할 결함이 없다면 edits 대신 question을 반환한다.',
].join('\n');

// Sentry API에서 프로젝트와 환경을 확인한다. 원문, 요청 데이터, 임의 태그를 모델에 전달하지 않는다.
export async function sentryEvidence(env, routes, issue, card, signal) {
  if (!/^\d+$/.test(issue) || !card.environment) throw new Error('evidence');
  const base =
    'https://sentry.io/api/0/organizations/' + encodeURIComponent(env.SENTRY_ORG) + '/issues/' + issue + '/';
  async function read(path) {
    const res = await fetch(base + path, {
      headers: { authorization: 'Bearer ' + env.SENTRY_READ_TOKEN },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      redirect: 'error',
    });
    if (!res.ok) throw new Error('evidence');
    return res.json();
  }
  const group = await read('');
  if (String(group.id) !== issue || group.status !== 'unresolved') throw new Error('inactive');
  const slug = group.project?.slug;
  if (!slug || !Object.hasOwn(routes, slug)) throw new Error('unknown repo');
  const event = await read('events/latest/?environment=' + encodeURIComponent(card.environment));
  const tags = Object.fromEntries(event.tags.map(({ key, value }) => [key, value]));
  if (
    String(event.groupID) !== issue ||
    !group.project.id ||
    String(event.projectID) !== String(group.project.id) ||
    tags.environment !== card.environment ||
    (card.status && tags.http_status && String(card.status) !== tags.http_status)
  )
    throw new Error('evidence');
  const login = /^POST \/(?:[\w-]+\/)*auth\/sign-in$/.test(tags.endpoint ?? '');
  const mismatch =
    login && tags.http_status === '400' && String(event.contexts?.api?.responseBody?.code) === '4053';
  const frames =
    event.entries
      ?.find((v) => v.type === 'exception')
      ?.data?.values?.flatMap((value) => value.stacktrace?.frames ?? []) ?? [];
  const locations = frames
    .filter((f) => f.inApp)
    .map((f) => f.filename?.split('/').at(-1))
    .filter((name) => /^[\w.-]{1,100}\.(?:[tj]sx?|java)$/.test(name))
    .slice(-4);
  return { repo: routes[slug], login, mismatch, locations };
}

const reasons = {
  'unknown repo': 'Sentry 프로젝트와 연결된 허용 저장소를 확인하지 못했습니다.',
  evidence: 'Sentry 이슈와 해당 환경의 이벤트를 확인하지 못했습니다.',
  inactive: '현재 처리할 수 있는 미해결 이슈가 아닙니다.',
  'changed base': '기준 브랜치가 바뀌어 변경을 중단했습니다.',
  'changed head': '기존 Draft PR이 변경되어 작업을 중단했습니다.',
  'publication uncertain': '기존 발행 결과를 확인해야 합니다. 중복 발행하지 않았습니다.',
  'edit mismatch': '수정 대상 원문이 일치하지 않습니다.',
  'invalid edit': '허용 경로나 원문 검사를 통과하지 못했습니다.',
  regression: '구현 변경과 독립 회귀 테스트를 모두 확인하지 못했습니다.',
  insufficient: '소스에서 수정할 결함을 특정하지 못했습니다. 재현 조건을 확인해 주세요.',
};

export function createSentryDrafts({ env, store, repositories, models, evidence = sentryEvidence }) {
  const routes = JSON.parse(env.DISCORD_SENTRY_DRAFT_REPOS || '{}');
  if (!Object.keys(routes).length) return null;
  if (
    !repositories ||
    !env.GITHUB_APP_ID ||
    !env.SENTRY_READ_TOKEN ||
    Object.values(routes).some((r) => typeof r !== 'string' || !r.startsWith(env.TASK_ORG + '/'))
  )
    throw new Error('Sentry draft configuration');
  const running = new Map();
  const lookup = (issue, card, signal) => evidence(env, routes, issue, card, signal);

  async function run(thread, context, event, limited) {
    const { issue, channel, card, analysis } = context;
    const id = thread.id;
    const send = (text) => thread.send(text);
    const saved = store.get(id);
    if (saved && (saved.sentry?.issue !== issue || saved.sentry.channel !== channel)) return;
    const action = event && command(event.text);
    const active = running.get(id);
    if (event?.status || action === 'status') {
      return send(
        saved?.pr ? 'Draft PR · ' + saved.pr.url : saved?.reason || '아직 생성된 Draft PR이 없습니다.',
      );
    }
    if (event && !event.writer && !event.operator)
      return send('이 알림의 변경 요청에는 기존 봇 작성자 또는 운영자 권한이 필요합니다.');
    if (action === 'stop' || event?.noPublish) {
      if (active?.publishing) return send('이미 GitHub 발행을 시작했습니다.');
      active?.controller.abort();
      if (!active && !analysis) {
        store.save({
          thread: id,
          sentry: { issue, channel },
          state: 'stopped',
          reason: '자동 발행 중단',
          version: 0,
        });
      }
      return send(
        active || !analysis ? '이 알림의 변경 작업을 중단했습니다.' : '진행 중인 변경 작업이 없습니다.',
      );
    }
    if (active) return send('이 알림의 변경 작업이 진행 중입니다.');
    if (saved?.pr && !saved.pending && !event?.writer) return send('Draft PR · ' + saved.pr.url);
    if (!analysis) return send('알림 분석이 완료된 뒤 다시 요청해 주세요.');
    if (saved && !event) return;
    const controller = new AbortController();
    const job = { controller, publishing: false };
    running.set(id, job);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12 * 60000)]);
    const task = saved ?? { thread: id, sentry: { issue, channel }, version: 0, history: [] };
    task.version++;
    function save(state, reason) {
      task.state = state;
      task.reason = reason;
      store.save(task);
    }
    try {
      save('running', 'Sentry 이슈와 저장소 확인 중');
      await send(task.reason);
      const found = await lookup(issue, card, signal);
      if (task.repo && task.repo !== found.repo) throw new Error('unknown repo');
      const git = await repositories.sentryTarget(found.repo);
      task.repo = git.repo;
      signal.throwIfAborted();
      if (task.pending) {
        task.pr = await git.reconcile(task.pending, signal);
      } else {
        save('running', '관련 코드와 회귀 테스트 확인 중');
        const provider = models.select();
        const output = await runWorkflow({
          exec: (prompt, data) => {
            const related = data.files?.paths.filter((path) =>
              found.locations.includes(path.split('/').at(-1)),
            );
            return limited(() => {
              signal.throwIfAborted();
              return models.execute(provider, prompt, { ...data, related }, signal);
            });
          },
          data: {
            request: changeRequest,
            additions: event?.writer ? [event.text] : [],
            repo: git.repo,
            incident: { card, analysis, login: found.login, mismatch: found.mismatch },
          },
          task,
          git,
          signal,
          action: 'change',
          phase: () => {},
        });
        if (output.question) throw new Error('insufficient');
        const { snapshot, sources, edits, summary } = output;
        const changes = editFiles(edits, sources, snapshot, git.prefixes);
        const paths = Object.keys(changes);
        const tests = paths.filter((p) => testPath.test(p));
        const implementation = paths.filter((p) => !testPath.test(p));
        if (
          !tests.length || !implementation.length ||
          tests.some((p) => Object.hasOwn(sources, p)) ||
          implementation.some((p) => !Object.hasOwn(sources, p)) ||
          paths.some((p) => p.endsWith('.md'))
        )
          throw new Error('regression');
        const artifact = createHash('sha256')
          .update(JSON.stringify([id, snapshot.sha, changes]))
          .digest('hex');
        store.record(id, { artifact, head: snapshot.sha, paths, tests: 'repository-ci' });
        const latest = await lookup(issue, card, signal);
        if (latest.repo !== task.repo || latest.login !== found.login || latest.mismatch !== found.mismatch)
          throw new Error('evidence');
        signal.throwIfAborted();
        job.publishing = true;
        save('running', '변경 범위와 원문 확인 완료 · Draft PR 발행 중');
        task.pr = await git.publish(
          task,
          snapshot,
          changes,
          artifact,
          signal,
          (pending) => {
            signal.throwIfAborted();
            if (pending) task.pending = pending;
            store.save(task);
          },
          summary,
        );
      }
      delete task.pending;
      save('ready', 'Draft PR 발행 완료');
      return send('Draft PR · ' + task.pr.url + '\n테스트 결과는 저장소 CI에서 확인해 주세요.');
    } catch (error) {
      const reason = controller.signal.aborted
        ? '작업 중단'
        : task.pending
          ? reasons['publication uncertain']
          : Object.hasOwn(reasons, error.message)
            ? reasons[error.message]
            : '저장소 조회 또는 변경 처리에 실패했습니다.';
      save('handoff', reason);
      if (!controller.signal.aborted) return send('Draft PR 보류 · ' + reason);
    } finally {
      running.delete(id);
    }
  }
  return { run };
}

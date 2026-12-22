import { createHash } from 'node:crypto';
import { allowed } from './github.js';
import { parseJson } from './models.js';
import { scrub } from './policy.js';

const testFile = (path) => /(^|\/)(test|tests|__tests__)\/|\.test\.|Test\.java$/.test(path);

// 도구 호출이나 셸 문자열 대신 허용된 소스의 정확한 부분 문자열만 교체한다.
export function editFiles(edits, sources, snapshot, prefixes) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 10) throw new Error('invalid edits');
  const changes = {};
  for (const edit of edits) {
    const { path, before, after } = edit;
    if (
      !allowed(path, prefixes) ||
      typeof before !== 'string' ||
      typeof after !== 'string' ||
      !after.trim() ||
      after.length > 16000 ||
      scrub(after) !== after ||
      before === after
    )
      throw new Error('invalid edit');
    const current = changes[path] ?? sources[path];
    if (current == null && !before && !snapshot.entries.some((e) => e.path === path)) {
      changes[path] = after;
    } else if (current && before && current.split(before).length === 2) {
      changes[path] = current.replace(before, () => after);
    } else throw new Error('edit mismatch');
  }
  return changes;
}

export function createWorker({ models, git, verify, publishEnabled }) {
  return async ({ task, decision, request, signal, checkpoint, record, onSteer }) => {
    const { provider, action } = decision;
    const exec = (prompt, data, steer) => models.execute(provider, prompt, data, signal, steer);
    const data = { request, history: task.history, incident: task.incident?.evidence, repo: git?.repo };
    if (action === 'answer' && !decision.pr && !task.pr && !task.reviewNumber) {
      return exec('자료 범위에서 요청에 답하고 실제로 확인하지 못한 사항은 밝혀라.', data, onSteer);
    }
    if (!git) return '저장소가 연결되지 않아 코드 조회와 변경을 보류했습니다.';
    const number = decision.pr || task.pr?.number || task.reviewNumber;
    if (action === 'review' || action === 'answer') {
      if (!number) return '검토할 PR 번호를 알려 주세요.';
      const pr = await git.review(number, signal);
      task.reviewNumber = number;
      const answer = await exec(
        '제공된 변경점만 검토하고 문제 위치와 테스트 근거를 설명하라.',
        {
          ...data,
          pr,
        },
        onSteer,
      );
      return (
        git.repo +
        ' #' +
        number +
        ' · ' +
        pr.sha.slice(0, 8) +
        (pr.partial ? ' (일부 파일만 검토)' : '') +
        '\n' +
        answer
      );
    }
    if (action === 'inspect') {
      const snapshot = await git.snapshot(task, signal);
      const paths = snapshot.entries.slice(0, 800).map((e) => e.path);
      const selected = parseJson(
        await exec('읽을 파일을 목록에서 1~6개 선택해 {"paths":["..."]} JSON으로만 응답하라.', {
          ...data,
          paths,
        }),
      );
      const sources = await git.files(snapshot, selected.paths, signal);
      const result = await exec(
        '선택한 코드만 근거로 답하라. 파일 경로와 확인 범위를 적어라.',
        {
          ...data,
          sources,
        },
        onSteer,
      );
      return git.repo + ' · ' + snapshot.sha.slice(0, 8) + '\n' + result;
    }
    if (action !== 'change' || !verify) return '검증 환경이 연결되지 않아 변경을 보류했습니다.';
    if (task.pending) {
      task.pr = await git.reconcile(task.pending, signal);
      delete task.pending;
      checkpoint();
      return '기존 발행 결과를 확인했습니다. ' + task.pr.url;
    }
    if (task.pr && decision.pr && decision.pr !== task.pr.number) throw new Error('different PR');
    const snapshot = await git.snapshot(task, signal);
    if (number && !task.pr) data.review = await git.review(number, signal);
    const selected = parseJson(
      await exec('작업에 필요한 파일을 목록에서 최대 6개 선택해 {"paths":["..."]} JSON으로만 응답하라.', {
        ...data,
        paths: snapshot.entries.slice(0, 800).map((e) => e.path),
      }),
    );
    const sources = await git.files(snapshot, selected.paths, signal);
    const output = parseJson(
      await exec(
        '요청 범위만 변경하라. {"edits":[{"path":"경로","before":"파일에서 유일한 원문","after":"교체문"}]} JSON만 출력한다. 새 파일은 before가 빈 문자열이다. 기존 테스트를 약화하지 마라. 장애 수정은 반드시 새로운 회귀 테스트 파일도 추가한다.',
        { ...data, sources, prefixes: git.prefixes },
      ),
    );
    const changes = editFiles(output.edits, sources, snapshot, git.prefixes);
    const check = (sha, files) => verify({ sha, sources, changes: files, signal });
    if (task.incident) {
      const deployed = task.incident.evidence.sha;
      const regression = Object.fromEntries(Object.entries(changes).filter(([path]) => testFile(path)));
      if (
        !deployed ||
        !Object.keys(regression).length ||
        Object.keys(regression).some((path) => path in sources) ||
        Object.keys(changes).every(testFile)
      )
        throw new Error('missing regression');
      for (const sha of new Set([deployed, snapshot.baseSha])) {
        if (!(await check(sha, {})) || (await check(sha, regression))) throw new Error('not reproduced');
      }
    }
    if (!(await check(snapshot.sha, changes))) throw new Error('tests failed');
    const paths = Object.keys(changes);
    const artifactId = createHash('sha256')
      .update(JSON.stringify([task.thread, task.version, snapshot.sha, changes]))
      .digest('hex');
    const evidence = {
      artifactId,
      paths,
      base: snapshot.baseSha,
      head: snapshot.sha,
      tests: 'passed',
      regression: !!task.incident,
    };
    record(evidence);
    if (!publishEnabled || !task.publish) {
      return (
        '격리 검증 통과 · ' +
        paths.join(', ') +
        '\n' +
        (!publishEnabled
          ? '관찰 모드로 PR을 발행하지 않았습니다.'
          : 'PR 발행 요청이 없어 변경안을 검증만 했습니다.') +
        '\n' +
        JSON.stringify(output.edits).slice(0, 900)
      );
    }
    signal.throwIfAborted();
    checkpoint();
    if (task.incident?.recovered) throw new Error('recovered');
    task.pr = await git.publish(task, snapshot, changes, artifactId, signal, (pending) => {
      task.pending = pending;
      checkpoint();
    });
    delete task.pending;
    checkpoint();
    return '격리 검증 통과 · Draft PR ' + task.pr.url + '\n' + paths.join(', ');
  };
}

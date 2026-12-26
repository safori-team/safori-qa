import { createHash } from 'node:crypto';
import { allowed, describePermissions } from './github.js';
import { answerDocuments } from './documents.js';
import { runWorkflow } from './workflow.js';
import { scrub } from './policy.js';

const testFile = (path) => /(^|\/)(test|tests|__tests__)\/|\.test\.|Test\.java$/.test(path);

// 모델이 근거를 생략하더라도 서버에서 확인한 경로와 조회 결과를 답변에 남긴다.
function withEvidence(text, { files, skipped, observed }) {
  const lines = [];
  if (files.length) {
    const shown = files.slice(0, 3);
    const rest = files.length - shown.length;
    lines.push('확인한 소스 · ' + shown.join(', ') + (rest ? ' 외 ' + rest + '개' : ''));
  }
  if (skipped) lines.push('민감정보 또는 크기 제한으로 제외 · ' + skipped + '개');
  for (const [name, result] of Object.entries(observed)) {
    const summary = result.split('\n')[0].slice(0, 125);
    if (!text.includes(summary)) lines.push(name + ' · ' + summary);
  }
  if (!lines.length) return text;
  const footer = '\n\n' + lines.join('\n');
  const limit = 1750 - footer.length;
  return (text.length > limit ? text.slice(0, limit - 1) + '…' : text) + footer;
}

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
    if (
      current == null &&
      before === '' &&
      !snapshot.existing?.has(path) &&
      !snapshot.entries.some((e) => e.path === path)
    ) {
      changes[path] = after;
    } else if (current && before && current.split(before).length === 2) {
      changes[path] = current.replace(before, () => after);
    } else throw new Error('edit mismatch');
  }
  return changes;
}

export function createWorker({ models, git, verify, publishEnabled }) {
  return async ({
    task,
    decision,
    canAskRepository,
    canWrite,
    request,
    additions,
    signal,
    checkpoint,
    record,
    onSteer,
    readers,
    requested,
    phase = () => {},
  }) => {
    const { provider, action } = decision;
    const exec = (prompt, data, steer) => models.execute(provider, prompt, data, signal, steer);
    if (action === 'documents') {
      const input = { request, additions, history: task.history };
      return answerDocuments(decision.pages, input, signal, (prompt, data) => exec(prompt, data, onSteer));
    }
    const data = {
      request: decision.inspection ? decision.inspection + '\n추가 답변 · ' + request : request,
      additions,
      history: task.history,
      incident: task.incident?.evidence,
      repo: git?.repo,
    };
    const number = decision.pr || task.pr?.number || task.reviewNumber;
    const review = action === 'review' || (action === 'answer' && number);
    if (!git && (action !== 'answer' || review))
      return 'GitHub 저장소가 연결되지 않았습니다\nTASK_ORG 또는 TASK_REPOSITORY 설정을 확인해 주세요';
    if (action === 'access') {
      const snapshot = await git.snapshot(task, signal);
      const permissions = await describePermissions(git, signal);
      return [
        git.repo + ' · ' + (task.pr?.branch || git.base) + ' · ' + snapshot.sha.slice(0, 8),
        'GitHub 파일 목록 조회 성공 · 허용된 파일 ' + snapshot.entries.length + '개',
        ...(permissions ? [permissions + ' · 실제 발행 미시도'] : []),
        canWrite ? '이 스레드에서 변경 요청 가능' : '이 스레드에서 조회와 수정안 요청 가능',
        verify ? '격리 검증 설정 있음' : '격리 검증 미설정 · 코드 조사와 수정안 제시 가능',
        publishEnabled ? '저장소 Draft PR 발행 설정 켜짐' : '저장소 Draft PR 발행 설정 꺼짐',
      ].join('\n');
    }
    if (action === 'change' && task.pending) {
      task.pr = await git.reconcile(task.pending, signal);
      delete task.pending;
      checkpoint();
      return '기존 발행 결과를 확인했습니다 ' + task.pr.url;
    }
    if (task.pr && decision.pr && decision.pr !== task.pr.number) throw new Error('different PR');
    if (review || (action === 'change' && number && !task.pr)) {
      if (!number) return '검토할 PR 번호를 알려 주세요';
      await phase('feature.review', 'PR 변경점 확인');
      data.pr = await git.review(number, signal);
      if (review) task.reviewNumber = number;
    }
    const output = await runWorkflow({
      exec,
      data,
      readers,
      requested,
      task,
      git,
      canAskRepository,
      signal,
      action: review ? 'review' : action,
      onSteer,
      phase,
      suggestOnly: decision.suggestOnly || (action === 'change' && !verify),
    });
    if (output.needsRepository) return output;
    if (output.question) return { question: withEvidence(output.question, output.evidence) };
    if (output.answer) output.answer = withEvidence(output.answer, output.evidence);
    if (review) {
      const pr = data.pr;
      return (
        git.repo +
        ' #' +
        number +
        ' · ' +
        pr.sha.slice(0, 8) +
        (pr.partial ? ' (일부 파일만 검토)' : '') +
        '\n' +
        output.answer
      );
    }
    if (decision.suggestOnly) return '변경 권한이 없어 코드 조사와 수정안만 제공합니다\n' + output.answer;
    if (action !== 'change') return output.answer;
    if (!verify) return '격리 검증 환경이 없어 코드 조사와 수정안만 제공합니다\n' + output.answer;
    const { snapshot, sources } = output;
    await phase('feature.patch', '변경 범위와 원문 확인');
    const changes = editFiles(output.edits, sources, snapshot, git.prefixes);
    const check = (sha, files) => verify({ sha, sources, changes: files, signal });
    if (task.incident) {
      await phase('verify.regression', '배포본과 기준 브랜치에서 장애 재현');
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
    await phase('verify.tests', '변경 후 격리 테스트 실행');
    if (!(await check(snapshot.sha, changes))) throw new Error('tests failed');
    signal.throwIfAborted();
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
    checkpoint();
    if (!publishEnabled || !task.publish) {
      return (
        '격리 검증 통과 · ' +
        paths.join(', ') +
        '\n' +
        (!publishEnabled
          ? '관찰 모드로 PR을 발행하지 않았습니다'
          : '변경안을 검증하고 PR 발행은 생략했습니다') +
        '\n' +
        JSON.stringify(output.edits).slice(0, 900)
      );
    }
    signal.throwIfAborted();
    await phase('feature.publish', '검증한 변경을 Draft PR로 발행');
    checkpoint();
    if (!task.publish) return '격리 검증 통과 · 요청에 따라 PR 발행을 생략했습니다';
    if (task.incident?.recovered) throw new Error('recovered');
    task.pr = await git.publish(
      task,
      snapshot,
      changes,
      artifactId,
      signal,
      (pending) => {
        signal.throwIfAborted();
        if (pending) task.pending = pending;
        checkpoint();
        if (task.incident?.recovered) throw new Error('recovered');
      },
      output.summary,
    );
    delete task.pending;
    checkpoint();
    return '격리 검증 통과 · Draft PR ' + task.pr.url + '\n' + paths.join(', ');
  };
}

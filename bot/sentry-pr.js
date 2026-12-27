import { androidReport } from './verification.js';
const validSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function status(pull) {
  if (pull.state === 'closed') {
    if (pull.merged === true) return '병합됨';
    if (pull.merged === false) return '병합 없이 닫힘';
  }
  if (pull.state === 'open' && pull.merged !== true && typeof pull.draft === 'boolean')
    return pull.draft ? 'Draft PR 열림' : 'PR 열림 · 검토 가능';
}

const unknown = (reason) => ({ text: 'PR 상태 미확인 · ' + reason, current: false });

// 현재 PR과 저장한 발행 기록의 동일성을 먼저 확인한다. 본문·제목·작성자 입력은 전달하지 않는다.
export async function inspectSentryPR({ git, pr, repo, signal, testOnly }) {
  if (
    typeof repo !== 'string' ||
    !/^[\w-]+\/[\w-][\w.-]*$/u.test(repo) ||
    (git?.repo != null && git.repo !== repo) ||
    typeof git?.base !== 'string' ||
    !git.base.trim() ||
    !Number.isSafeInteger(pr?.number) ||
    pr.number < 1 ||
    typeof pr.branch !== 'string' ||
    !pr.branch.trim() ||
    !validSha(pr.sha)
  )
    return unknown('저장된 발행 기록을 확인할 수 없습니다.');
  const url = 'https://github.com/' + repo + '/pull/' + pr.number;
  if (pr.url !== url) return unknown('저장된 PR 링크가 일치하지 않습니다.');

  let pull;
  try {
    signal?.throwIfAborted();
    pull = await git.pullState(pr.number, signal);
    signal?.throwIfAborted();
  } catch {
    return unknown('GitHub에서 현재 PR을 조회하지 못했습니다.');
  }
  if (
    pull?.number !== pr.number ||
    pull.html_url !== url ||
    pull.user?.type !== 'Bot' ||
    pull.user.login !== 'safori-bot[bot]' ||
    pull.base?.ref !== git.base ||
    (pull.base.repo != null && pull.base.repo.full_name !== repo) ||
    pull.head?.repo?.full_name !== repo ||
    pull.head.ref !== pr.branch ||
    !validSha(pull.head.sha)
  )
    return unknown('저장된 발행 기록과 현재 PR을 대조할 수 없습니다.');
  const state = status(pull);
  if (!state) return unknown('GitHub에서 받은 PR 상태가 불명확합니다.');
  const sha = pull.head.sha;
  const current = sha === pr.sha;
  const lines = [
    state + ' · ' + url,
    [
      '현재 커밋 ' + sha.slice(0, 8),
      count(pull.changed_files) && '변경 파일 ' + pull.changed_files + '개',
      count(pull.additions) &&
        count(pull.deletions) &&
        '+' + pull.additions + '줄 / −' + pull.deletions + '줄',
    ]
      .filter(Boolean)
      .join(' · '),
  ];
  if (!current) lines.push('발행 후 커밋이 변경되어 이전 CI 결과는 표시하지 않습니다.');
  if (testOnly)
    lines.push(
      '봇은 로그인 400·4052 안내와 계정 정보 비노출을 검증하는 회귀 테스트만 추가했습니다. 인증 동작은 수정하지 않았으며 장애 복구 여부는 미확인입니다.',
    );
  const android = current && testOnly && androidReport(repo, sha);
  if (android) lines.push(android);
  return { text: lines.join('\n'), current, sha };
}

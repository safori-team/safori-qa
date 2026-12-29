import { frontRepo, serverRepo } from './login-contract.js';
import { signInRejection, recentEvidenceText } from './sentry-query.js';
import { planLoginTest } from './sentry-login-test.js';
import { editFiles } from './work.js';
import { inspectSentryPR } from './sentry-pr.js';
import { serverRelease } from './server-release.js';

const testPath = 'apps/user/__tests__/login-fail-reason.test.tsx';
const reviewedTest = '3e545c6d6f3b0bd8cb079dda65a2854a4921a679';

export function loginCase(found, card) {
  return (
    found?.repo === frontRepo &&
    /^user-(?:testflight-alpha|dev|prod)$/.test(card.environment) &&
    found.details?.path === '/v1/api/auth/sign-in' &&
    !!signInRejection(found.details)
  );
}

function requestProof(proof) {
  return [
    proof?.bothFields === true
      ? '최신 요청에 아이디와 비밀번호 필드가 모두 기록됐습니다. 입력값의 유효성은 확인하지 않았습니다.'
      : proof?.bothFields === false
        ? '최신 기록에서 두 필드를 모두 찾지 못했습니다. 실제 요청에서 빠졌는지는 미확인입니다.'
        : '실제 요청의 필드 유무는 미확인입니다.',
    proof?.alpha
      ? '요청 URL과 기본 주소가 모두 알파 서버를 가리킵니다.'
      : proof?.alphaBase
        ? 'API 기본 주소는 알파 서버입니다. 전체 요청 URL은 가려져 있습니다.'
        : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function deployment(proof) {
  const ota = proof?.ota;
  if (ota?.update) {
    let commit = 'OTA의 Front 커밋은 미확인입니다. 현재 브랜치의 커밋으로 대체하지 않았습니다.';
    if (ota.commitConflict)
      commit = '경고 · Expo 검토 기록과 앱 보고값이 달라 실행된 Front 커밋을 확정할 수 없습니다.';
    else if (ota.commit) commit = 'Expo에 기록된 Front 커밋 ' + ota.commit;
    else if (ota.reportedCommit)
      commit =
        '앱 보고 · Front 커밋 ' + ota.reportedCommit + ' · Expo 기록에서는 이 커밋을 확인하지 못했습니다.';
    return [
      '실행 코드 · iOS OTA ' + ota.update + ' · 런타임 ' + ota.runtime,
      ota.published ? 'Expo 배포 기록과 일치 · ' + ota.published : 'Expo 배포 기록과의 일치 여부 미확인',
      commit,
      proof.noReleaseLink && 'Sentry 릴리스에 연결된 커밋과 배포 기록은 0건입니다.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (ota?.embedded) return '앱에 내장된 번들이 실행됐습니다. 당시 Front 커밋은 미확인입니다.';
  return proof?.noReleaseLink
    ? 'Sentry 릴리스에 연결된 커밋과 배포 기록이 모두 0건입니다. 당시 배포본과 현재 소스의 일치 여부는 미확인입니다.'
    : '당시 배포본과 현재 소스가 같은지는 확인하지 못했습니다.';
}

const reproduce =
  '같은 빌드와 환경에서 등록된 테스트 계정의 정상 로그인, 존재하지 않는 테스트 아이디(4052), 등록 계정의 잘못된 비밀번호(4053)를 비교하세요. 정상 계정도 4052면 계정 등록 환경과 서버 조회 기록을 대조하세요.';
const impact =
  /몇\s*(?:건|명|번)|\d+\s*건|집계|누적|건수|전부|모두|영향|재발|복구|해결|고쳐졌|지속|최근|빈도|사용자\s*수/u;

export function wantsImpact(text) {
  return impact.test(text);
}

// 이 이슈에서 검증한 질문만 짧게 답한다. 다른 오류나 복합 모니터링 질문은 일반 분석으로 보낸다.
export function loginAnswer(found, card, text) {
  if (
    !loginCase(found, card) ||
    (found.details.code !== '4052' && !(found.details.code === '4053' && releaseQuestion(text))) ||
    /grafana|tempo|그라파나|알림\s*수|디스코드|5xx|트래픽|서버\s*요청\s*수|어제|오늘|주간|일주일|\d+\s*일|(?:수정|개선)\s*방향/iu.test(
      text,
    )
  )
    return;
  const stats = found.stats;
  const lines = [];
  if (found.details.code === '4053') {
    if (!found.loginProof?.ota || wantsImpact(text)) return;
    return [
      '최신 로그인 이벤트 · 400 / 4053 · 비밀번호 불일치',
      deployment(found.loginProof),
    ].join('\n');
  }
  if (wantsImpact(text)) {
    if (/누적|전체|전부|모두|몇\s*건|\d+\s*건|건수/u.test(text))
      lines.push(
        stats?.count != null
          ? '이슈 누적 ' +
              stats.count +
              '건이 전부 4052라고 단정할 수 없습니다. 같은 환경의 조회 기간만 따로 집계했습니다.'
          : '이슈 전체에서 4052가 차지하는 비율은 확인되지 않았습니다.',
      );
    lines.push(recentEvidenceText(stats) || '기간별 건수를 확인하지 못했습니다.');
    if (/복구|해결|고쳐졌|재발|지속/u.test(text))
      lines.push(
        '복구 판단에는 같은 환경에서 등록된 테스트 계정으로 로그인한 결과와 해당 시간대의 정상 요청 기록이 필요합니다.',
      );
  }
  const cause = /오타|비밀\s*번호|패스워드|미등록|계정\s*조회|아이디|4053|왜\s*4052/u.test(text);
  if (cause)
    lines.push(
      '서버 명세상 로그인 HTTP 400·4052는 비밀번호 비교 전 계정 조회 실패입니다. 비밀번호 불일치는 4053입니다. 아이디 오타와 이 환경의 계정 미등록은 이 기록만으로 구분할 수 없습니다.',
    );
  if (cause || /누락|필드|요청\s*(?:값|형식|항목|주소|본문)|파라미터|알파\s*서버|baseurl/iu.test(text))
    lines.push(requestProof(found.loginProof));
  if (releaseQuestion(text)) {
    const d = found.details;
    lines.push(
      [d.version && '앱 ' + d.version, d.build && '빌드 ' + d.build, deployment(found.loginProof)]
        .filter(Boolean)
        .join(' · '),
    );
  }
  if (/재현|구분하려면|확인\s*방법|검증\s*방법|어떻게\s*(?:구분|확인|검증)/u.test(text))
    lines.push(reproduce);
  if (lines.length) return lines.join('\n');
}

export const releaseQuestion = (text) =>
  /배포|릴리스|커밋|빌드|버전|\b(?:ota|sha)\b|런타임|업데이트\s*ID/iu.test(text);

// 일반 수정 요청, 인용문, 제안만 요청한 경우와 자동 알림에서는 테스트를 발행하지 않는다.
export function testDraftRequest(text) {
  return /^(?:로그인\s*)?(?:실패\s*)?(?:회귀\s*)?테스트\s*(?:전용|만|만으로)?\s*(?:draft\s*pr|드래프트\s*pr)(?:을|를|로)?\s*(?:올려|만들어|생성해|발행해)(?:\s*(?:줘|주세요))?[.!]*$/iu.test(
    text.trim(),
  );
}

const shaText = (sha) => (/^[0-9a-f]{40}$/i.test(sha) ? sha.slice(0, 8) : '미확인');

async function history(git, snapshot, files, signal) {
  if (!git?.recentCommits || !snapshot) return [];
  const paths = snapshot.entries
    .map((row) => row.path)
    .filter((path) => files.some((file) => path.endsWith('/' + file)));
  if (!paths.length) return [];
  try {
    return await git.recentCommits(snapshot, paths, signal);
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

function changed(rows, kind) {
  const newest = rows
    .filter((row) => /^[a-f0-9]{8}$/.test(row.sha) && Number.isFinite(Date.parse(row.date)))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
  if (!newest) return '';
  const day = new Date(Date.parse(newest.date) + 9 * 3600000).toISOString().slice(0, 10);
  return kind + ' ' + day + ' ' + newest.sha;
}

async function testPlan(git, snapshot, details, signal) {
  const entry = snapshot?.entries.find((f) => f.path === testPath);
  if (!entry || details.code !== '4052') return;
  const sources = await git.files(snapshot, [testPath], signal);
  const source = sources[testPath];
  const edit = planLoginTest(testPath, source, details);
  if (!edit) return;
  // 검토한 Git blob과 승인된 단일 편집만 사용한다. 메시지나 모델 출력은 패치에 들어가지 않는다.
  if (entry.sha !== reviewedTest) return { stale: true };
  const changes = editFiles([edit], sources, snapshot, git.prefixes);
  return { changes, paths: [testPath] };
}

export async function investigateLogin({
  found,
  card,
  target,
  related,
  signal,
  failure,
  previous,
  previousTestOnly,
  allowTest = true,
  reviewedByOperator = false,
  showChecks = true,
}) {
  const d = found.details;
  const errors = [];
  async function attempt(label, run) {
    try {
      return await run();
    } catch (error) {
      signal.throwIfAborted();
      errors.push(failure(error, label));
    }
  }
  const [front, server] = await Promise.all([
    attempt('Front 확인', async () => {
      const git = await target(found.repo);
      if (git.repo !== frontRepo) throw Error('unknown repo');
      const snapshot = await git.snapshot({}, signal);
      const [plan, commits] = await Promise.all([
        attempt('회귀 테스트 확인', () => testPlan(git, snapshot, d, signal)),
        history(git, snapshot, ['login-fail-reason.test.tsx'], signal),
      ]);
      return { git, snapshot, plan, commits };
    }),
    attempt('Server 확인', async () => {
      const git = await related(found.repo);
      if (git?.repo !== serverRepo) throw Error('peer unavailable');
      const snapshot = await git.snapshot({}, signal);
      const commits = await history(git, snapshot, ['ApiResponseDto.java', 'ExceptionAdvice.java'], signal);
      return { git, snapshot, commits };
    }),
  ]);
  signal.throwIfAborted();
  const app = front?.snapshot.login;
  const deployed = await serverRelease({ git: server?.git, found, card, signal });
  const existing =
    previous &&
    (await inspectSentryPR({
      git: front?.git,
      repo: found.repo,
      pr: previous,
      signal,
      testOnly: previousTestOnly,
    }));
  const api = server?.snapshot.login;
  const gap = front?.plan?.changes;
  const confirmed = api?.lookup;
  const meaning = signInRejection(d).split(' · ')[0];
  const ready = !!(
    gap &&
    api?.lookup &&
    api?.fields &&
    app?.screen &&
    app?.fields &&
    front.git.base === 'dev'
  );
  const seen =
    d.occurredAt &&
    Number.isFinite(Date.parse(d.occurredAt)) &&
    new Date(Date.parse(d.occurredAt) + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ') + ' KST';
  const changeInfo = [
    changed(front?.commits ?? [], '로그인 테스트'),
    changed(server?.commits ?? [], '공통 응답'),
  ].filter(Boolean);
  const heading = [
    '**' + meaning + ' · HTTP 400 / ' + d.code + '**',
    [
      d.method + ' ' + d.path,
      card.environment,
      d.version && '앱 ' + d.version,
      d.build && '빌드 ' + d.build,
      seen,
    ]
      .filter(Boolean)
      .join(' · '),
    recentEvidenceText(found.stats),
    found.stats?.count != null &&
      '이슈 누적 ' +
        found.stats.count +
        '건' +
        (found.stats.userCount != null ? ' · 기록된 사용자 ' + found.stats.userCount + '명' : '') +
        ' (다른 오류 코드가 포함될 수 있음)',
  ];
  const lines = [
    ...heading,
    '',
    '**확인한 근거**',
    requestProof(found.loginProof),
    app?.fields && api?.fields
      ? '앱과 서버 모두 아이디와 비밀번호를 문자열로 처리하며 필드명이 일치합니다.'
      : '요청 필드와 서버 명세의 일치 여부는 현재 기준에서 확인하지 못했습니다.',
    d.code === '4052' &&
      confirmed &&
      '일반 사용자 로그인은 아이디로 계정을 먼저 조회합니다. 4052는 비밀번호 비교 전에 발생합니다. 비밀번호 불일치는 4053입니다.',
    d.code === '4052' && '이번 입력의 오타와 해당 환경의 계정 미등록은 구분할 수 없습니다.',
    d.code === '4351' && '계정의 구체적인 이용 제한 사유는 확인되지 않았습니다.',
    !confirmed && '오류 의미는 등록 명세 기준입니다. 현재 서버 조회 구현은 미확인입니다.',
    app?.reporting &&
      '앱은 로그인 400도 Sentry에 보고합니다. 따라서 정상적인 입력 거절도 알림으로 들어올 수 있습니다.',
    '',
    existing ? '**기존 변경과 검증 방법**' : '**수정 제안**',
    existing
      ? '기존 ' + existing.text
      : gap
        ? '기존 테스트는 제목에 400·401을 적었지만 401만 실행합니다. 400·4052에서도 동일한 안내가 뜨고 계정 정보가 노출되지 않는지 확인하는 테스트를 추가할 수 있습니다.'
        : front?.plan?.stale
          ? '테스트 원본이 변경되어 자동 편집을 보류했습니다.'
          : '추가로 필요한 테스트를 특정하지 못해 변경안을 만들지 않았습니다.',
    d.code === '4052' && reproduce,
    !previous &&
      ready &&
      allowTest &&
      (reviewedByOperator
        ? '15분 안에 “테스트 전용 Draft PR 올려줘”라고 답하면 방금 확인한 테스트만 발행합니다.'
        : '등록된 작성자는 “테스트 전용 Draft PR 올려줘”로 요청할 수 있습니다. 운영자는 먼저 “수정 제안해줘”로 제안을 확인하세요.') +
        (showChecks ? ' CI 결과도 이 스레드에 알립니다.' : ''),
    ...errors,
    '',
    '기준 커밋 · Front ' +
      shaText(front?.snapshot.sha) +
      ' / Server ' +
      shaText(server?.snapshot.sha) +
      '\n' +
      deployment(found.loginProof),
    deployed || false,
    changeInfo.length
      ? '관련 파일 마지막 변경 · ' + changeInfo.join(' · ')
      : '관련 파일 변경 이력은 확인하지 못했습니다.',
  ];
  return {
    front,
    server,
    ready,
    report: lines
      .filter((v) => typeof v === 'string')
      .join('\n')
      .replace(/\n{3,}/g, '\n\n'),
  };
}

import { setTimeout as delay } from 'node:timers/promises';
import { eventDetails } from './sentry-details.js';

const readFailures = {
  'sentry auth': 'Sentry 토큰 인증에 실패했습니다 (401).',
  'sentry forbidden': 'Sentry 이슈·이벤트 읽기 권한이 없습니다 (403).',
  'sentry missing': 'Sentry에서 해당 이슈 또는 환경의 이벤트를 찾지 못했습니다 (404).',
  'sentry rate': 'Sentry 조회 한도에 도달했습니다 (429).',
  'sentry offline': 'Sentry 연결 또는 응답 시간 문제로 상세 조회를 완료하지 못했습니다.',
  'unknown repo': 'Sentry 프로젝트와 연결된 허용 저장소를 확인하지 못했습니다.',
  evidence: '이슈·환경·프로젝트·HTTP 상태를 같은 이벤트로 검증하지 못했습니다.',
  inactive: 'Sentry에서 미해결 상태가 아닙니다. 실제 복구 여부는 별도 확인이 필요합니다.',
};
export function readFailure(error) {
  return Object.hasOwn(readFailures, error?.message)
    ? readFailures[error.message]
    : readFailures['sentry offline'];
}

async function read(url, token, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: 'error',
      });
      if (res.ok) return await res.json();
      if (res.status < 500)
        throw new Error(
          {
            401: 'sentry auth',
            403: 'sentry forbidden',
            404: 'sentry missing',
            429: 'sentry rate',
          }[res.status] ?? 'evidence',
        );
    } catch (error) {
      if (Object.hasOwn(readFailures, error.message)) throw error;
      signal.throwIfAborted();
    }
    if (!attempt) await delay(300, undefined, { signal });
  }
  throw new Error('sentry offline');
}

function stats(group) {
  const result = {};
  for (const key of ['count', 'userCount']) {
    if (/^\d{1,12}$/.test(String(group[key]))) result[key] = Number(group[key]);
  }
  for (const key of ['firstSeen', 'lastSeen']) {
    if (typeof group[key] === 'string' && Number.isFinite(Date.parse(group[key])))
      result[key] = new Date(group[key]).toISOString();
  }
  return Object.keys(result).length ? { stats: result } : {};
}

// Never let a message or the model supply a project, URL or repository.
export async function sentryEvidence(env, routes, issue, card, signal) {
  if (!/^\d+$/.test(issue) || !card.environment) throw new Error('evidence');
  const base =
    'https://sentry.io/api/0/organizations/' + encodeURIComponent(env.SENTRY_ORG) + '/issues/' + issue + '/';
  const query = '?environment=' + encodeURIComponent(card.environment);
  const get = (path) => read(base + path, env.SENTRY_READ_TOKEN, signal);
  const group = await get(query);
  if (String(group.id) !== issue) throw new Error('evidence');
  if (group.status !== 'unresolved') throw new Error('inactive');
  const slug = group.project?.slug;
  if (!slug || !Object.hasOwn(routes, slug)) throw new Error('unknown repo');
  const event = await get('events/latest/' + query);
  const matches = (row) =>
    String(row.groupID) === issue &&
    Array.isArray(row.tags) &&
    row.tags.some((t) => t?.key === 'environment' && t.value === card.environment) &&
    !row.tags.some((t) => t?.key === 'environment' && t.value !== card.environment);
  if (!group.project.id || !matches(event)) throw new Error('evidence');
  let project = event.projectID;
  // Some detail responses omit projectID. Confirm the same event in the issue list.
  if (project == null && /^[a-f0-9]{32}$/i.test(event.eventID)) {
    const rows = await get('events/' + query + '&per_page=20');
    project =
      Array.isArray(rows) && rows.find((row) => row.eventID === event.eventID && matches(row))?.projectID;
  }
  if (String(project) !== String(group.project.id)) throw new Error('evidence');
  const tags = Object.fromEntries(event.tags.filter(Boolean).map(({ key, value }) => [key, value]));
  return { repo: routes[slug], ...eventDetails(event, tags, card), ...stats(group) };
}

const kst = (date) =>
  new Date(Date.parse(date) + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ') + ' KST';

// SAFORI-Server의 SecurityAccessApiController.signIn과 ErrorStatus를 기준으로 한다.
// 다른 API도 같은 오류 코드를 사용한다. 경로·동사·상태가 확인된 이벤트에만 적용한다.
export function signInRejection(details) {
  if (
    details?.method !== 'POST' ||
    details.status !== '400' ||
    !['/v1/api/auth/sign-in', '/auth/sign-in'].includes(details.path)
  )
    return;
  switch (details.code) {
    case '4052':
      return '로그인 계정 조회 실패 · 입력 오류와 해당 환경의 계정 미등록 여부는 구분할 수 없습니다.';
    case '4053':
      return '로그인 비밀번호 불일치';
    case '4351':
      return '로그인 불가 상태인 백오피스 계정 · 구체적인 제한 사유는 미확인입니다.';
  }
}

export function rejectionReport(details) {
  const reason = signInRejection(details);
  if (!reason) return;
  return [
    '서버 명세 · ' + details.code + ' · ' + reason,
    '이 응답만으로 구현 결함이 확인되지 않아 자동 수정하지 않습니다.',
    '검증 방법 · 같은 환경의 테스트 계정으로 정상 로그인과 거절 응답을 비교하고 앱의 실패 안내를 확인합니다.',
  ].join('\n');
}

export function evidenceText(found) {
  const d = found.details ?? {};
  const totals = found.stats ?? {};
  const facts = [
    [d.method, d.path].filter(Boolean).join(' '),
    d.status && 'HTTP ' + d.status,
    d.code && '오류 코드 ' + d.code,
    d.version && '앱 ' + d.version,
    d.build && '빌드 ' + d.build,
    d.occurredAt && kst(d.occurredAt),
  ].filter(Boolean);
  const lines = ['Sentry 최신 이벤트 · ' + (facts.join(' · ') || '요청 식별 정보 없음')];
  const rejection = signInRejection(d);
  if (rejection) lines.push('로그인 API 명세 · ' + rejection);
  if (d.httpCandidates?.length)
    lines.push(
      '직전 HTTP 후보(인과관계 미확인) · ' +
        d.httpCandidates.map((v) => [v.method, v.path].filter(Boolean).join(' ')).join(', '),
    );
  const counts = [
    totals.count != null && totals.count + '건',
    totals.userCount != null && '기록된 사용자 ' + totals.userCount + '명',
    totals.lastSeen && '마지막 발생 ' + kst(totals.lastSeen),
  ].filter(Boolean);
  if (counts.length) lines.push('이슈 통계 · ' + counts.join(' · ') + ' (해당 코드만의 집계로 볼 수 없음)');
  const missing = [
    !d.method && '메서드',
    !d.path && 'API 경로',
    !d.code && '서버 오류 코드',
    !d.stack?.length && '앱 스택',
    !d.version && '앱 버전',
  ].filter(Boolean);
  if (missing.length) lines.push('이벤트에서 미확인 · ' + missing.join(', '));
  return lines.join('\n');
}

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

async function read(url, token, signal, parse = (response) => response.json()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: 'error',
      });
      if (res.ok) return await parse(res);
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

function appVersion(row) {
  const release =
    row.tags.find((tag) => tag?.key === 'release')?.value ?? row.release?.version ?? row.release;
  const version =
    row.contexts?.app?.app_version ??
    (typeof release === 'string' && release.split('@').at(-1).split('+')[0]);
  if (typeof version === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(version)) return version;
}

// 상세 이벤트와 별개로, 동일 이슈와 환경의 한 페이지를 집계한다. 식별자는 이 함수 밖으로 내보내지 않는다.
async function recentStats(url, token, signal, matches, latest, until) {
  const since = until - 86400000;
  const period = { start: new Date(since).toISOString(), end: new Date(until).toISOString() };
  try {
    const { rows, link } = await read(
      url + '&' + new URLSearchParams({ ...period, per_page: '100' }),
      token,
      AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      async (response) => ({ rows: await response.json(), link: response.headers?.get?.('link') }),
    );
    if (!Array.isArray(rows)) throw new Error('evidence');
    const next = link?.split(',').find((part) => /rel="next"/i.test(part));
    const ids = new Set();
    const users = new Set();
    const versions = new Map();
    let partial = rows.length > 100 || (next ? !/results="false"/i.test(next) : rows.length === 100);
    let hourCount = 0,
      missingUsers = 0,
      missingVersions = 0;
    for (const row of rows.slice(0, 100)) {
      const time =
        typeof row?.dateCreated === 'string' &&
        /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.dateCreated)
          ? Date.parse(row.dateCreated)
          : NaN;
      const raw = row?.eventID ?? row?.id;
      const id = typeof raw === 'string' && /^[a-f0-9]{32}$/i.test(raw) ? raw.toLowerCase() : undefined;
      if (!Number.isFinite(time) || time < since || time >= until || !matches(row) || !id || ids.has(id)) {
        partial = true;
        continue;
      }
      ids.add(id);
      if (time >= until - 3600000) hourCount++;
      const user = row.user?.id;
      if (
        (typeof user === 'string' || Number.isSafeInteger(user)) &&
        /^[a-z0-9_:.-]{1,128}$/i.test(String(user))
      )
        users.add(String(user));
      else missingUsers++;
      const version = appVersion(row);
      if (version) versions.set(version, (versions.get(version) ?? 0) + 1);
      else missingVersions++;
    }
    const last = Date.parse(latest.dateCreated);
    if (last >= since && last < until && !ids.has(String(latest.eventID ?? latest.id).toLowerCase()))
      partial = true;
    if (!ids.size && partial) throw new Error('evidence');
    return {
      ...period,
      count: ids.size,
      hourCount,
      userCount: users.size || null,
      missingUsers,
      versions: Array.from(versions, ([version, count]) => ({ version, count })).sort(
        (a, b) => b.count - a.count || a.version.localeCompare(b.version),
      ),
      missingVersions,
      partial,
    };
  } catch (error) {
    if (signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
    return {
      ...period,
      unavailable:
        error.message === 'evidence' ? '동일 환경의 이벤트 목록을 검증하지 못했습니다.' : readFailure(error),
    };
  }
}

// Never let a message or the model supply a project, URL or repository.
export async function sentryEvidence(
  env,
  routes,
  issue,
  card,
  signal,
  { recent = false, incidentWindow = false } = {},
) {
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
  const result = { repo: routes[slug], ...eventDetails(event, tags, card), ...stats(group) };
  if (recent === true) {
    result.stats ??= {};
    const windowAt = (until) =>
      recentStats(
        base + 'events/' + query,
        env.SENTRY_READ_TOKEN,
        signal,
        (row) => matches(row) && String(row.projectID) === String(group.project.id),
        event,
        until,
      );
    const now = Date.now();
    result.stats.recent = await windowAt(now);
    const last = Date.parse(result.details.occurredAt);
    if (
      incidentWindow === true &&
      result.stats.recent.count === 0 &&
      last < now - 86400000 &&
      last >= now - 14 * 86400000
    ) {
      // end는 제외 경계다. API가 초 단위로 잘라도 마지막 이벤트가 포함되도록 다음 초를 사용한다.
      result.stats.incidentWindow = await windowAt(Math.floor(last / 1000) * 1000 + 1000);
    }
  }
  return result;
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

function windowText(recent, incident) {
  const date = incident ? new Date(Date.parse(recent.end) - 1).toISOString() : recent.end;
  const label =
    (incident ? '마지막 발생 포함 직전 24시간' : '같은 환경·이슈 최근 24시간') +
    ' (' +
    kst(date).slice(0, 16) +
    ' KST 기준)';
  if (recent.unavailable) return label + ' 조회 실패 · ' + recent.unavailable;
  if (!recent.count) return label + ' · 조회된 이벤트 0건 (복구 여부 미확인)';
  const users =
    recent.userCount == null
      ? '사용자 수 미확인'
      : '사용자 ID ' +
        recent.userCount +
        '개' +
        (recent.missingUsers ? ' (ID 없는 이벤트 ' + recent.missingUsers + '건)' : '');
  const versions = recent.versions.slice(0, 4).map((v) => v.version + ' ' + v.count + '건');
  const other = recent.versions.slice(4).reduce((total, v) => total + v.count, 0);
  if (other) versions.push('기타 ' + other + '건');
  if (recent.missingVersions) versions.push('미확인 ' + recent.missingVersions + '건');
  return [
    label +
      (recent.partial ? ' 부분 표본 ' : ' 조회분 ') +
      recent.count +
      (incident ? '건 · 이 중 발생 전 1시간 ' : '건 · 이 중 최근 1시간 ') +
      recent.hourCount +
      '건 · ' +
      users,
    '앱 버전별 · ' + versions.join(' · '),
  ].join('\n');
}

export function recentEvidenceText(stats) {
  if (!stats?.recent) return '';
  const current = windowText(stats.recent, false);
  return stats.incidentWindow ? current + '\n' + windowText(stats.incidentWindow, true) : current;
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
  if (totals.recent) lines.push(recentEvidenceText(totals));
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

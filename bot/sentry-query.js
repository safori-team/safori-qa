import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { eventDetails, loginEvidence } from './sentry-details.js';
import { otaEvidence } from './verification.js';

const readFailures = {
  'sentry auth': 'Sentry 토큰 인증에 실패했습니다 (401).',
  'sentry forbidden': 'Sentry 이슈·이벤트 읽기 권한이 없습니다 (403).',
  'sentry missing': 'Sentry에서 해당 이슈 또는 환경의 이벤트를 찾지 못했습니다 (404).',
  'sentry rate': 'Sentry 조회 한도에 도달했습니다 (429).',
  'sentry offline': 'Sentry 연결 또는 응답 시간 문제로 상세 조회를 완료하지 못했습니다.',
  'sentry size': '상세 목록이 2 MiB를 초과했습니다.',
  'unknown repo': 'Sentry 프로젝트와 연결된 허용 저장소를 확인하지 못했습니다.',
  evidence: '이슈·환경·프로젝트·HTTP 상태를 같은 이벤트로 검증하지 못했습니다.',
  inactive: 'Sentry에서 미해결 상태가 아닙니다. 실제 복구 여부는 별도 확인이 필요합니다.',
};
export function readFailure(error) {
  return Object.hasOwn(readFailures, error?.message)
    ? readFailures[error.message]
    : readFailures['sentry offline'];
}

async function read(url, token, signal, parse = (response) => response.json(), attempts = 2) {
  for (let attempt = 0; attempt < attempts; attempt++) {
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
    if (attempt + 1 < attempts) await delay(300, undefined, { signal });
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

function eventId(row) {
  const raw = row?.eventID ?? row?.id;
  return typeof raw === 'string' && /^[a-f0-9]{32}$/i.test(raw) ? raw.toLowerCase() : undefined;
}

function eventTime(row) {
  const date = row?.dateCreated;
  return typeof date === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(date)
    ? Date.parse(date)
    : NaN;
}

function hasMore(link, length, limit) {
  const next = link?.split(',').find((part) => /rel="next"/i.test(part));
  return length > limit || (next ? !/results="false"/i.test(next) : length === limit);
}

// full 응답은 압축 해제 후 크기를 제한한다. 원문은 처리 중에만 메모리에 둔다.
async function detailPage(response) {
  const buffer = Buffer.alloc(2 * 1024 * 1024);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.byteLength > buffer.length) throw new Error('sentry size');
    buffer.set(chunk, size);
    size += chunk.byteLength;
  }
  const rows = JSON.parse(buffer.toString('utf8', 0, size));
  if (!Array.isArray(rows)) throw new Error('evidence');
  return { rows, partial: hasMore(response.headers.get('link'), rows.length, 10) };
}

// 최신 이벤트는 비교 기준으로만 사용한다. 다른 이벤트의 누락 필드를 대신 채우지 않는다.
function compareEvent(row, target) {
  try {
    const tags = {};
    for (const tag of row.tags) {
      if (!['endpoint', 'http_status'].includes(tag?.key)) continue;
      if (!['string', 'number'].includes(typeof tag.value)) return;
      if (Object.hasOwn(tags, tag.key) && tags[tag.key] !== tag.value) return;
      tags[tag.key] = tag.value;
    }
    const { contexts, metadata, title } = row;
    const { details } = eventDetails({ contexts, metadata, title }, tags, {});
    if (details.source === 'api-schema') return;
    const keys = ['method', 'path', 'status', 'code'];
    if (keys.every((key) => details[key])) return keys.every((key) => details[key] === target[key]);
  } catch {
    // 상충하는 근거는 일치·불일치 어느 쪽에도 포함하지 않는다.
  }
}

async function matchPage(url, token, signal, matches, period, ids, target) {
  try {
    const page = await read(
      url + '&' + new URLSearchParams({ ...period, per_page: '10', full: 'true' }),
      token,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      detailPage,
      1,
    );
    const results = new Map();
    let partial = page.partial;
    for (const row of page.rows.slice(0, 10)) {
      const id = eventId(row);
      if (!ids.has(id)) {
        partial = true;
        continue;
      }
      // 일부 상세 응답은 projectID를 생략한다. 프로젝트를 확인한 목록과 ID·시각으로 대조한다.
      if (results.has(id) || !matches(row, true) || ids.get(id) !== eventTime(row)) {
        partial = true;
        results.set(id, undefined);
        continue;
      }
      results.set(id, compareEvent(row, target));
    }
    const values = [...results.values()];
    const matched = values.filter((v) => v === true).length;
    const mismatched = values.filter((v) => v === false).length;
    const unknown = ids.size - matched - mismatched;
    const { method, path, status, code } = target;
    return { method, path, status, code, matched, mismatched, unknown, partial: partial || unknown > 0 };
  } catch (error) {
    if (signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
    return { unavailable: readFailure(error) };
  }
}

// 동일 이슈와 환경의 한 페이지를 집계한다. 식별자는 반환하지 않는다.
async function recentStats(url, token, signal, matches, latest, until, target) {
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
    const ids = new Map();
    const users = new Set();
    const versions = new Map();
    let partial = hasMore(link, rows.length, 100);
    let hourCount = 0,
      missingUsers = 0,
      missingVersions = 0;
    for (const row of rows.slice(0, 100)) {
      const time = eventTime(row);
      const id = eventId(row);
      if (!Number.isFinite(time) || time < since || time >= until || !matches(row) || !id || ids.has(id)) {
        partial = true;
        continue;
      }
      ids.set(id, time);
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
    // Sentry 상세에는 소수 초가 있지만 같은 ID의 목록 시각은 초 단위로 잘릴 수 있다.
    const listed = ids.get(eventId(latest));
    const aligned = listed === last || listed === Math.floor(last / 1000) * 1000;
    if (last >= since && last < until && !aligned) partial = true;
    if (!ids.size && partial) throw new Error('evidence');
    const extra = {};
    if (target && ids.size) {
      extra.eventMatches =
        partial || ids.size > 10
          ? { skipped: partial ? '이슈 목록이 부분 표본입니다.' : '이슈 목록이 10건을 초과했습니다.' }
          : await matchPage(url, token, signal, matches, period, ids, target);
    }
    return {
      ...period,
      ...extra,
      count: ids.size,
      hourCount,
      ...(aligned &&
        last - 600000 >= since && {
          tenMinuteCount: [...ids.values()].filter((t) => t > last - 600000 && t <= last).length,
        }),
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
  { recent = false, incidentWindow = false, matchEvents = false } = {},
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
  Object.assign(result, triageMetadata(event, tags, card));
  const loginProof = loginEvidence(event, result.details);
  if (loginProof) result.loginProof = loginProof;
  if (result.repo === 'safori-team/SAFORI-Front' && signInRejection(result.details)) {
    const ota = otaEvidence(event, card, result.details);
    if (ota) result.loginProof = { ...loginProof, ota };
  }
  if (recent === true) {
    result.stats ??= {};
    const windowAt = (until) =>
      recentStats(
        base + 'events/' + query,
        env.SENTRY_READ_TOKEN,
        signal,
        (row, detail = false) =>
          matches(row) &&
          ((detail && row.projectID == null) || String(row.projectID) === String(group.project.id)),
        event,
        until,
        matchEvents === true && signInRejection(result.details) ? result.details : undefined,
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

function matchText(result, count) {
  if (!result) return '';
  if (result.skipped) return 'API·코드 일치 건수 미집계 · ' + result.skipped;
  if (result.unavailable) return 'API·코드 일치 건수 조회 실패 · ' + result.unavailable;
  return [
    result.method + ' ' + result.path + ' · HTTP ' + result.status + ' · 코드 ' + result.code,
    '이슈 ' +
      count +
      '건 중 ' +
      (result.unknown === count ? '일치 여부 미확인' : '일치 ' + result.matched + '건'),
    result.mismatched && '불일치 ' + result.mismatched + '건',
    result.unknown && result.unknown !== count && '미확인 ' + result.unknown + '건',
    result.partial && '부분 표본',
  ]
    .filter(Boolean)
    .join(' · ');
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
    matchText(recent.eventMatches, recent.count),
  ]
    .filter(Boolean)
    .join('\n');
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

export function triageMetadata(event, tags, card) {
  const result = {};
  const otaContext = event.contexts?.ota_updates;
  if (event.level === 'fatal' || tags.level === 'fatal') result.triage = { fatal: true };
  if (
    otaContext?.channel === card.environment &&
    otaContext.is_embedded_launch === false &&
    !otaContext.is_emergency_launch &&
    typeof otaContext.update_id === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(otaContext.update_id)
  ) {
    const published = eventTime({ dateCreated: otaContext.created_at });
    result.triage = {
      ...result.triage,
      update: createHash('sha256').update(otaContext.update_id.toLowerCase()).digest('hex'),
      ...(Number.isFinite(published) && { publishedAt: new Date(published).toISOString() }),
    };
  }
  return result;
}

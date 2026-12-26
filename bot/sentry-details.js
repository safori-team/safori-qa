import { scrub } from './policy.js';

// SAFORI API의 정적 구간만 남긴다. 사용자명, 경로 ID, 쿼리와 호스트는 버린다.
const segments = new Set(
  (
    'api auth sign-in sign-up sign-out reissue login logout password reset users user me device-tokens ' +
    'questions random voices analyzing bubble diaries monthly weekly current recent presigned-url chatbot ' +
    'mind-diary-offer sessions playback-url history messages reframing voice-reframing care caregivers ' +
    'patients stats records diary chat profile notifications emergency contacts settings search ' +
    'admin care-recipients dev managers operator organizations tts mind-diary check-login-id guardians ' +
    'journal-form journals lookup analysis status report accept decline extend feedback manager'
  ).split(' '),
);

function route(value) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const path = value.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/]+/i, '');
  if (!/^\/(?!\/)/.test(path)) return;
  const parts = path.split('/').filter(Boolean);
  if (!parts.length || parts.length > 14) return;
  return '/' + parts.map((s) => (segments.has(s) || /^v\d{1,2}$/.test(s) ? s : ':id')).join('/');
}

function scalar(value, pattern) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  if (pattern.test(String(value))) return String(value);
}

function methodOf(value) {
  return scalar(value, /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/i)?.toUpperCase();
}

function isoTime(value) {
  if (!scalar(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function consistent(...values) {
  const unique = new Set(values.filter((v) => v != null).map(String));
  if (unique.size > 1) throw new Error('evidence');
  return unique.values().next().value;
}

// 앱이 직접 생성한 API 오류 제목과 표준 Axios 오류의 확정된 필드만 추출한다.
function apiTitle(values) {
  for (const text of values) {
    if (typeof text !== 'string' || text.length > 2200) continue;
    const api = /^(?:Error:\s*)?\[API\]\s+(\w+)\s+(\S+)\s+→\s+([45]\d\d|Network Error)$/i.exec(text);
    if (api) return { method: methodOf(api[1]), path: route(api[2]), status: scalar(api[3], /^[45]\d\d$/) };
    const axios = /^(?:AxiosError:\s*)?Request failed with status code ([45]\d\d)$/i.exec(text);
    if (axios) return { status: axios[1] };
  }
  return {};
}

// 같은 시간대에 다른 API도 실패할 수 있으므로 후보를 확정 경로나 로그인 판정에 쓰지 않는다.
function httpCandidates(entries, status, occurredAt) {
  if (!status) return [];
  const crumbs = list(entries.find((v) => v?.type === 'breadcrumbs')?.data?.values);
  const candidates = [];
  for (const crumb of crumbs.slice(-100).reverse()) {
    const data = crumb?.data;
    if (crumb?.type !== 'http' && !['xhr', 'fetch', 'http'].includes(crumb?.category)) continue;
    if (scalar(data?.status_code ?? data?.statusCode, /^[45]\d\d$/) !== status) continue;
    const at = isoTime(crumb.timestamp);
    if (occurredAt && at) {
      const age = Date.parse(occurredAt) - Date.parse(at);
      if (age < 0 || age > 60000) continue;
    }
    const method = methodOf(data.method);
    const path = route(data.url);
    if (!method || !path || !path.split('/').some((segment) => segments.has(segment))) continue;
    if (candidates.some((v) => v.method === method && v.path === path)) continue;
    candidates.push({ method, path, status });
    if (candidates.length === 3) break;
  }
  return candidates;
}

function appStack(exceptions) {
  return exceptions
    .flatMap((v) => list(v?.stacktrace?.frames))
    .filter((f) => f?.inApp === true && typeof f.filename === 'string')
    .map((f) => ({
      file: f.filename.split(/[?#]/, 1)[0].split('/').at(-1),
      line: Number.isSafeInteger(f.lineNo) && f.lineNo > 0 ? f.lineNo : undefined,
    }))
    .filter(
      ({ file }) =>
        /^[a-zA-Z_][\w.-]{0,99}\.(?:[tj]sx?|java)$/.test(file) &&
        !/\d{7}|[a-f\d]{8}-[a-f\d]{4}-/i.test(file) &&
        scrub(file) === file,
    )
    .slice(-4);
}

// 로그인 요청의 기록 유무만 남긴다. 마스킹된 입력값도 원문을 읽거나 복사하지 않는다.
export function loginEvidence(event, details) {
  if (details?.method !== 'POST' || details.path !== '/v1/api/auth/sign-in' || details.status !== '400')
    return;
  const api = event?.contexts?.api;
  const proof = {};
  const body = api?.requestBody;
  if (body && typeof body === 'object' && !Array.isArray(body))
    proof.bothFields = Object.hasOwn(body, 'username') && Object.hasOwn(body, 'password');
  // 절대 URL이 baseURL을 덮어쓸 수 있다. 두 값의 출처가 다르면 호스트를 추정하지 않는다.
  const target = api?.url;
  if (
    typeof target === 'string' &&
    target.length <= 2048 &&
    !/[\s\\]/u.test(target) &&
    typeof api.baseURL === 'string' &&
    /^https:\/\/alpha-api\.safori\.cloud\/?$/i.test(api.baseURL)
  ) {
    if (/^\[filtered\]$/i.test(target)) proof.alphaBase = true;
    else
      try {
        const url = new URL(target, api.baseURL);
        if (
          !url.username &&
          !url.password &&
          url.origin === 'https://alpha-api.safori.cloud' &&
          url.pathname === details.path
        )
          proof.alpha = true;
      } catch {
        /* 주소가 모호하면 확인된 사실에서 제외한다. */
      }
  }
  if (event?.release?.commitCount === 0 && !event.release.lastCommit && event.release.deployCount === 0)
    proof.noReleaseLink = true;
  return Object.keys(proof).length ? proof : undefined;
}

export function eventDetails(event, tags, card) {
  const api = event.contexts?.api ?? {};
  const app = event.contexts?.app ?? {};
  const entries = list(event.entries);
  const exceptions = list(entries.find((v) => v?.type === 'exception')?.data?.values);
  const title = apiTitle([api.title, event.metadata?.value, event.title, ...exceptions.map((v) => v?.value)]);
  const endpoint = typeof tags.endpoint === 'string' && /^(\w+)\s+(\S+)$/u.exec(tags.endpoint);
  const method = consistent(methodOf(endpoint?.[1]), methodOf(api.method));
  const path = consistent(route(endpoint?.[2]), route(api.url));
  const code = consistent(scalar(api.responseCode, /^\d{3,6}$/), scalar(api.responseBody?.code, /^\d{3,6}$/));
  const responseStatus = scalar(event.contexts?.response?.status_code, /^[45]\d\d$/);
  const reported = consistent(tags.http_status, api.status, title.status, responseStatus);
  consistent(card.status, reported);
  const status = scalar(reported, /^[45]\d\d$/);
  consistent(method, title.method);
  consistent(path, title.path);
  const stack = appStack(exceptions);
  const release = typeof event.release === 'string' ? event.release : event.release?.version;
  const parts = [tags.release, release]
    .find((v) => typeof v === 'string')
    ?.split('@')
    .at(-1)
    .split('+');
  const details = {
    method,
    path,
    code,
    status,
    version: scalar(app.app_version ?? parts?.[0], /^\d{1,4}(?:\.\d{1,4}){1,3}$/),
    build: scalar(app.app_build ?? tags.dist ?? event.dist ?? parts?.[1], /^\d{1,8}$/),
    stack,
  };
  const occurredAt = isoTime(event.dateCreated);
  if (occurredAt) details.occurredAt = occurredAt;
  if (Number.isFinite(api.durationMs) && api.durationMs >= 0 && api.durationMs < 86400000)
    details.durationMs = Math.round(api.durationMs);
  if (typeof api.responseSchemaValid === 'boolean') details.responseSchemaValid = api.responseSchemaValid;

  const schema = event.contexts?.schema;
  const request = entries.find((v) => v?.type === 'request')?.data ?? event.request;
  const alternatives = [
    ['api-title', title.method, title.path],
    [
      'api-schema',
      methodOf(schema?.method ?? tags.method),
      route(schema?.url ?? (tags.type === 'api_schema' ? tags.url : undefined)),
    ],
    ['request', methodOf(request?.method), route(request?.url)],
  ];
  for (const [source, verb, url] of alternatives) {
    if (details.method && details.path) break;
    if (!verb || !url || (method && method !== verb) || (path && path !== url)) continue;
    details.method = verb;
    details.path = url;
    details.source = source;
  }
  if (!details.method || !details.path) {
    const candidates = httpCandidates(entries, status ?? scalar(card.status, /^[45]\d\d$/), occurredAt);
    if (candidates.length) details.httpCandidates = candidates;
  }
  const login = details.method === 'POST' && !!details.path?.endsWith('/auth/sign-in');
  return {
    login,
    mismatch: login && status === '400' && code === '4053',
    locations: stack.map((f) => f.file),
    details,
  };
}

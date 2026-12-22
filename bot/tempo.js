import { grafanaOrigin } from './monitoring.js';

// 사용자의 문장은 기간 선택에만 사용하고 서비스와 환경, 집계식은 서버가 고정한다
const day = 1440;
const labels = ['span.http.response.status_code', 'span.http.status_code'];
const format = (n) => n.toLocaleString('ko-KR');
const period = (minutes) => (minutes % 60 === 0 ? minutes / 60 + '시간' : minutes + '분');
export const normalizeHttpTerms = (text) =>
  text.replace(/(?:HTTP|응답|상태|오류|에러)\s*코드/giu, 'HTTP 상태');

export function httpRequest(text) {
  const phrase = normalizeHttpTerms(text).replace(/https?:\/\/\S+/giu, '');
  if (
    /어떤\s*뜻|무슨\s*뜻|무슨\s*의미|사용법|조회\s*방법|하지\s*마|하지\s*말|조회\s*금지/iu.test(phrase) ||
    (/(?:뭐야|무엇인?가요|설명해)/u.test(phrase) && !/최근|지난|건수|비율|오류율|에러율/u.test(phrase))
  )
    return false;
  if (
    /(?:cloud\s*flare|클라우드\s*플레어|\bcf\b|sentry|[센샌]트리)/iu.test(phrase) &&
    !/grafana|그라파나|tempo|템포/iu.test(phrase)
  )
    return false;
  const metric =
    /\bhttp\b|\b[1-5]xx\b|오류율|에러율|서버\s*오류|응답\s*상태|\btempo\b|템포/iu.test(phrase) ||
    /(?<![#\d])\b[1-5]\d\d\b\s*(?:에러|오류|응답|몇\s*건|건수|비율|발생)/iu.test(phrase);
  const lookup =
    /건수|몇\s*건|몇\s*개|얼마|비율|퍼센트|오류율|에러율|집계|분포|횟수|통계|실제|최근|지난|확인|조회|분석|발생|있[나어]|알려|보여|요약|status|count|rate|[?？]/iu.test(
      phrase,
    );
  return metric && lookup;
}

export function httpMinutes(text) {
  if (/어제|오늘|이틀|일주일|이번\s*주|지난\s*주|\d+\s*(?:주|개월|초)|\d{4}-\d{2}-\d{2}/u.test(text))
    return 0;
  const [match, extra] = text.matchAll(
    /(-?\d+(?:\.\d+)?)\s*(시간|분(?!석)|일|h(?:ours?)?\b|min(?:utes?)?\b|days?\b)/giu,
  );
  if (extra) return 0;
  if (!match) return day;
  const minutes = Number(match[1]) * (/^분|^min/i.test(match[2]) ? 1 : /^일|^d/i.test(match[2]) ? day : 60);
  return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= day ? minutes : 0;
}

function status(series) {
  const codes = new Set();
  for (const label of series.labels ?? []) {
    if (!labels.includes(label?.key)) continue;
    const code = String(label.value?.intValue ?? label.value?.stringValue ?? '');
    if (/^[1-5]\d\d$/.test(code)) codes.add(code);
  }
  return codes.size === 1 ? [...codes][0] : null;
}

export function httpSummary(body, environment, minutes, end) {
  const jobs = body?.metrics?.totalJobs;
  const finished = body?.metrics?.completedJobs;
  if (!body || (!Array.isArray(body.series) && !(body.series == null && body.metrics)))
    throw new Error('format');
  const partial =
    !Number.isSafeInteger(jobs) ||
    jobs < 0 ||
    finished !== jobs ||
    !!body.message ||
    (body.status && !['COMPLETE', 'QUERY_COMPLETE', 'ok', 'success'].includes(body.status));
  const counts = new Map();
  let known = 0,
    unknown = 0,
    errors = 0;
  for (const series of body.series ?? []) {
    const code = status(series);
    for (const sample of series.samples) {
      // Tempo는 0건인 구간에 시각만 보내고 값은 생략한다
      const n = sample.value === undefined && sample.timestampMs != null ? 0 : sample.value;
      if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(known + unknown + n))
        throw new Error('format');
      if (!n) continue;
      if (!code) {
        unknown += n;
        continue;
      }
      known += n;
      if (code.startsWith('5')) errors += n;
      counts.set(code, (counts.get(code) ?? 0) + n);
    }
  }
  const clock = new Date((end + 9 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    'Grafana Tempo · ' + environment + ' · 최근 ' + period(minutes) + ' · ' + clock + ' KST 기준',
  ];
  if (partial) lines.push('조회가 일부만 완료되어 확인된 건수만 표시합니다');
  if (known) {
    const rate = (100 * errors) / known;
    const percent = errors && rate < 0.01 ? '0.01% 미만' : rate.toFixed(2) + '%';
    lines.push(
      'HTTP 상태 확인 ' +
        format(known) +
        '건 · 5xx ' +
        format(errors) +
        '건' +
        (!partial ? ' (' + percent + ')' : ''),
    );
    const codes = [...counts].sort(([a], [b]) => a.localeCompare(b));
    for (let i = 0; i < codes.length; i += 20)
      lines.push(
        codes
          .slice(i, i + 20)
          .map(([code, n]) => code + ' ' + format(n) + '건')
          .join(' · '),
      );
  } else if (!unknown) lines.push('조회 범위에 수집된 서버 요청이 없습니다');
  if (unknown) lines.push('HTTP 상태 미확인 ' + format(unknown) + '건 제외');
  if (partial || !known) lines.push('5xx 비율을 계산할 수 없습니다');
  lines.push('수집된 서버 요청 기준이며 전체 트래픽과 다를 수 있습니다');
  return lines.join('\n');
}

export function httpMetricsReader(env) {
  const service = env.MONITOR_SERVICE;
  const environment = env.ALERT_ENV;
  const name = /^[\w.-]{1,100}$/;
  const signalError = 'Grafana Tempo 조회에는 등록된 서비스와 환경, 읽기 토큰이 필요합니다';
  if (
    !env.GRAFANA_READ_TOKEN ||
    !env.GRAFANA_URL ||
    !service ||
    !environment ||
    !env.ALERT_ENVIRONMENTS?.split(',').includes(environment) ||
    !name.test(service) ||
    !name.test(environment)
  )
    return async () => signalError;
  const origin = grafanaOrigin(env);
  const scope =
    'resource.service.name=' +
    JSON.stringify(service) +
    ' && (resource.deployment.environment=' +
    JSON.stringify(environment) +
    ' || resource.deployment.environment.name=' +
    JSON.stringify(environment) +
    ') && span:kind=server';
  const expression = '{ ' + scope + ' } | count_over_time() by (' + labels.join(',') + ')';
  async function read(url, signal) {
    const result = await fetch(url, {
      headers: { authorization: 'Bearer ' + env.GRAFANA_READ_TOKEN, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]),
    });
    if (!result.ok) throw new Error('HTTP ' + result.status);
    return result.json();
  }
  let last;
  return async (signal, minutes = day) => {
    signal.throwIfAborted();
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > day)
      return '현재 시각 기준 1분에서 24시간 사이의 기간을 지정해 주세요\n예를 들어 “최근 1시간 HTTP 오류율 확인해 줘”로 요청할 수 있습니다';
    if (last?.minutes === minutes && Date.now() < last.until) return last.text;
    try {
      const rows = await read(origin + '/api/datasources', signal);
      const allowed = rows.filter(
        (d) =>
          d?.type === 'tempo' &&
          typeof d.uid === 'string' &&
          /^[\w-]+$/.test(d.uid) &&
          (!env.TEMPO_UID || d.uid === env.TEMPO_UID),
      );
      if (allowed.length !== 1) return 'Grafana에서 조회할 Tempo 데이터 소스를 하나로 지정해 주세요';
      const url = new URL(
        origin + '/api/datasources/proxy/uid/' + allowed[0].uid + '/api/metrics/query_range',
      );
      const end = Math.floor(Date.now() / 1000);
      const step = [60, 15, 5, 1].find((n) => minutes % n === 0 && minutes >= n * 4) ?? 1;
      url.search = new URLSearchParams({
        q: expression,
        start: String(end - minutes * 60),
        end: String(end),
        step: step * 60 + 's',
        exemplars: '0',
      });
      const body = await read(url, signal);
      const text = httpSummary(body, environment, minutes, end);
      last = { minutes, until: Date.now() + 60000, text };
      return text;
    } catch (error) {
      signal.throwIfAborted();
      if (/^HTTP (401|403)$/.test(error.message))
        return 'Grafana 데이터 소스 조회 권한과 Tempo 쿼리 권한을 확인해 주세요 (' + error.message + ')';
      if (/^HTTP \d{3}$/.test(error.message)) return 'Grafana Tempo 조회 실패 (' + error.message + ')';
      if (error.name === 'TimeoutError') return 'Grafana Tempo 응답 시간 초과';
      return 'Grafana Tempo 연결이나 집계 응답을 확인해 주세요';
    }
  };
}

import { normalize } from './alerts.js';

async function read(url, token, signal) {
  const timeout = AbortSignal.timeout(10000);
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('format');
  return rows;
}

// Poll from inside the network. Only mapped routes, environments and sanitized labels leave this process.
export function grafanaAlert(item, env) {
  if (!item.fingerprint || !item.startsAt || item.status?.state !== 'active') return;
  const l = item.labels ?? {};
  const labels = {
    ...l,
    env: l.env ?? l.environment ?? l.asserts_env,
    route: l.route ?? l.endpoint ?? l.asserts_request_context,
    severity: l.severity ?? (l.asserts_severity === 'critical' ? 'P1' : 'P2'),
  };
  if (!l.route && !l.endpoint && (!env.MONITOR_SERVICE || l.service !== env.MONITOR_SERVICE)) return;
  return normalize('grafana', { alerts: [{ ...item, labels }] }, env)[0];
}

export function grafanaOrigin(env) {
  const host = new URL(env.GRAFANA_URL);
  if (
    host.protocol !== 'https:' ||
    host.username ||
    host.password ||
    host.port ||
    !/^[-a-z0-9]+\.grafana\.net$/.test(host.hostname)
  )
    throw new Error('Grafana Cloud URL');
  return host.origin;
}

function activeAlerts(env) {
  const url =
    grafanaOrigin(env) + '/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false';
  return async (signal) => {
    const rows = await read(url, env.GRAFANA_READ_TOKEN, signal);
    return rows.map((item) => grafanaAlert(item, env)).filter(Boolean);
  };
}

function sentryEvents(env) {
  const org = encodeURIComponent(env.SENTRY_ORG);
  const project = encodeURIComponent(env.SENTRY_PROJECT);
  const url = new URL('https://sentry.io/api/0/projects/' + org + '/' + project + '/events/');
  url.searchParams.set('statsPeriod', '5m');
  url.searchParams.set('per_page', '100');
  for (const value of env.ALERT_ENVIRONMENTS.split(',')) url.searchParams.append('environment', value);
  const environments = new Set(env.ALERT_ENVIRONMENTS.split(','));
  return async (signal, statuses = []) => {
    const rows = await read(url, env.SENTRY_READ_TOKEN, signal);
    const routes = statuses.length && JSON.parse(env.ALERT_ROUTES);
    const events = new Map();
    for (const row of rows.slice(0, 100)) {
      if (!row?.eventID || !Array.isArray(row.tags) || events.has(row.eventID)) continue;
      const tags = Object.fromEntries(
        row.tags.filter((t) => t && typeof t.key === 'string').map((t) => [t.key, t.value]),
      );
      // 명시한 상태 집계는 수동 조회 전용이다. 자동 장애 판정으로 전달하지 않는다.
      if (statuses.length) {
        const endpoint = tags.route ?? tags.endpoint;
        const status = String(tags.http_status ?? '');
        if (!/^[1-5]\d\d$/.test(status) || !statuses.some((code) => matchesStatus(status, code))) continue;
        if (
          !environments.has(tags.env ?? tags.environment) ||
          (tags.environment && !environments.has(tags.environment)) ||
          typeof endpoint !== 'string' ||
          !Object.hasOwn(routes, endpoint) ||
          !routes[endpoint]
        )
          continue;
        events.set(row.eventID, { status, route: routeName(routes[endpoint]) });
        continue;
      }
      const event = { event_id: row.eventID, tags, contexts: { trace: row.contexts?.trace } };
      const [alert] = normalize('sentry', { data: { event } }, env);
      if (alert) events.set(row.eventID, { alert, network: tags.http_status === 'network_error' });
    }
    return [...events.values()];
  };
}

// URL, PR 번호, 시간과 개수는 응답 코드로 해석하지 않는다.
export function sentryStatuses(text) {
  const clean = text.replace(/https?:\/\/\S+|(?:\b[pm]r\s*#?\s*|#)\d+/giu, '');
  const codes =
    clean.match(
      /(?<![\w.])[1-5](?:\d\d|xx)(?![\w]|\.\d|\s*(?:분(?!석)|시간|일|건(?!수)|개|회|번\s*PR))/giu,
    ) ?? [];
  return [...new Set(codes.map((code) => code.toLowerCase()))];
}

function matchesStatus(status, code) {
  return code.endsWith('xx') ? status[0] === code[0] : status === code;
}

function statusSummary(rows, statuses) {
  const counts = new Map();
  for (const { status, route } of rows) {
    const key = 'HTTP ' + status + ' · ' + route;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const summary = statuses
    .map((code) => 'HTTP ' + code + ' ' + rows.filter((row) => matchesStatus(row.status, code)).length + '건')
    .join(', ');
  return [
    summary,
    ...rankedLines(counts, ([, a], [, b]) => b - a),
    '등록된 환경·경로의 고유 이벤트 기준이며 전체 요청 수와 다를 수 있습니다',
  ].join('\n');
}

const services = {
  grafana: /\bgrafana\b|그라파나/iu,
  sentry: /\bsentry\b|[센샌]트리/iu,
};

// 제외한 서비스는 즉시 조회와 모델의 후속 조회에서 똑같이 제외한다
export function monitoringScope(text) {
  const requested = [],
    excluded = [];
  for (const [name, pattern] of Object.entries(services)) {
    const match = pattern.exec(text);
    if (!match) continue;
    const rest = text.slice(match.index + match[0].length);
    if (
      /^(?:[는은를을도]|에서)?\s*(?:없이|제외|빼고|말고|(?:조회|접근|확인|사용|호출|연결|분석)?\s*(?:금지|하지\s*(?:마|말)|하지\s*않))/u.test(
        rest,
      )
    )
      excluded.push(name);
    else requested.push(name);
  }
  if (
    /외부\s*(?:조회|접근|호출)\s*(?:없|금지|하지\s*(?:마|말))|(?:조회|접근|확인|사용|호출|연결)하지\s*(?:마|말)/u.test(
      text,
    ) &&
    !excluded.length
  )
    return { requested: [], excluded: Object.keys(services) };
  return { requested, excluded };
}

export function monitoringTargets(text) {
  const { requested: targets } = monitoringScope(text);
  if (!targets.length) return [];
  if (
    /변경|삭제|수정|추가|등록|생성|배포(?!\s*(?:이?후|이?전|이래))|재시작|설정해|구현|코드|파일|방법|사용법|하지\s*마|하지\s*말|지\s*말고|금지|\b(?:pr|add|update|delete|create|remove)\b/iu.test(
      text,
    )
  )
    return [];
  const lookup =
    /건수|몇\s*[건개]|통계|집계|분포|횟수|발생|분석|상태|확인|점검|조회|접근|접속|연결|권한|볼\s*수|알[림람려]|요약|이상|장애|에러|오류|어때|봐\s*줘|보여|분류|로그|이슈|analy[sz]e|alerts?|check|access|status|errors?|issues?|[?？]/iu;
  return lookup.test(text) ? targets : [];
}

function routeName(route) {
  return typeof route === 'string' && /^[\w가-힣./ -]{1,80}$/u.test(route) ? route : '기타';
}

// 두 서비스 결과를 한 메시지에 보내도록 각 목록은 항목 단위로 길이를 제한한다
function rankedLines(counts, compare) {
  const ranked = [...counts].sort(compare);
  const lines = [];
  let remaining = 800;
  for (const [key, count] of ranked.slice(0, 10)) {
    const line = key + ' · ' + count + '건';
    if (line.length > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  if (ranked.length > lines.length) lines.push('외 ' + (ranked.length - lines.length) + '개 항목');
  return lines;
}

function queryFailure(service, error, signal) {
  if (signal?.aborted) throw error;
  if (/^HTTP (401|403)$/.test(error.message)) {
    const scope = service === 'Sentry' ? '프로젝트 읽기 권한' : '알림 읽기 권한';
    return service + ' 인증 또는 ' + scope + '을 확인해 주세요 (' + error.message + ')';
  }
  if (/^HTTP \d{3}$/.test(error.message)) return service + ' 조회 실패 (' + error.message + ')';
  if (error.name === 'TimeoutError') return service + ' 응답 시간 초과 (10초)';
  return service + '에 연결하지 못했거나 응답을 읽을 수 없습니다';
}

// 수동 조회는 자동 장애 처리와 같은 필터만 사용하고 장애 생성이나 복구 처리는 하지 않는다
export function grafanaReader(env) {
  if (!env.GRAFANA_READ_TOKEN || !env.GRAFANA_URL)
    return async () => 'Grafana 조회에 필요한 GRAFANA_URL과 GRAFANA_READ_TOKEN 설정을 확인해 주세요';
  if (!env.ALERT_ROUTES || !env.ALERT_ENVIRONMENTS)
    return async () => 'Grafana 조회 대상 환경과 경로를 설정해 주세요';
  const alerts = activeAlerts(env);
  return async (signal) => {
    try {
      const rows = await alerts(signal);
      if (!rows.length)
        return 'Grafana 조회 성공 · 등록된 환경과 경로에 활성 알림이 없습니다\n알림이 없다는 사실만으로 복구 여부를 판단할 수 없습니다';
      const counts = new Map();
      for (const { route, level } of rows) {
        const key = level + ' · ' + routeName(route);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const p1 = rows.filter((row) => row.level === 'P1').length;
      return [
        `Grafana 조회 성공 · 활성 알림 ${rows.length}건 (P1 ${p1}건, P2 ${rows.length - p1}건)`,
        ...rankedLines(counts, ([a, n], [b, m]) => a.slice(0, 2).localeCompare(b.slice(0, 2)) || m - n),
        p1
          ? 'P1 경로의 오류율과 최근 배포를 먼저 확인해 주세요'
          : '알림이 집중된 경로의 지연 시간과 오류율을 확인해 주세요',
      ].join('\n');
    } catch (error) {
      return queryFailure('Grafana', error, signal);
    }
  };
}

export function sentryReader(env, store) {
  if (!env.SENTRY_READ_TOKEN) {
    const missing = 'Sentry API 직접 조회에는 서버의 SENTRY_READ_TOKEN 설정이 필요합니다';
    if (!env.SENTRY_SECRET || !store) return async () => missing;
    if (!env.ALERT_PORT) return async () => 'Sentry 웹훅 수신이 꺼져 있습니다\n' + missing;
    // 수신 설정만으로는 웹훅 도착 여부를 알 수 없으므로 봇에 남은 기록만 집계한다
    return async (_signal, statuses = []) => {
      if (statuses.length)
        return '웹훅 수신 기록으로는 요청한 HTTP 상태별 건수를 확인할 수 없습니다\n' + missing;
      const since = Date.now() - 86400000;
      const count = store.sentryCount(since);
      const cards =
        env.DISCORD_SENTRY_CHANNELS && store.discordSentryCount ? store.discordSentryCount(since) : null;
      return [
        ...(cards === null ? [] : ['Discord Sentry · 최근 24시간 동안 접수한 알림 ' + cards + '건']),
        `Sentry 웹훅 · 최근 24시간 동안 봇에 기록된 알림 ${count}건`,
        count
          ? '환경과 경로 필터를 통과한 HTTP 5xx 및 네트워크 오류 알림 기준입니다'
          : '기록이 없어 실제 오류 여부는 알 수 없습니다\n웹훅 전달 내역과 수신 조건을 확인해 주세요',
        missing,
      ].join('\n');
    };
  }
  if (!env.SENTRY_ORG || !env.SENTRY_PROJECT)
    return async () => 'Sentry 조회 대상 SENTRY_ORG와 SENTRY_PROJECT 설정을 확인해 주세요';
  if (!env.ALERT_ROUTES || !env.ALERT_ENVIRONMENTS)
    return async () => 'Sentry 조회 대상 환경과 경로를 설정해 주세요';
  const events = sentryEvents(env);
  return async (signal, statuses = []) => {
    try {
      const rows = await events(signal, statuses);
      const scope = 'Sentry 조회 성공 · 최근 5분의 오류 이벤트 최대 100건 기준';
      if (statuses.length) return scope + '\n' + statusSummary(rows, statuses);
      if (!rows.length) return scope + '\n등록된 환경과 경로에 HTTP 5xx 또는 네트워크 오류가 없습니다';
      const counts = new Map();
      let networkErrors = 0;
      for (const { alert, network } of rows) {
        if (network) networkErrors++;
        const key = (network ? '네트워크' : 'HTTP 5xx') + ' · ' + routeName(alert.route);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [
        scope,
        `HTTP 5xx ${rows.length - networkErrors}건, 네트워크 오류 ${networkErrors}건`,
        ...rankedLines(counts, ([, a], [, b]) => b - a),
      ].join('\n');
    } catch (error) {
      return queryFailure('Sentry', error, signal);
    }
  };
}

export function monitoring(env, receive) {
  const sources = [];
  if (env.SENTRY_READ_TOKEN) {
    const events = env.SENTRY_ORG && env.SENTRY_PROJECT && sentryEvents(env);
    sources.push([
      'sentry',
      async () => {
        if (!events) throw new Error('Sentry configuration');
        for (const { alert } of await events()) await receive(alert);
      },
    ]);
  }
  if (env.GRAFANA_READ_TOKEN) {
    const alerts = activeAlerts(env);
    sources.push([
      'grafana',
      async () => {
        for (const alert of await alerts()) await receive(alert);
        // Active-only results can disappear due to silencing. Never infer recovery from an absent alert.
      },
    ]);
  }
  let running = false;
  return async function poll() {
    if (running) return;
    running = true;
    try {
      return await Promise.all(
        sources.map(async ([source, check]) => {
          try {
            await check();
            return { source, ok: true };
          } catch (error) {
            return {
              source,
              ok: false,
              reason: /^HTTP \d{3}$/.test(error.message) ? error.message : 'unavailable',
            };
          }
        }),
      );
    } finally {
      running = false;
    }
  };
}

export async function configureLoki(env) {
  if (!env.GRAFANA_READ_TOKEN || env.LOKI_URL) return;
  const origin = grafanaOrigin(env);
  const rows = await read(origin + '/api/datasources', env.GRAFANA_READ_TOKEN);
  const candidates = rows.filter(
    (d) => d.type === 'loki' && /^[\w-]+$/.test(d.uid) && (!env.LOKI_UID || env.LOKI_UID === d.uid),
  );
  if (candidates.length !== 1) throw new Error('specify LOKI_UID');
  env.LOKI_URL = origin + '/api/datasources/proxy/uid/' + candidates[0].uid + '/loki/api/v1/query_range';
  env.LOKI_AUTH = 'Bearer ' + env.GRAFANA_READ_TOKEN;
}

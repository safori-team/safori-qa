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

function grafanaOrigin(env) {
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

export function isGrafanaCheck(text) {
  return (
    /(?:\bgrafana\b|그라파나)/iu.test(text) &&
    /분석|상태|확인|점검|조회|알[림람려]|요약|이상|장애|에러|오류|어때|봐\s*줘|보여|분류|analy[sz]e|alerts?|check|status|[?？]/iu.test(
      text,
    ) &&
    !/변경|삭제|수정|추가|등록|생성|배포|재시작|설정해|구현|코드|파일|\b(?:pr|add|update|delete|create|remove)\b/iu.test(
      text,
    )
  );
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
        return 'Grafana · 등록된 환경과 경로에 활성 알림이 없습니다\n알림이 없다는 사실만으로 복구 여부를 판단할 수 없습니다';
      const counts = new Map();
      for (const { route, level } of rows) {
        const name = /^[\w가-힣./ -]{1,80}$/u.test(route) ? route : '기타';
        const key = level + ' · ' + name;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const ranked = [...counts].sort(
        ([a, n], [b, m]) => a.slice(0, 2).localeCompare(b.slice(0, 2)) || m - n,
      );
      const p1 = rows.filter((row) => row.level === 'P1').length;
      return [
        'Grafana · 활성 알림 ' + rows.length + '건 (P1 ' + p1 + '건, P2 ' + (rows.length - p1) + '건)',
        ...ranked.slice(0, 10).map(([key, count]) => key + ' · ' + count + '건'),
        ...(ranked.length > 10 ? ['외 ' + (ranked.length - 10) + '개 항목'] : []),
        p1
          ? 'P1 경로의 오류율과 최근 배포를 먼저 확인해 주세요'
          : '알림이 집중된 경로의 지연 시간과 오류율을 확인해 주세요',
      ].join('\n');
    } catch (error) {
      if (signal?.aborted) throw error;
      if (/^HTTP (401|403)$/.test(error.message))
        return 'Grafana 인증 또는 알림 읽기 권한을 확인해 주세요 (' + error.message + ')';
      if (/^HTTP \d{3}$/.test(error.message)) return 'Grafana 알림 조회 실패 (' + error.message + ')';
      if (error.name === 'TimeoutError') return 'Grafana가 10초 안에 응답하지 않았습니다';
      return 'Grafana에 연결하지 못했거나 알림 응답을 읽을 수 없습니다';
    }
  };
}

export function monitoring(env, receive) {
  const sources = [];
  if (env.SENTRY_READ_TOKEN) {
    const url = new URL(
      'https://sentry.io/api/0/projects/' +
        encodeURIComponent(env.SENTRY_ORG) +
        '/' +
        encodeURIComponent(env.SENTRY_PROJECT) +
        '/events/',
    );
    url.searchParams.set('statsPeriod', '5m');
    url.searchParams.set('per_page', '100');
    for (const value of env.ALERT_ENVIRONMENTS.split(',')) url.searchParams.append('environment', value);
    sources.push([
      'sentry',
      async () => {
        const rows = await read(url, env.SENTRY_READ_TOKEN);
        for (const row of rows) {
          if (!row.eventID || !Array.isArray(row.tags)) continue;
          const tags = Object.fromEntries(
            row.tags.filter((t) => t && typeof t.key === 'string').map((t) => [t.key, t.value]),
          );
          const event = {
            event_id: row.eventID,
            tags,
            contexts: { api: { trace_id: row.contexts?.trace?.trace_id } },
          };
          for (const alert of normalize('sentry', { data: { event } }, env)) await receive(alert);
        }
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

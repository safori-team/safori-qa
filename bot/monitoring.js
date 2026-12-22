import { normalize } from './alerts.js';

async function read(url, token) {
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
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
    const host = new URL(env.GRAFANA_URL);
    if (
      host.protocol !== 'https:' ||
      host.username ||
      host.password ||
      host.port ||
      !/^[-a-z0-9]+\.grafana\.net$/.test(host.hostname)
    )
      throw new Error('Grafana Cloud URL');
    const url =
      host.origin + '/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false';
    sources.push([
      'grafana',
      async () => {
        const rows = await read(url, env.GRAFANA_READ_TOKEN);
        for (const item of rows) {
          const alert = grafanaAlert(item, env);
          if (!alert) continue;
          await receive(alert);
        }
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
  const url = new URL(env.GRAFANA_URL);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/^[-a-z0-9]+\.grafana\.net$/.test(url.hostname)
  )
    throw new Error('Grafana Cloud URL');
  const rows = await read(url.origin + '/api/datasources', env.GRAFANA_READ_TOKEN);
  const candidates = rows.filter(
    (d) => d.type === 'loki' && /^[\w-]+$/.test(d.uid) && (!env.LOKI_UID || env.LOKI_UID === d.uid),
  );
  if (candidates.length !== 1) throw new Error('specify LOKI_UID');
  env.LOKI_URL = url.origin + '/api/datasources/proxy/uid/' + candidates[0].uid + '/loki/api/v1/query_range';
  env.LOKI_AUTH = 'Bearer ' + env.GRAFANA_READ_TOKEN;
}

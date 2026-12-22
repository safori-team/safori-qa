import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

function valid(secret, signature, raw, stamp) {
  if (!secret || !/^[0-9a-f]{64}$/i.test(signature ?? '')) return false;
  const hmac = createHmac('sha256', secret);
  if (stamp != null) {
    if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return false;
    hmac.update(stamp + ':');
  }
  return timingSafeEqual(hmac.update(raw).digest(), Buffer.from(signature, 'hex'));
}

export function normalize(source, data, env) {
  const event = data.data?.event;
  const tags = Array.isArray(event?.tags) ? Object.fromEntries(event.tags) : event?.tags;
  const entries = source === 'sentry' ? [{ labels: tags, id: event?.event_id }] : data.alerts;
  const routes = JSON.parse(env.ALERT_ROUTES);
  if (!Array.isArray(entries)) throw new Error('payload');
  return entries.slice(0, 20).flatMap((item) => {
    const labels = item.labels ?? {};
    const endpoint = labels.route ?? labels.endpoint;
    const route = Object.hasOwn(routes, endpoint) ? routes[endpoint] : null;
    const environment = labels.env ?? labels.environment ?? event?.environment;
    if (!route || !env.ALERT_ENVIRONMENTS.split(',').includes(environment)) return [];
    if (source === 'sentry' && !/^5\d\d$|^network_error$/.test(labels.http_status)) return [];
    const id = item.id ?? (item.fingerprint && item.startsAt && item.fingerprint + ':' + item.startsAt);
    if (!id) return [];
    const resolved = source === 'grafana' && item.status === 'resolved';
    const trace = labels.trace_id ?? event?.contexts?.api?.trace_id ?? event?.contexts?.trace?.trace_id;
    const level = source === 'sentry' ? 'WATCH' : labels.severity === 'P1' ? 'P1' : 'P2';
    return [
      {
        id: source + ':' + id + ':' + resolved,
        route,
        level,
        resolved,
        source,
        trace: /^[a-f0-9]{32}$/.test(trace ?? '') ? trace : null,
      },
    ];
  });
}

// Loki의 신뢰된 배포 라벨과 같은 요청의 예외 코드 위치만 추출한다.
export async function evidence(alert, env) {
  const result = { route: alert.route, level: alert.level, source: alert.source };
  if (!alert.trace || !env.LOKI_URL) return result;
  const url = new URL(env.LOKI_URL);
  if (!/^[a-f0-9]{32}$/.test(alert.trace)) return result;
  const filter =
    env.LOKI_TRACE_LABEL === 'true' ? ' | trace_id="' + alert.trace + '"' : ' |= "' + alert.trace + '"';
  url.searchParams.set('query', env.LOKI_SELECTOR + filter);
  url.searchParams.set('limit', '10');
  url.searchParams.set('since', '10m');
  const response = await fetch(url, {
    headers: { authorization: env.LOKI_AUTH },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!response.ok) return result;
  const streams = (await response.json()).data.result;
  for (const { stream, values } of streams) {
    if (stream.deployment_environment !== env.ALERT_ENV || !/^[0-9a-f]{40}$/.test(stream.service_version))
      continue;
    for (const [, line] of values) {
      let log;
      try {
        log = JSON.parse(line);
      } catch {
        log = {};
      }
      if (!log || typeof log !== 'object') continue;
      const route = stream.http_route;
      const mapped = route && JSON.parse(env.ALERT_ROUTES ?? '{}')[route];
      log = {
        trace_id: log.trace_id ?? stream.trace_id,
        route: log.route ?? mapped,
        status: log.status ?? stream.http_response_status_code ?? stream.http_status_code,
        stacktrace: log.stacktrace ?? stream.exception_stacktrace,
      };
      if (log.trace_id !== alert.trace || log.route !== alert.route || !/^5\d\d$/.test(log.status)) continue;
      const frame = /\bat (com\.safori\.[\w.$]+\(\w+\.java:\d+\))/.exec(log.stacktrace)?.[1];
      if (frame) return { ...result, sha: stream.service_version, frame };
    }
  }
  return result;
}

export function createAlerts({ env, store, discord, tasks, collect = evidence }) {
  const serial = new Map();
  async function handle(alert) {
    const key = env.ALERT_ENV + ':' + alert.route;
    const existing = store.incident(key);
    let task = existing && store.get(existing.thread);
    if (alert.resolved) {
      if (!task) return;
      task.incident.recovered = true;
      store.save(task);
      return discord.send(task.thread, '복구 신호를 받았습니다. 정상 동작 확인 후 종료해 주세요.');
    }
    if (alert.level === 'P1' && task?.incident.evidence.level !== 'P1' && alert.route !== 'health') {
      await discord.page(key).catch(() => console.error('page failed'));
    }
    if (!task) {
      const thread = await discord.alert('[' + alert.level + '] ' + key);
      task = {
        thread,
        owner: null,
        version: 0,
        history: [],
        state: 'ready',
        repo: env.INCIDENT_REPOSITORY,
        incident: { ack: false, evidence: {} },
      };
      store.save(task);
      store.link(key, thread);
    }
    const previous = task.incident.evidence;
    if (alert.level === 'P1' && previous.level !== 'P1') {
      await discord.send(task.thread, 'P1 · 당직자의 즉시 확인이 필요합니다.');
    }
    const found = await collect(alert, env).catch(() => ({
      route: alert.route,
      level: alert.level,
      source: alert.source,
    }));
    task = store.get(task.thread);
    if (!task || task.state === 'done') return;
    task.incident.recovered = false;
    if (previous.level === 'P1' || (previous.level === 'P2' && found.level === 'WATCH'))
      found.level = previous.level;
    task.incident.evidence = { ...previous, ...found };
    store.save(task);
    if ((existing && (!found.frame || previous.frame)) || ['stopped', 'handoff'].includes(task.state)) return;
    const canFix = found.frame && env.AUTO_FIX === 'true';
    const run = tasks.receive({
      thread: task.thread,
      actor: 'monitor',
      id: 'alert:' + alert.id,
      auto: true,
      text: canFix
        ? '확인한 서버 예외를 재현하고 회귀 테스트와 수정안을 추가해 줘. 검증 후 Draft PR을 만들어 줘.'
        : '확인한 장애 증거와 미확인 사항을 구분하고 다음 조사 방법을 알려줘.',
    });
    Promise.resolve(run).catch(() => console.error('incident analysis failed'));
  }
  function receive(alert) {
    const previous = serial.get(alert.route) ?? Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        const id = 'alert:' + alert.id;
        if (store.seen(id)) return;
        try {
          await handle(alert);
        } catch (error) {
          store.forget(id);
          throw error;
        }
      })
      .finally(() => {
        if (serial.get(alert.route) === job) serial.delete(alert.route);
      });
    serial.set(alert.route, job);
    return job;
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || !['/sentry', '/grafana'].includes(req.url))
        return res.writeHead(404).end();
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 512000) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      const ok =
        req.url === '/sentry'
          ? valid(env.SENTRY_SECRET, req.headers['sentry-hook-signature'], raw)
          : valid(
              env.GRAFANA_SECRET,
              req.headers['x-grafana-alerting-signature'],
              raw,
              req.headers['x-grafana-timestamp'] ?? '',
            );
      if (!ok) return res.writeHead(401).end();
      const payload = JSON.parse(raw);
      if (req.url === '/sentry') {
        const isIssueAlert =
          req.headers['sentry-hook-resource'] === 'event_alert' && payload.action === 'triggered';
        const project = payload.data?.event?.project;
        if (!isIssueAlert || (env.SENTRY_PROJECT_ID && String(project) !== env.SENTRY_PROJECT_ID)) {
          return res.writeHead(204).end();
        }
      }
      const alerts = normalize(req.url.slice(1), payload, env);
      try {
        await Promise.all(alerts.map(receive));
      } catch {
        return res.writeHead(503).end();
      }
      res.writeHead(202).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  async function tick() {
    for (const row of store.openIncidents()) {
      const task = store.get(row.thread);
      if (
        !task?.incident ||
        task.incident.ack ||
        task.incident.paged ||
        task.incident.recovered ||
        task.incident.evidence.level !== 'P1' ||
        Date.now() - row.opened < 300000
      )
        continue;
      await discord.page(row.key);
      const latest = store.get(row.thread);
      latest.incident.paged = true;
      store.save(latest);
    }
  }
  return { server, receive, tick };
}

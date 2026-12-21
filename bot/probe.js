// 별도 호스트에서 실행한다. Gateway·Gemini가 멈춰도 당직 알림을 보낸다.
import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function createProbe(env, http = fetch) {
  let failures = 0,
    successes = 0,
    opened,
    paged = false,
    sent = false;
  const send = async (url, body, headers = {}) => {
    const response = await http(url, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('notify');
  };
  return async function check() {
    const ok = await http(env.PROBE_URL, { signal: AbortSignal.timeout(5000), redirect: 'error' })
      .then((response) => response.ok)
      .catch(() => false);
    failures = ok ? 0 : failures + 1;
    successes = ok ? successes + 1 : 0;
    if (failures >= 3 && !opened) {
      opened = { fingerprint: randomUUID(), startsAt: new Date().toISOString() };
    }
    if (!opened) return;
    const recovered = successes >= 20;
    if (!paged) {
      try {
        await send(
          env.PAGE_WEBHOOK,
          JSON.stringify({ content: 'P1 · 외부 상태 점검 3회 연속 실패', allowed_mentions: { parse: [] } }),
        );
        paged = true;
      } catch {
        console.error('independent page failed');
      }
    }
    if (!sent || recovered) {
      const body = JSON.stringify({
        alerts: [
          {
            ...opened,
            status: recovered ? 'resolved' : 'firing',
            labels: { severity: 'P1', route: 'health', env: env.ALERT_ENV },
          },
        ],
      });
      const stamp = String(Math.floor(Date.now() / 1000));
      await send(env.PROBE_RECEIVER, body, {
        'x-grafana-timestamp': stamp,
        'x-grafana-alerting-signature': createHmac('sha256', env.GRAFANA_SECRET)
          .update(stamp + ':' + body)
          .digest('hex'),
      });
      sent = true;
      if (recovered) {
        opened = null;
        sent = false;
        paged = false;
      }
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const name of ['PROBE_URL', 'PROBE_RECEIVER', 'PAGE_WEBHOOK', 'GRAFANA_SECRET', 'ALERT_ENV']) {
    if (!process.env[name]) throw new Error('missing ' + name);
  }
  const check = createProbe(process.env);
  const tick = () => check().catch(() => console.error('probe delivery failed'));
  await tick();
  setInterval(tick, 30000);
}

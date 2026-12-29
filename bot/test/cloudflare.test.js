import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudflareReader, isCloudflareCheck } from '../cloudflare.js';
import { createTasks } from '../tasks.js';
import { openStore } from '../store.js';

test('Cloudflare 조회는 스레드 운영자만 가능하고 메시지의 URL을 호출하지 않는다', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'manual');
    if (url.startsWith('https://cloudflare-dns.com/'))
      return Response.json({ Status: 0, Answer: [{ type: 1, data: 'private' }] });
    assert.equal(options.method, 'HEAD');
    return new Response(null, { status: 404, headers: { 'cf-ray': 'private' } });
  });
  const store = openStore(':memory:');
  t.after(() => store.close());
  const sent = [];
  const tasks = createTasks({
    store,
    discord: { send: (_, message) => sent.push(message) },
    readCloudflare: cloudflareReader({ CLOUDFLARE_CHECK_HOSTS: 'alpha.example.com' }),
  });
  const event = {
    id: '1',
    thread: 't',
    actor: 'user',
    text: '클라우드플레어 상태 확인해줘 https://untrusted.invalid',
  };
  await tasks.receive(event);
  assert.equal(requests.length, 0);
  assert.match(sent[0], /권한/);
  await tasks.receive({ ...event, id: '2', operator: true });
  assert.deepEqual(requests, [
    'https://cloudflare-dns.com/dns-query?type=A&name=alpha.example.com',
    'https://alpha.example.com/',
  ]);
  assert.match(sent[1], /DNS 확인.*404.*CF-Ray 확인/);
  assert.doesNotMatch(sent[1], /private/);
  assert.equal(store.get('t'), null);
  assert.equal(isCloudflareCheck('Cloudflare 터널 상태 알려줘'), true);
  assert.equal(isCloudflareCheck('Cloudflare DNS 수정하고 확인해 줘'), false);
  assert.throws(() => cloudflareReader({ CLOUDFLARE_CHECK_HOSTS: 'bad.example.com/redirect' }));
});
test('터널 토큰은 Cloudflare API에만 보내며 일부 실패해도 나머지 결과는 보낸다', async (t) => {
  const env = {
    CLOUDFLARE_CHECK_HOSTS: 'alpha.example.com',
    CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
    CLOUDFLARE_TUNNEL_ID: '01234567-abcd-abcd-abcd-012345678901',
    CLOUDFLARE_TUNNEL_READ_TOKEN: 'secret',
  };
  const headers = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    headers.push([new URL(url).hostname, options.headers?.authorization, options.redirect]);
    if (url.startsWith('https://api.cloudflare.com/'))
      return Response.json({ success: true, result: { status: 'healthy', connections: ['secret'] } });
    throw new Error('private');
  });
  const result = await cloudflareReader(env)(new AbortController().signal);
  assert.match(result, /터널 · 정상/);
  assert.match(result, /조회 실패/);
  assert.doesNotMatch(result, /private|secret/);
  assert.deepEqual(
    headers.filter((h) => h[1]),
    [['api.cloudflare.com', 'Bearer secret', 'manual']],
  );
  assert.throws(() => cloudflareReader({ ...env, CLOUDFLARE_TUNNEL_ID: 'bad' }));
});

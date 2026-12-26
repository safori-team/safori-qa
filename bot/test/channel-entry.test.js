import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, ChannelType, Events } from 'discord.js';

// 실제 main 진입점, discord.js 이벤트 라우팅, SQLite, API 어댑터를 함께 통과한다.
test('Gateway에서 TestFlight 알림과 한국어 답장을 지표와 함께 원래 스레드로 보낸다', async (t) => {
  const guildId = '10000000000000001',
    work = '10000000000000002',
    alerts = '10000000000000003',
    sender = '10000000000000004',
    bot = '10000000000000005',
    original = '10000000000000006';
  const old = process.env;
  process.env = {
    DISCORD_TOKEN: 'dummy',
    DISCORD_GUILD_ID: guildId,
    DISCORD_CHANNEL_ID: work,
    DISCORD_SENTRY_PRODUCTION_CHANNELS: alerts,
    DISCORD_SENTRY_AUTHOR_ID: sender,
    TASK_DB: ':memory:',
    ALERT_ENV: 'alpha',
    ALERT_ENVIRONMENTS: 'alpha',
    ALERT_ROUTES: '{"GET /home":"home"}',
    OPENAI_API_KEY: 'test',
    OPENAI_MODEL: 'test',
    SENTRY_ORG: 'test',
    SENTRY_PROJECT: 'app',
    SENTRY_READ_TOKEN: 'test',
    GRAFANA_URL: 'https://demo.grafana.net',
    GRAFANA_READ_TOKEN: 'test',
    MONITOR_SERVICE: 'service',
  };
  t.after(() => {
    process.env = old;
  });
  const sent = [],
    calls = [],
    requests = [];
  const thread = {
    guildId,
    type: ChannelType.PublicThread,
    parentId: alerts,
    id: original,
    isThread: () => true,
    send: async (msg) => {
      sent.push(msg);
      return { id: 'receipt' };
    },
    sendTyping: async () => {},
  };
  const channel = { guildId, type: ChannelType.GuildText, id: alerts, isThread: () => false };
  const fixture = { guildId, channelId: alerts, channel };
  let client;
  t.mock.method(Client.prototype, 'login', async function () {
    client = this;
    this.channels.fetch = async (id) =>
      id === work ? { guildId, type: ChannelType.GuildText } : id === original ? thread : null;
    await this.listeners(Events.ClientReady)[0]();
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    calls.push(u);
    if (u.hostname === 'api.openai.com') {
      requests.push(JSON.parse(JSON.parse(options.body).input));
      return Response.json({ output: [{ content: [{ type: 'output_text', text: '확인한 정보 요약' }] }] });
    }
    if (u.hostname === 'sentry.io') {
      if (u.pathname.endsWith('/123/'))
        return Response.json({
          id: '123',
          status: 'unresolved',
          project: { id: '42', slug: 'app' },
          count: '9',
        });
      return Response.json({
        groupID: '123',
        projectID: '42',
        tags: [{ key: 'environment', value: 'user-testflight-alpha' }],
        contexts: {
          api: {
            status: 400,
            method: 'POST',
            url: '/v1/api/users/9000000?token=private',
            responseCode: '4099',
            requestBody: 'private',
          },
        },
      });
    }
    if (u.hostname === 'demo.grafana.net') {
      if (u.pathname.endsWith('/alerts')) return Response.json([]);
      if (u.pathname.endsWith('/datasources')) return Response.json([{ type: 'tempo', uid: 'tempo' }]);
      if (u.pathname.endsWith('/query_range'))
        return Response.json({ series: [], metrics: { totalJobs: 1, completedJobs: 1 } });
    }
    throw Error('unexpected');
  });
  await import('../main.js');
  const receive = client.listeners(Events.MessageCreate)[0];
  const mockClient = { user: { id: bot }, channels: client.channels };
  await receive({
    ...fixture,
    client: mockClient,
    id: original,
    author: { bot: true, id: sender },
    startThread: async () => thread,
    embeds: [
      {
        url: 'https://test.sentry.io/issues/123/',
        title: 'AxiosError',
        description: 'Request failed with status code 400',
        fields: [{ name: 'Environment', value: 'user-testflight-alpha' }],
      },
    ],
  });
  const responses = [];
  const msg = {
    ...fixture,
    client: mockClient,
    id: 'question',
    author: { id: 'user' },
    mentions: { users: new Map([[bot, { id: bot }]]) },
    content: '<@' + bot + '> 부족한 정보를 정리해줘',
    reference: { messageId: original, channelId: alerts },
    reply: async (s) => responses.push(s),
  };
  await receive(msg);
  await receive(msg);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].request, '부족한 정보를 정리해줘');
  assert.equal(requests[1].card.details.code, '4099');
  assert.equal(responses.length, 1);
  assert.match(sent.at(-1), /POST \/v1\/api\/users\/:id.*4099/);
  assert.match(sent.at(-1), /Grafana Tempo · alpha/);
  assert.doesNotMatch(JSON.stringify([sent, requests, responses]), /private|9000000|token=/);
  assert.equal(
    calls.filter(
      (u) => u.pathname.endsWith('/latest/') && u.searchParams.get('environment') === 'user-testflight-alpha',
    ).length,
    2,
  );
  assert.ok(
    calls
      .filter((u) => u.pathname.endsWith('/query_range'))
      .every((u) => u.searchParams.get('q').includes('"alpha"')),
  );
});

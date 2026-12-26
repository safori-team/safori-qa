import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, ChannelType, Events } from 'discord.js';

for (const shared of [false, true]) {
  test(
    (shared ? '작업 겸용' : '알림 전용') + ' 채널에서 TestFlight 원문 답장과 CI 질문을 전달한다',
    async (t) => {
      const alerts = '10000000000000001',
        sender = '10000000000000002',
        original = '10000000000000003';
      const guildId = 'guild',
        bot = '42',
        environment = 'user-testflight-alpha';
      const previous = process.env;
      t.after(() => {
        process.env = previous;
      });
      process.env = {
        DISCORD_TOKEN: 'test',
        DISCORD_GUILD_ID: guildId,
        DISCORD_CHANNEL_ID: shared ? alerts : 'work',
        DISCORD_SENTRY_PRODUCTION_CHANNELS: alerts,
        DISCORD_SENTRY_AUTHOR_ID: sender,
        DISCORD_SENTRY_DRAFT_REPOS: '{"app":"org/Front"}',
        TASK_DB: ':memory:',
        TASK_ORG: 'org',
        GITHUB_APP_ID: '123',
        ALERT_ENV: 'alpha',
        SENTRY_ORG: 'test',
        SENTRY_READ_TOKEN: 'test',
        OPENAI_API_KEY: 'test',
        OPENAI_MODEL: 'test',
      };
      t.mock.method(process, 'umask', () => 0o077);
      t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
      const sent = [],
        replies = [],
        requests = [],
        models = [],
        work = [];
      const channel = { guildId, id: alerts, type: ChannelType.GuildText, isThread: () => false };
      const thread = {
        guildId,
        id: original,
        parentId: alerts,
        type: ChannelType.PublicThread,
        isThread: () => true,
        sendTyping: async () => {},
        send: async (text) => {
          sent.push(text);
          return { id: 'receipt' };
        },
      };
      const task = { ...thread, id: 'ordinary', send: async (text) => work.push(text) };
      const rootChannel = {
        ...channel,
        id: process.env.DISCORD_CHANNEL_ID,
        messages: { fetch: async (id) => id === task.id && { startThread: async () => task } },
      };
      const channels = new Map([rootChannel, thread, task].map((item) => [item.id, item]));
      let receive, client;
      t.mock.method(Client.prototype, 'login', async function () {
        this.channels.fetch = async (id) => channels.get(id);
        await this.listeners(Events.ClientReady)[0]();
        receive = this.listeners(Events.MessageCreate)[0];
        client = { user: { id: bot }, channels: this.channels };
      });
      const issue = 'https://sentry.io/api/0/organizations/test/issues/123/';
      const group = issue + '?environment=' + environment;
      const event = issue + 'events/latest/?environment=' + environment;
      const list = issue + 'events/?environment=' + environment;
      const model = 'https://api.openai.com/v1/responses';
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push(String(url));
        if (url === group)
          return Response.json({ id: '123', status: 'unresolved', project: { id: '11', slug: 'app' } });
        if (url === event)
          return Response.json({
            groupID: '123',
            projectID: '11',
            tags: [{ key: 'environment', value: environment }],
            contexts: {
              api: {
                method: 'POST',
                url: '/v1/api/auth/sign-in?token=secret',
                status: 400,
                responseCode: '4052',
              },
            },
          });
        if (url.startsWith(list + '&')) return Response.json([]);
        if (url !== model) throw Error('unexpected request');
        models.push(JSON.parse(JSON.parse(options.body).input));
        return Response.json({ output: [{ content: [{ type: 'output_text', text: '확인한 계정 상태' }] }] });
      });
      await import('../main.js?shared=' + shared);
      const root = { guildId, channelId: alerts, channel, client };
      await receive({
        ...root,
        id: original,
        author: { id: sender, bot: true },
        startThread: async () => thread,
        embeds: [
          {
            url: 'https://test.sentry.io/issues/123/',
            title: 'AxiosError',
            description: 'HTTP 400',
            fields: [{ name: 'Environment', value: environment }],
          },
        ],
      });
      assert.match(sent.at(-1), /4052.*계정 조회 실패/);
      const recent = requests[2];
      assert.ok(recent.startsWith(list + '&start='));
      assert.match(recent, /&end=.*&per_page=100$/);
      assert.deepEqual(requests, [group, event, recent]);
      assert.match(sent.join(' '), /최근 24시간/);
      const question = {
        ...root,
        author: { id: 'member' },
        mentions: { users: new Map([[bot, { id: bot }]]) },
        reply: async (text) => replies.push(text),
      };
      await receive({
        ...question,
        id: 'reply',
        content: '<@42> 부족한 정보를 정리해줘',
        reference: { channelId: alerts, messageId: original },
      });
      assert.equal(models[0].card.details.code, '4052');
      assert.match(sent.at(-1), /확인한 계정 상태[\s\S]*계정 조회 실패/);
      await receive({
        ...question,
        id: 'ci',
        content: '<@42> CI 상태 알려줘',
        channel: thread,
        channelId: original,
      });
      assert.match(sent.at(-1), /연결된 Draft PR이 없어.*CI 결과가 없습니다[\s\S]*4052/);
      const before = sent.length;
      if (shared) {
        await receive({ ...question, id: task.id, content: '<@42> 진행 상황' });
        assert.match(work.at(-1), /이 스레드에는 진행 중인 작업이 없습니다/);
        assert.equal(sent.length, before);
      } else {
        await receive({ ...question, id: 'mention', content: '<@42> CI 상태 알려줘' });
        assert.equal(sent.length, before + 1);
        assert.equal(sent.at(-1), sent.at(-2));
      }
      assert.equal(replies.length, shared ? 1 : 2);
      assert.ok(replies.every((text) => text.includes('<#' + original + '>')));
      assert.deepEqual(requests, [group, event, recent, group, event, model]);
      assert.doesNotMatch(JSON.stringify([sent, replies, models]), /secret|비밀번호 불일치/);
    },
  );
}

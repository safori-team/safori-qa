import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../repositories.js';

const app = 'org/SAFORI-Front';
const peer = 'org/SAFORI-Server';
const env = {
  TASK_ORG: 'org',
  PUBLIC_REPOS_ONLY: 'true',
  DISCORD_SENTRY_DRAFT_REPOS: JSON.stringify({ app }),
  TASK_REPOSITORIES: JSON.stringify({ [peer]: { base: 'dev', paths: ['src/'], publish: true } }),
};
const row = { name: 'SAFORI-Server', full: peer, private: false, archived: false, base: 'main' };

test('Sentry 발행 매핑이 없는 공개 상대 저장소는 조직 목록과 프로필의 기준 브랜치에서만 읽는다', async (t) => {
  const urls = [];
  const sha = 'a'.repeat(40);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push([url, options.method ?? 'GET']);
    if (url.endsWith('/orgs/org/repos?per_page=100&page=1'))
      return Response.json([
        {
          name: row.name,
          full_name: row.full,
          owner: { login: 'org' },
          private: false,
          archived: false,
          default_branch: 'main',
        },
      ]);
    if (url.endsWith('/git/ref/heads/dev')) return Response.json({ object: { sha } });
    if (url.endsWith('/git/commits/' + sha)) return Response.json({ tree: { sha: 'tree' } });
    if (url.endsWith('/git/trees/tree?recursive=1'))
      return Response.json({
        tree: [
          { path: 'src/api.ts', mode: '100644', sha: 'valid', size: 10 },
          { path: 'src/secret.ts', mode: '100644', sha: 'sensitive', size: 10 },
          { path: 'test/file.ts', mode: '100644', sha: 'outside', size: 10 },
        ],
      });
    if (url.endsWith('/git/blobs/valid'))
      return Response.json({ content: Buffer.from('const id = 1;').toString('base64') });
    if (url.endsWith('/commits?sha=' + sha + '&path=src%2Fapi.ts&per_page=1'))
      return Response.json([
        { sha: 'b'.repeat(40), commit: { committer: { date: '2026-12-20T01:23:00Z' } } },
      ]);
    throw new Error('Unexpected GitHub route');
  });
  const r = registry(env, {});
  const git = await r.sentryPeer(app);
  assert.deepEqual(Object.keys(git).sort(), [
    'base',
    'files',
    'prefixes',
    'recentCommits',
    'repo',
    'snapshot',
  ]);
  assert.equal(git.repo, peer);
  assert.equal(git.base, 'dev');
  assert.deepEqual(git.prefixes, ['src/']);
  const signal = AbortSignal.timeout(2000);
  const view = await git.snapshot({ pr: { number: 1 } }, signal);
  assert.deepEqual(view, { sha, entries: [{ path: 'src/api.ts' }] });
  assert.deepEqual(await git.files(view, ['src/api.ts'], signal), { 'src/api.ts': 'const id = 1;' });
  view.entries.push({ path: 'src/secret.ts', sha: 'sensitive' });
  await assert.rejects(git.files(view, ['src/secret.ts'], signal), /file selection/);
  await assert.rejects(git.files({ ...view }, ['src/api.ts'], signal), /file selection/);
  assert.equal(urls.length, 5);
  assert.ok(urls.slice(1).every(([url]) => url.startsWith('https://api.github.com/repos/' + peer + '/git/')));
  view.sha = 'c'.repeat(40);
  view.entries.push({ path: 'src/extra.ts' });
  assert.deepEqual(await git.recentCommits({ ...view }, ['src/api.ts'], signal), []);
  assert.deepEqual(await git.recentCommits(view, ['src/extra.ts', 'src/api.ts'], signal), [
    { path: 'src/api.ts', sha: 'bbbbbbbb', date: '2026-12-20T01:23:00.000Z' },
  ]);
  assert.equal(urls.length, 6);
  assert.ok(urls.at(-1)[0].startsWith('https://api.github.com/repos/' + peer + '/commits?'));
  assert.ok(urls.every(([url, method]) => url.startsWith('https://api.github.com/') && method === 'GET'));
});

test('조직·원본 매핑·동일 접두어의 상대 프로필이 없으면 탐색하지 않는다', async () => {
  const r = registry(
    {
      ...env,
      DISCORD_SENTRY_DRAFT_REPOS: JSON.stringify({ app, other: 'outside/SAFORI-Front', qa: 'org/QA' }),
    },
    {},
    async () => assert.fail('unexpected discovery'),
  );
  assert.equal(await r.sentryPeer(peer), undefined);
  assert.equal(await r.sentryPeer('outside/SAFORI-Front'), undefined);
  assert.equal(await r.sentryPeer('org/QA'), undefined);
  assert.equal(await r.sentryPeer('org/Other-Front'), undefined);
  const absent = registry(
    { ...env, TASK_REPOSITORIES: JSON.stringify({ 'org/Other-Server': {} }) },
    {},
    async () => assert.fail('unexpected discovery'),
  );
  assert.equal(await absent.sentryPeer(app), undefined);
});

test('비공개·미설치·보관 저장소와 공개 여부 미확인은 허용하지 않는다', async () => {
  const cfg = {
    ...env,
    TASK_REPOSITORIES: JSON.stringify({ [peer]: { publicThreadReadChannel: 'channel' } }),
  };
  for (const entries of [
    [],
    [{ ...row, private: true }],
    [{ ...row, private: undefined }],
    [{ ...row, archived: true }],
    [{ ...row, full: 'org/Other-Server' }],
  ]) {
    const r = registry(cfg, {}, async () => entries);
    await assert.rejects(r.sentryPeer(app), /^Error: peer unavailable$/);
  }
});

test('서버 알림에서 프론트 공개 프로필도 읽기만 허용한다', async () => {
  const r = registry(
    {
      ...env,
      DISCORD_SENTRY_DRAFT_REPOS: JSON.stringify({ backend: peer }),
      TASK_REPOSITORIES: JSON.stringify({ [app]: {} }),
    },
    {},
    async () => [{ ...row, name: 'SAFORI-Front', full: app }],
  );
  const git = await r.sentryPeer(peer);
  assert.equal(git.repo, app);
  assert.equal(git.publish, undefined);
});

test('GitHub 조직 목록이 비어 있으면 프로필만으로 접근할 수 없다', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const r = registry(env, {});
  await assert.rejects(r.sentryPeer(app), /^Error: peer unavailable$/);
});

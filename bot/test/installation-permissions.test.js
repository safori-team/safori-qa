import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github, permissionSummary, describePermissions } from '../github.js';

const env = {
  TASK_REPOSITORY: 'org/Front',
  TASK_BASE: 'main',
  TASK_PATHS: 'src/',
  GITHUB_APP_ID: '123',
  GITHUB_INSTALLATION_ID: '456',
};
const installation = {
  id: 456,
  app_id: 123,
  account: { login: 'ORG' },
  permissions: { contents: 'write', pull_requests: 'write', checks: 'read' },
};

test('설치 ID, 앱 ID, 조직이 하나라도 다르거나 누락되면 승인으로 안내하지 않는다', () => {
  for (const override of [
    { id: 100 },
    { id: undefined },
    { app_id: 999 },
    { app_id: null },
    { account: { login: 'foreign' } },
    { account: undefined },
  ]) {
    const summary = permissionSummary({ ...installation, ...override }, env);
    assert.match(summary, /미확인.*일치하지/);
    assert.doesNotMatch(summary, /승인|foreign|999/);
  }
  assert.match(permissionSummary(null, env), /미확인/);
});

test('중지된 설치와 권한 정보 누락, 승인된 권한이 없는 설치를 구분한다', () => {
  const suspended = permissionSummary({ ...installation, suspended_at: '2026-01-01T00:00:00Z' }, env);
  assert.match(suspended, /일시 중지/);
  assert.doesNotMatch(suspended, /승인/);
  assert.match(permissionSummary({ ...installation, permissions: undefined }, env), /권한 미확인/);
  const empty = permissionSummary({ ...installation, permissions: {} }, env);
  assert.match(empty, /코드 쓰기·PR 쓰기 부족.*CI 읽기 부족/);
});

test('코드 쓰기와 PR 쓰기를 각각 확인하고 Checks 읽기 또는 쓰기는 CI 읽기로 표시한다', () => {
  const summarize = (permissions) => permissionSummary({ ...installation, permissions }, env);
  assert.match(summarize({ contents: 'read', pull_requests: 'write' }), /코드 쓰기 부족.*CI 읽기 부족/);
  assert.match(
    summarize({ contents: 'write', pull_requests: 'read', checks: 'read' }),
    /PR 쓰기 부족.*CI 읽기 승인/,
  );
  for (const checks of ['read', 'write']) {
    const full = summarize({ ...installation.permissions, checks });
    assert.match(full, /코드·PR 쓰기 승인됨.*CI 읽기 승인됨/);
    assert.doesNotMatch(full, /발행 완료|테스트 통과/);
  }
});

test('권한 설명이 없는 연결은 건너뛰고 오류는 허용한 상태만 노출한다', async () => {
  const signal = new AbortController().signal;
  assert.equal(await describePermissions({}, signal), undefined);
  for (const reason of [
    'github 401',
    'github 403',
    'github 404',
    'github rate limit',
    'github 403 private',
    'Bearer private',
  ]) {
    const result = await describePermissions(
      {
        installationPermissions: async () => {
          throw new Error(reason);
        },
        publish: () => assert.fail('권한 확인에 발행 사용'),
      },
      signal,
    );
    assert.match(result, /설치 권한 미확인/);
    if (reason.includes('private')) assert.doesNotMatch(result, /Bearer|github|private/);
    else assert.ok(result.includes(reason));
  }
});

test('권한 확인 도중 취소된 작업은 미확인 답변으로 변환하지 않는다', async () => {
  const controller = new AbortController();
  const git = {
    installationPermissions: async (signal) => {
      controller.abort();
      signal.throwIfAborted();
    },
  };
  await assert.rejects(describePermissions(git, controller.signal), { name: 'AbortError' });
});

test('실제 앱 인증 경로는 임시 키로 대상 설치 정보만 GET하고 쓰기 토큰과 커밋을 생성하지 않는다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'safori-installation-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'test.pem');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({
      url,
      method: options.method ?? 'GET',
      redirect: options.redirect,
      hasBody: options.body != null,
      signed: /^Bearer [\w.-]+$/.test(options.headers.authorization),
    });
    return calls.length === 1
      ? Response.json(installation)
      : new Response('private response body', { status: 403 });
  });
  const git = await github({ ...env, GITHUB_PRIVATE_KEY_FILE: path });
  const signal = AbortSignal.timeout(5000);
  assert.match(await describePermissions(git, signal), /코드·PR 쓰기 승인됨.*CI 읽기 승인됨/);
  const denied = await describePermissions(git, signal);
  assert.match(denied, /설치 권한 미확인.*github 403/);
  assert.doesNotMatch(denied, /private|Bearer/);
  const expected = {
    url: 'https://api.github.com/repos/org/Front/installation',
    method: 'GET',
    redirect: 'error',
    hasBody: false,
    signed: true,
  };
  assert.deepEqual(calls, [expected, expected]);
});

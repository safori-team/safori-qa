import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { recordOta } from '../scripts/record-ota.mjs';

const root = realpathSync('.');
const origin = 'https://github.com/safori-team/SAFORI-Front.git';
const update = {
  id: '00000000-0000-7000-8000-000000000001',
  group: '00000000-0000-4000-9000-000000000002',
  branch: 'user-testflight-alpha',
  platform: 'ios',
  runtimeVersion: 'b'.repeat(40),
  createdAt: '2026-12-22T10:17:21.799Z',
  gitCommitHash: 'a'.repeat(40),
  isGitWorkingTreeDirty: false,
  isRollBackToEmbedded: false,
  message: 'private-message',
};

function stub(url = origin, type = 'commit') {
  const calls = [];
  const git = (dir, args) => {
    assert.equal(dir, root);
    calls.push(args);
    if (args[0] === 'rev-parse') return root;
    if (args[0] === 'config') return url;
    if (args[0] === 'cat-file') return type;
    throw new Error('unexpected operation');
  };
  return { calls, git };
}

test('같은 그룹의 iOS 업데이트 하나만 확인하고 키·게시 시각·검증된 커밋만 반환한다', () => {
  const key = createHash('sha256')
    .update(JSON.stringify(['ios', 'user-testflight-alpha', update.runtimeVersion, update.id]))
    .digest('hex');
  for (const url of [
    origin,
    'git@github.com:safori-team/SAFORI-Front.git',
    'ssh://git@github.com/safori-team/SAFORI-Front',
  ]) {
    const { calls, git } = stub(url);
    const result = recordOta([{ ...update, platform: 'android' }, update], root, git);
    assert.deepEqual(result, {
      kind: 'ota',
      key,
      publishedAt: update.createdAt,
      commit: update.gitCommitHash,
    });
    assert.deepEqual(calls, [
      ['rev-parse', '--show-toplevel'],
      ['config', '--local', '--get-all', 'remote.origin.url'],
      ['cat-file', '-t', update.gitCommitHash],
    ]);
  }
});

test('EAS에 커밋이나 깨끗한 작업 트리 기록이 없으면 로컬 HEAD나 메시지에서 추정하지 않는다', () => {
  for (const change of [
    { gitCommitHash: null },
    { gitCommitHash: undefined },
    { isGitWorkingTreeDirty: undefined },
    { isGitWorkingTreeDirty: true },
    { isGitWorkingTreeDirty: 'false' },
  ]) {
    const { calls, git } = stub();
    const result = recordOta({ ...update, ...change }, root, git);
    assert.equal(result.commit, null);
    assert.equal(calls.length, 2);
  }
});

test('잘못된 iOS 대상·날짜·런타임·커밋 형식과 롤백은 조회 전에 거절한다', () => {
  const { calls, git } = stub();
  for (const input of [
    [],
    null,
    [update, update],
    { ...update, platform: 'android' },
    { ...update, branch: 'care-testflight-alpha' },
    { ...update, id: 'private' },
    { ...update, group: 'invalid' },
    { ...update, createdAt: '2026-02-30T08:00:00Z' },
    { ...update, createdAt: '2026-12-21' },
    { ...update, runtimeVersion: '1.0.0' },
    { ...update, gitCommitHash: 'HEAD' },
    { ...update, isRollBackToEmbedded: true },
  ])
    assert.throws(() => recordOta(input, root, git));
  assert.equal(calls.length, 0);
});

test('다른 origin, 중복 origin, 커밋 이외 객체와 로컬 조회 실패는 원문 없이 차단한다', () => {
  for (const read of [
    stub(origin.replace('github.com', 'github.com.example.org')).git,
    stub(origin.replace('SAFORI-Front', 'SAFORI-Server')).git,
    stub(origin + '\n' + origin).git,
    stub(origin, 'blob').git,
    () => {
      throw Error('private-key');
    },
  ])
    assert.throws(
      () => recordOta(update, root, read),
      /^Error: SAFORI-Front 저장소 또는 커밋을 확인할 수 없습니다\.$/,
    );
});

test('CLI는 잘못된 표준입력과 파일 경로를 노출하지 않는다', () => {
  const file = fileURLToPath(new URL('../scripts/record-ota.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file, '/private-directory'], {
    input: 'private-message',
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /등록 실패/);
  assert.doesNotMatch(result.stderr, /private/);
});

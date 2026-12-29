// 사용법  eas update:view <업데이트 ID> --json | node bot/scripts/record-ota.mjs /path/to/SAFORI-Front
// 또는   node bot/scripts/record-ota.mjs /path/to/SAFORI-Front update-view.json
// 로컬에서 한 건만 검증해 표준 출력으로 보낸다. CLI가 작업 트리 상태를 생략하면 커밋은 미확인이다.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const branch = 'user-testflight-alpha';
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const uuid = (value) =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const origin =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)safori-team\/SAFORI-Front(?:\.git)?$/i;

function verifiedDate(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error('invalid date');
  const iso = new Date(value).toISOString();
  if (value !== iso && value !== iso.replace('.000Z', 'Z')) throw new Error('invalid date');
  return iso;
}

function git(directory, args) {
  return execFileSync('git', ['--no-replace-objects', '-C', directory, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    maxBuffer: 4096,
    // 다른 저장소를 가리키는 환경변수와 부분 복제의 자동 다운로드는 사용하지 않는다.
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
    },
  }).replace(/\r?\n$/, '');
}

export function recordOta(input, checkout, readGit = git) {
  const updates = (Array.isArray(input) ? input : [input]).filter((row) => row?.platform === 'ios');
  if (updates.length !== 1) throw new Error('expected one iOS update');
  const update = updates[0];
  const { id, runtimeVersion, gitCommitHash } = update;
  if (
    update.branch !== branch ||
    !uuid(id) ||
    !hex(runtimeVersion) ||
    (update.group != null && !uuid(update.group)) ||
    (update.isRollBackToEmbedded != null && update.isRollBackToEmbedded !== false) ||
    (gitCommitHash != null && !hex(gitCommitHash))
  )
    throw new Error('invalid update');
  const publishedAt = verifiedDate(update.createdAt);
  let commit = null;
  try {
    const root = realpathSync(checkout);
    if (
      readGit(root, ['rev-parse', '--show-toplevel']) !== root ||
      !origin.test(readGit(root, ['config', '--local', '--get-all', 'remote.origin.url']))
    )
      throw new Error('wrong repository');
    if (gitCommitHash && update.isGitWorkingTreeDirty === false) {
      if (readGit(root, ['cat-file', '-t', gitCommitHash]) !== 'commit') throw new Error('not a commit');
      commit = gitCommitHash.toLowerCase();
    }
  } catch {
    throw new Error('SAFORI-Front 저장소 또는 커밋을 확인할 수 없습니다.');
  }
  const key = createHash('sha256')
    .update(JSON.stringify(['ios', branch, runtimeVersion, id]))
    .digest('hex');
  return { kind: 'ota', key, publishedAt, commit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , checkout, file] = process.argv;
    if (!checkout || process.argv.length > 4) throw new Error('usage');
    const input = JSON.parse(readFileSync(!file || file === '-' ? 0 : file, 'utf8'));
    console.log(JSON.stringify(recordOta(input, checkout)));
  } catch {
    console.error('등록 실패 · EAS iOS 업데이트 JSON과 SAFORI-Front 체크아웃을 확인하세요.');
    process.exitCode = 1;
  }
}

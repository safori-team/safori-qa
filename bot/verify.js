import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, mkdir, writeFile, readFile, lstat, cp } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const timeout = 180000;

// 0 = 통과, 1 = 테스트 실패. Docker/실행기 오류는 재현 증거가 될 수 없다.
export function dockerVerifier(env) {
  const image = env.TASK_TEST_IMAGE;
  const mirror = env.TASK_MIRROR;
  if (!image || !mirror) return null;
  if (!/^(?:[\w./:-]+@)?sha256:[a-f0-9]{64}$/.test(image)) throw new Error('pin test image');
  async function check(dir, signal) {
    const name = 'qa-' + randomUUID();
    try {
      await run(
        'docker',
        [
          'run',
          '--pull=never',
          '--rm',
          '--name',
          name,
          '--network=none',
          '--read-only',
          '--cpus=2',
          '--memory=2g',
          '--pids-limit=256',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--user=65534:65534',
          '--tmpfs=/tmp:rw,size=1024m',
          '--mount',
          'type=bind,source=' + dir + ',target=/src,readonly',
          image,
        ],
        { signal, timeout, maxBuffer: 1024 * 1024 },
      );
      return true;
    } catch (error) {
      if (error.code === 1 && !signal.aborted && !error.killed) return false;
      throw new Error('verifier unavailable');
    } finally {
      await run('docker', ['rm', '-f', name], { timeout: 10000 }).catch(() => {});
    }
  }
  return async ({ sha, changes, sources, signal }) => {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('commit');
    const dir = await mkdtemp(join(tmpdir(), 'safori-'));
    try {
      // 사전에 동기화한 신뢰된 bare 저장소만 사용. 실행기에 Git 자격과 .git을 전달하지 않는다.
      const opts = {
        signal,
        timeout,
        maxBuffer: 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
      };
      const work = join(dir, 'repo');
      await run('git', ['clone', '--local', '--no-checkout', mirror, work], opts);
      await run('git', ['-C', work, '-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', sha], opts);
      const src = join(dir, 'src');
      await cp(work, src, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (file) => file !== join(work, '.git'),
      });
      for (const [path, content] of Object.entries(changes)) {
        let target = src;
        for (const part of path.split('/')) {
          if (!part || part === '.' || part === '..') throw new Error('unsafe path');
          target = join(target, part);
          const stat = await lstat(target).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
          if (stat?.isSymbolicLink()) throw new Error('symlink');
        }
        if (path in sources && (await readFile(target, 'utf8')) !== sources[path])
          throw new Error('stale input');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { flag: path in sources ? 'w' : 'wx' });
      }
      return await check(src, signal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

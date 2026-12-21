import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 각 CLI의 자체 로그인만 사용한다. 다른 서비스의 키와 토큰, 인증 프록시 설정은 전달하지 않는다.
export function cliEnvironment(env, command) {
  const keys = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SYSTEMROOT'];
  if (command === 'codex') keys.push('CODEX_HOME');
  return Object.fromEntries(keys.filter((key) => env[key]).map((key) => [key, env[key]]));
}

export async function withCli(command, env, signal, run) {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'qa-' + command + '-'));
  const options = { cwd, env: cliEnvironment(env, command), signal, maxBuffer: 1024 * 1024 };
  function invoke(args, input) {
    const login = input === undefined;
    const timeout = login ? 10000 : 120000;
    return new Promise((resolve, reject) => {
      const failed = () => reject(new Error(command + ' execution'));
      const child = execFile(command, args, { ...options, timeout }, (error, stdout, stderr) => {
        if (login && error?.code === 1) return reject(new Error(command + ' login'));
        if (error) return failed();
        resolve({ stdout, stderr });
      });
      child.stdin?.on('error', failed);
      child.stdin?.end(input);
    });
  }
  try {
    const result = await run(invoke, cwd);
    signal.throwIfAborted();
    return result.trim();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

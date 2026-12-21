import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// CLI가 자체 로그인 상태를 사용한다. 봇의 토큰이나 다른 API 키는 전달하지 않는다.
export function cliEnvironment(env) {
  const keys = ['PATH', 'HOME', 'CODEX_HOME', 'LANG', 'TMPDIR', 'USER', 'SYSTEMROOT'];
  return Object.fromEntries(keys.filter((key) => env[key]).map((key) => [key, env[key]]));
}

function invoke(args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('codex', args, options, (error, stdout, stderr) => {
      if (error) return reject(new Error('codex execution'));
      resolve(stdout + stderr);
    });
    child.stdin?.on('error', () => reject(new Error('codex input')));
    child.stdin?.end(input);
  });
}

export async function runCodex(env, system, input, signal) {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'qa-codex-'));
  try {
    const options = { cwd, env: cliEnvironment(env), signal, timeout: 120000, maxBuffer: 1024 * 1024 };
    const login = await invoke(['login', 'status'], { ...options, timeout: 10000 });
    if (!/^Logged in using ChatGPT\s*$/im.test(login)) throw new Error('codex login');
    const output = join(cwd, 'answer.txt');
    const args = [
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'web_search="disabled"',
      '--disable',
      'shell_tool',
      '--disable',
      'unified_exec',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'multi_agent',
      '--output-last-message',
      output,
      '-',
    ];
    await invoke(
      args,
      options,
      system + '\n제공된 JSON 자료만 사용한다. 파일 및 외부 도구 접근 금지.\n' + input,
    );
    signal.throwIfAborted();
    return (await readFile(output, 'utf8')).trim();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

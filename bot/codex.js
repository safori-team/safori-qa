import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withCli } from './cli.js';

export function codexSettings(env) {
  const model = env.CODEX_MODEL || 'gpt-6.3-astra';
  const effort = env.CODEX_REASONING_EFFORT || 'medium';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(model)) throw new Error('CODEX_MODEL');
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) throw new Error('CODEX_REASONING_EFFORT');
  return { model, effort };
}

export function runCodex(env, system, input, signal) {
  const { model, effort } = codexSettings(env);
  return withCli('codex', env, signal, async (invoke, cwd) => {
    const { stdout, stderr } = await invoke(['login', 'status']);
    const login = stdout + stderr;
    if (!/^Logged in using ChatGPT\s*$/im.test(login)) throw new Error('codex login');
    const output = join(cwd, 'answer.txt');
    const args = [
      'exec',
      '--ephemeral',
      '--model',
      model,
      '-c',
      'model_reasoning_effort=' + JSON.stringify(effort),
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
    await invoke(args, system + '\n제공된 JSON 자료만 사용한다. 파일 및 외부 도구 접근 금지.\n' + input);
    return readFile(output, 'utf8');
  });
}

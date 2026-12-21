import { withCli } from './cli.js';

const isolation = ['--safe-mode', '--restricted', '--strict-mcp-config'];

function parseOutput(text, error) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(error);
  }
}

export function runClaude(env, system, input, signal) {
  return withCli('claude', env, signal, async (invoke) => {
    const status = await invoke([...isolation, 'auth', 'status', '--json']);
    const auth = parseOutput(status.stdout, 'claude login');
    if (
      auth?.loggedIn !== true ||
      auth.authMethod !== 'claude.ai' ||
      auth.apiProvider !== 'firstParty' ||
      auth.apiKeySource ||
      !['pro', 'max', 'ultra', 'team', 'enterprise'].includes(auth.subscriptionType)
    )
      throw new Error('claude login');

    const args = [
      ...isolation,
      '--print',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--output-format',
      'json',
      '--system-prompt',
      system + '\n제공된 JSON 자료만 사용한다. 파일 및 외부 도구 접근 금지.',
    ];
    const { stdout } = await invoke(args, input);
    const reply = parseOutput(stdout, 'claude execution');
    if (
      reply?.type !== 'result' ||
      reply.subtype !== 'success' ||
      reply.is_error !== false ||
      typeof reply.result !== 'string' ||
      !reply.result.trim()
    )
      throw new Error('claude execution');
    return reply.result;
  });
}

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cliEnvironment } from './cli.js';

const disabled = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'multi_agent',
  'multi_agent_v2',
  'hooks',
  'browser_use',
  'computer_use',
  'shell_snapshot',
  'memories',
  'code_mode',
];
const input = (text) => [{ type: 'text', text, text_elements: [] }];

function turnFailure(info) {
  if (info === 'unauthorized') return 'codex login';
  if (info === 'modelNotFound') return 'codex model';
  if (info === 'contextWindowExceeded') return 'codex context';
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return 'codex limit';
  if (info === 'serverOverloaded') return 'codex overloaded';
  if (info && typeof info === 'object') {
    const status = Object.values(info)[0]?.httpStatusCode;
    if (Number.isInteger(status) && status >= 400 && status <= 599) return 'Codex ' + status;
  }
  return 'codex execution';
}

// 호출마다 별도 stdio 프로세스와 임시 스레드를 사용한다
// 추가 입력은 서버가 같은 턴 ID로 수락했다고 응답한 뒤에만 전달 완료로 취급한다
export function codexTurn({ env, cwd, signal, model, effort, instructions, request, onSteer }) {
  signal.throwIfAborted();
  const child = spawn(
    'codex',
    [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'web_search="disabled"',
      '-c',
      'mcp_servers={}',
      ...disabled.flatMap((feature) => ['--disable', feature]),
    ],
    { cwd, env: cliEnvironment(env, 'codex'), stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let threadId,
    turnId,
    answer,
    closed = false,
    sequence = 3,
    bytes = 0;
  const result = Promise.withResolvers();
  const timeout = setTimeout(() => finish('codex timeout'), 120000);
  function send(method, params, id) {
    if (!closed) child.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  }
  function finish(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    onSteer(null);
    for (const settle of pending.values()) settle(false);
    pending.clear();
    lines.close();
    child.stdin.end();
    child.kill();
    if (reason) result.reject(new Error(reason));
    else result.resolve(answer);
  }
  function abort() {
    if (turnId) send('turn/interrupt', { threadId, turnId }, ++sequence);
    finish('codex execution');
  }
  function steer(text) {
    if (closed || signal.aborted) return Promise.resolve(false);
    const id = ++sequence;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(false);
      }, 5000);
      pending.set(id, (accepted) => {
        clearTimeout(timer);
        resolve(accepted);
      });
      send(
        'turn/steer',
        { threadId, expectedTurnId: turnId, input: input(JSON.stringify({ request: text })) },
        id,
      );
    });
  }
  const fail = () => finish('codex execution');
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('close', fail);
  signal.addEventListener('abort', abort, { once: true });
  lines.on('line', (line) => {
    if (closed) return;
    bytes += Buffer.byteLength(line);
    if (bytes > 4 * 1024 * 1024) return fail();
    try {
      const { id, method, params, result, error } = JSON.parse(line);
      // 서버가 요구하는 도구 실행과 권한 승인은 지원하지 않는다
      if (method && id != null) return fail();
      if (pending.has(id)) {
        pending.get(id)(!error && result?.turnId === turnId);
        pending.delete(id);
        return;
      }
      if (error) return fail();
      if (id === 1) {
        send('initialized');
        send(
          'thread/start',
          {
            model,
            cwd,
            ephemeral: true,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            environments: [],
            developerInstructions: instructions,
          },
          2,
        );
      } else if (id === 2) {
        threadId = result.thread.id;
        if (
          !threadId ||
          result.approvalPolicy !== 'never' ||
          result.sandbox?.type !== 'readOnly' ||
          result.sandbox.networkAccess !== false
        )
          return fail();
        send('turn/start', { threadId, effort, input: input(request) }, 3);
      } else if (id === 3) {
        turnId = result.turn.id;
        if (!turnId) return fail();
        onSteer(steer);
      } else if (threadId && turnId && params?.threadId === threadId) {
        if (method === 'item/completed' && params.turnId === turnId) {
          const item = params.item;
          if (item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer'))
            answer = item.text;
        }
        if (method === 'turn/completed' && params.turn.id === turnId) {
          if (params.turn.status !== 'completed')
            return finish(turnFailure(params.turn.error?.codexErrorInfo));
          finish(answer?.trim() ? null : 'empty answer');
        }
      }
    } catch {
      fail();
    }
  });
  send(
    'initialize',
    {
      clientInfo: { name: 'safori_qa', title: 'Safori QA', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    },
    1,
  );
  return result.promise;
}

import { isCloudflareCheck } from './cloudflare.js';
import { command, intent, scrub } from './policy.js';

// Discord 입력 표시는 10초 뒤 사라진다. 중간 안내를 보낸 직후에도 다시 표시한다.
const typingRefreshMs = 8000;
function showTyping(discord, threadId, signal) {
  let timer;
  let pending = false;
  const pulse = async () => {
    const id = threadId();
    if (!id || !discord.typing || signal.aborted || pending) return;
    pending = true;
    try {
      await discord.typing(id, signal);
    } catch {
      // 상태 표시 권한이나 네트워크 지연이 작업을 중단시키면 안 된다.
    } finally {
      pending = false;
    }
  };
  const stop = () => {
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
  };
  const restart = () => {
    if (signal.aborted || !discord.typing) return;
    clearInterval(timer);
    void pulse();
    timer = setInterval(pulse, typingRefreshMs);
    timer.unref?.();
  };
  signal.addEventListener('abort', stop, { once: true });
  restart();
  return { stop, restart };
}
const progress = {
  answer: '답변 작성 중',
  review: 'PR 검토 중',
  inspect: '코드 확인 중',
  change: '변경안 준비 중',
};

function status(task) {
  return [task.state, task.reason, task.pr?.url, task.pending && '발행 확인 필요']
    .filter(Boolean)
    .join(' · ');
}
const stopped = (task) => task?.state === 'stopped' || task?.state === 'done';

export function createTasks({
  store,
  discord,
  models,
  work,
  repo,
  repositories,
  readCloudflare,
  openaiLabel = 'OpenAI',
  autoFix = false,
}) {
  const queues = new Map();
  const active = new Map();
  const waiting = new Map();

  function cancel(thread) {
    const current = active.get(thread);
    current?.abort();
    for (const queued of waiting.get(thread) ?? []) queued.abort();
    waiting.delete(thread);
    queues.delete(thread);
  }

  async function control(task, event, action) {
    const reply = (message) => discord.send(task.thread, message);
    if (action === 'status') return reply(status(task));
    if (!event.operator && (task.incident || event.actor !== task.owner))
      return reply('담당자 권한이 필요합니다.');
    if (task.state === 'done') return reply('종료된 작업입니다. 새 스레드에서 시작해 주세요.');
    if (action === 'resume') {
      if (!['stopped', 'handoff'].includes(task.state)) return reply('중단된 작업이 없습니다.');
      task.state = 'ready';
      task.waiting = null;
      task.reason = '재개했습니다. 이어서 할 일을 적어 주세요.';
    } else if (action === 'ack') {
      if (!task.incident) return reply('인수할 장애가 없습니다.');
      task.owner = event.actor;
      task.incident.ack = true;
      task.reason = '담당자가 인수했습니다.';
    } else {
      if (action === 'done' && task.incident && !task.incident.recovered)
        return reply('복구 신호를 확인한 뒤 종료할 수 있습니다.');
      cancel(task.thread);
      task.state = action === 'stop' ? 'stopped' : 'done';
      task.version++;
      task.reason = action === 'stop' ? '작업을 중단했습니다.' : '작업을 종료했습니다.';
      if (action === 'done') store.unlink(task.thread);
    }
    store.save(task);
    store.record(task.thread, { action, actor: event.actor, version: task.version });
    return reply(status(task));
  }

  async function processEvent(event, controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60000)]);
    let thread = event.thread;
    let task = thread && store.get(thread);
    const text = scrub(event.text);
    const reply = (message) => discord.send(thread || event.id, message);
    const fast = command(text);
    if (task && fast) return control(task, event, fast);
    if (text !== event.text)
      return reply('민감한 정보가 포함되어 처리하지 않았습니다. 내용을 지운 뒤 다시 요청해 주세요.');
    if (task?.waiting && task.waiting !== event.actor) return;
    if (/^(?:\s*>|[“"‘'\x60]).*$/su.test(text)) return;
    const question =
      !event.auto &&
      !!thread &&
      !event.mentionsOthers &&
      /[?？]|(?:나요|까요|니|는지|어때|가능해|알려줘)[.!]*$/u.test(text);
    if (readCloudflare && thread && !event.auto && !event.mentionsOthers && isCloudflareCheck(text)) {
      if (!event.operator) return reply('Cloudflare 조회에는 운영자 권한이 필요합니다.');
      const typing = showTyping(discord, () => thread, signal);
      try {
        const result = await readCloudflare(signal);
        if (!signal.aborted) return reply(result);
      } finally {
        typing.stop();
      }
      return;
    }
    if (task?.state === 'done') {
      if (question) return reply('종료된 작업입니다. 새 스레드에서 시작해 주세요.');
      return;
    }
    const request = intent(text);
    if (event.auto && task?.incident?.recovered) return;
    const data = {
      request: text,
      repo,
      state: task?.state,
      history: task?.history ?? [],
      pr: task?.pr?.number,
      reviewNumber: task?.reviewNumber,
      incident: task?.incident?.evidence,
    };
    const typing = showTyping(discord, () => thread, signal);
    try {
      if (repositories) data.repo = await repositories.select(text, task, event);
      const decision = await models.decide(data, request.provider, signal);
      signal.throwIfAborted();
      if (decision.action === 'ignore') {
        if (!question) return;
        // 모호한 질문은 확인만 요청하고, 무시된 입력으로 도구를 실행하지 않는다.
        return reply('질문을 받았습니다. 어떤 대상에서 무엇을 확인할지 조금 더 알려 주세요.');
      }
      if (
        decision.pr &&
        decision.pr !== task?.pr?.number &&
        decision.pr !== task?.reviewNumber &&
        ![text, ...(task?.history ?? []).map((item) => item.request)].some((input) =>
          input.match(/\d+/g)?.includes(String(decision.pr)),
        )
      ) {
        throw new Error('unrequested PR');
      }
      if (['status', 'stop', 'resume', 'done', 'ack'].includes(decision.action)) {
        if (event.auto) return;
        if (decision.action === 'status') {
          if (task) return control(task, event, 'status');
          if (thread) return reply('이 스레드에는 진행 중인 작업이 없습니다. 확인할 대상을 알려 주세요.');
          return;
        }
        if (!thread || event.mentionsOthers) return;
        if (question || /지\s*마|지\s*말|하지\s*않/.test(text))
          return reply(
            '작업 상태를 변경하지 않았습니다. 상태 확인은 “진행 상황”, 중단은 “멈춰 줘”라고 입력하세요.',
          );
        if (!task) return reply('이 스레드에는 진행 중인 작업이 없습니다.');
        return control(task, event, decision.action);
      }
      if (stopped(task) || task?.state === 'handoff') return reply(status(task));
      if (!thread) thread = await discord.start(event.id);
      task ??= { thread, owner: event.actor, version: 0, history: [], state: 'ready' };
      if (data.repo) task.repo = data.repo;
      if (
        repositories &&
        !task.repo &&
        (decision.pr || ['review', 'change', 'inspect'].includes(decision.action))
      ) {
        decision.action = 'clarify';
        decision.question = '어느 저장소인가요? 저장소 이름이나 GitHub 링크를 적어 주세요.';
      }
      const record = (detail) => store.record(thread, { version: task.version, event: event.id, ...detail });
      function checkpoint() {
        signal.throwIfAborted();
        const saved = store.get(thread);
        if (saved && (stopped(saved) || saved.version > task.version)) throw new Error('stale task');
        if (saved?.incident) {
          if (task.pending && saved.incident.recovered) throw new Error('recovered');
          if (task.incident?.evidence?.sha && task.incident.evidence.sha !== saved.incident.evidence.sha)
            throw new Error('changed evidence');
          task.incident = saved.incident;
          task.owner = saved.owner;
        }
        store.save(task);
      }
      task.version++;
      task.state = 'running';
      task.reason = decision.reason;
      task.waiting = null;
      record({ action: decision.action, provider: decision.provider, reason: decision.reason });
      checkpoint();

      let result;
      if (decision.action === 'clarify') {
        task.state = 'waiting';
        task.waiting = event.auto ? null : event.actor;
        result = decision.question;
      } else {
        const change = decision.action === 'change';
        const automatic =
          event.auto && autoFix && task.incident?.evidence?.sha && task.incident.evidence.frame;
        if (event.auto && !automatic && change) {
          throw new Error('observation only');
        } else if (
          change &&
          !automatic &&
          (!request.write || !event.writer || (event.actor !== task.owner && !event.operator))
        ) {
          task.state = 'ready';
          result = '변경하지 않았습니다. 변경 권한이 있는 담당자가 원하는 수정 범위를 명시해 주세요.';
        } else {
          task.publish = !!(change && (automatic || request.publish || task.pr));
          const label = decision.provider === 'openai' ? openaiLabel : 'Claude';
          await reply('Gemini → ' + label + ' · ' + (progress[decision.action] ?? '처리 중') + '…');
          typing.restart();
          signal.throwIfAborted();
          result = await work({ task, decision, request: text, signal, checkpoint, record });
          task.state = 'ready';
        }
      }
      if (!result?.trim()) throw new Error('empty answer');
      const answer = scrub(result).slice(0, 1850);
      task.history.push({ request: text, answer, provider: decision.provider });
      task.history = task.history.slice(-8);
      checkpoint();
      return reply(answer);
    } catch (error) {
      if (controller.signal.aborted) return;
      const selectionErrors = {
        'unknown repo': '설치된 조직의 저장소 이름이나 링크를 확인해 주세요.',
        'multiple repos': '한 스레드에서 저장소 하나만 지정해 주세요.',
        'different repo': '이 스레드의 대상은 고정되어 있습니다. 다른 저장소는 새 스레드에서 요청해 주세요.',
        'private repo': '비공개 저장소는 봇을 초대한 비공개 스레드에서 요청해 주세요.',
        'repository list': 'GitHub 저장소 목록을 조회하지 못했습니다. 설치 권한을 확인해 주세요.',
      };
      if (Object.hasOwn(selectionErrors, error.message)) return reply(selectionErrors[error.message]);
      if (task) {
        const last = store.get(thread) ?? task;
        if (stopped(last)) return;
        last.state = 'handoff';
        last.reason = '자동 처리를 보류했습니다. 작업 범위와 검증 상태를 확인해 주세요.';
        store.save(last);
        store.record(thread, { event: event.id, action: 'handoff' });
      }
      const detail = {
        'claude login': '봇 실행 계정에서 claude auth login --claudeai로 Claude 구독에 로그인해 주세요.',
        'claude execution': 'Claude Code 실행에 실패했습니다. CLI 버전과 구독 한도를 확인해 주세요.',
        'codex login': '봇을 실행하는 계정에서 codex login으로 ChatGPT에 로그인해 주세요.',
        'codex execution': '로컬 Codex CLI 실행에 실패했습니다. 설치와 구독 한도를 확인해 주세요.',
        provider: '요청한 실행 모델이 설정되지 않았습니다.',
        'changed head': 'PR에 다른 커밋이 있거나 봇의 Draft PR이 아닙니다.',
        'changed base': '기준 브랜치가 변경되었습니다.',
        'tests failed': '격리 테스트에 실패했습니다.',
        'not reproduced': '회귀 테스트로 장애를 재현하지 못했습니다.',
        'missing regression': '배포 근거나 독립 회귀 테스트가 부족합니다.',
        'decision denied': 'Gemini가 발행을 보류했거나 근거가 일치하지 않습니다.',
        'verifier unavailable': '검증기 실행에 실패했습니다.',
        'publication uncertain': '기존 발행 결과를 확인하지 못했습니다.',
        'invalid edit': '허용된 변경 범위를 벗어났습니다.',
      };
      const reason = Object.hasOwn(detail, error.message)
        ? detail[error.message]
        : '모델 연결, 권한 또는 검증 결과를 확인해 주세요.';
      return reply(
        '처리를 보류했습니다. ' + reason + (task ? ' 확인 후 “재개해 줘”로 다시 열 수 있습니다.' : ''),
      );
    } finally {
      typing.stop();
    }
  }

  function receive(event) {
    if (!event || store.seen('discord:' + event.id)) return;
    const key = event.thread || event.id;
    const action = command(event.text);
    if (event.thread && ['stop', 'status', 'ack'].includes(action)) {
      const task = store.get(key);
      if (task) return control(task, event, action);
      if (action === 'status')
        return discord.send(
          key,
          active.has(key) ? '요청을 분류하고 있습니다.' : '이 스레드에는 진행 중인 작업이 없습니다.',
        );
      if (action === 'stop' && active.get(key)?.actor === event.actor) {
        cancel(key);
        return discord.send(key, '작업을 중단했습니다.');
      }
    }
    const previous = queues.get(key);
    const controller = new AbortController();
    controller.actor = event.actor;
    if (!waiting.has(key)) waiting.set(key, new Set());
    waiting.get(key).add(controller);
    const job = (previous?.job ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (controller.signal.aborted) return;
        waiting.get(key).delete(controller);
        if (!waiting.get(key).size) waiting.delete(key);
        active.set(key, controller);
        try {
          await processEvent(event, controller);
        } finally {
          if (active.get(key) === controller) active.delete(key);
          if (queues.get(key)?.job === job) queues.delete(key);
        }
      });
    queues.set(key, { job, controller });
    return job;
  }
  return { receive };
}

import { isCloudflareCheck } from './cloudflare.js';
import { monitoringTargets } from './monitoring.js';
import { command, delivery, intent, plan, scrub } from './policy.js';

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

// 원격 응답 본문과 CLI 출력은 Discord와 오류 기록에 남기지 않는다
const failures = {
  'unknown repo': '설치된 조직의 저장소 이름이나 링크를 확인해 주세요',
  'multiple repos': '한 스레드에서 저장소 하나만 지정해 주세요',
  'different repo': '다른 저장소는 새 스레드에서 요청해 주세요',
  'private repo': '비공개 저장소는 봇을 초대한 비공개 스레드에서 요청해 주세요',
  'repository list': 'GitHub 저장소 목록과 앱 설치 권한을 확인해 주세요',
  'claude login': '봇 실행 계정에서 claude auth login --claudeai로 로그인해 주세요',
  'claude execution': 'Claude Code를 실행하지 못했습니다\nCLI 버전과 구독 한도를 확인해 주세요',
  'codex login': '봇 실행 계정에서 codex login으로 ChatGPT에 로그인해 주세요',
  'codex execution': 'Codex CLI를 실행하지 못했습니다\n설치 상태와 구독 한도를 확인해 주세요',
  'codex timeout': 'Codex가 2분 안에 응답하지 않았습니다',
  'codex model': 'Codex에서 CODEX_MODEL에 지정한 모델을 찾지 못했습니다',
  'codex limit': 'Codex 사용량 또는 요청 한도에 도달했습니다',
  'codex context': 'Codex 입력 한도를 초과했습니다\n확인 범위를 줄여 주세요',
  'codex overloaded': 'Codex 서버가 혼잡합니다\n잠시 후 다시 요청해 주세요',
  provider: '요청한 실행 모델이 설정되지 않았습니다',
  'empty answer': '실행 모델의 답변이 비어 있습니다',
  'model response': '실행 모델의 응답 형식을 확인해 주세요',
  'changed head': 'PR에 다른 커밋이 있거나 봇의 Draft PR이 아닙니다',
  'changed base': '기준 브랜치가 변경되었습니다',
  'different PR': '다른 PR은 새 스레드에서 요청해 주세요',
  'tests failed': '격리 테스트에 실패했습니다',
  'not reproduced': '회귀 테스트로 장애를 재현하지 못했습니다',
  'missing regression': '배포 근거나 독립 회귀 테스트가 부족합니다',
  'verifier unavailable': '검증기 실행에 실패했습니다',
  'publication uncertain': '기존 발행 결과를 확인하지 못했습니다',
  'invalid edit': '허용된 변경 범위를 벗어났습니다',
  'edit mismatch': '수정할 원문이 일치하지 않거나 여러 곳에 있습니다',
  'file selection': '선택한 파일이 허용된 조회 범위를 벗어났습니다',
  'sensitive file': '민감한 정보가 있는 파일은 조회할 수 없습니다',
  'review unavailable': '검토 가능한 변경 파일이 없거나 PR이 변경되었습니다',
  recovered: '복구 신호를 받아 변경을 중단했습니다',
};

function failure(error, stage) {
  if (Object.hasOwn(failures, error.message)) return failures[error.message];
  const http = /^(OpenAI|Codex|Claude|github) (\d{3})$/.exec(error.message);
  if (http) {
    const [, service, code] = http;
    const hint = { 401: '인증 정보', 403: '접근 권한', 404: '요청 대상', 429: '요청 한도' }[code];
    return service + ' 요청 실패 (HTTP ' + code + ')' + (hint ? ' · ' + hint + ' 확인 필요' : '');
  }
  if (error.name === 'TimeoutError') return stage + ' 시간 초과';
  if (error instanceof SyntaxError) return stage + ' 단계에서 JSON 응답을 읽지 못했습니다';
  if (error.message === 'fetch failed') return stage + ' 단계에서 외부 서비스에 연결하지 못했습니다';
  return stage + ' 단계에서 오류가 발생했습니다';
}

export function createTasks({
  store,
  discord,
  models,
  work,
  repo,
  repositories,
  readCloudflare,
  readGrafana,
  readSentry,
  openaiLabel = 'OpenAI',
  autoFix = false,
}) {
  const sessions = new Map();
  const readers = { grafana: readGrafana, sentry: readSentry };

  function cancel(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    for (const job of session.jobs) job.controller.abort();
  }

  function respond(event, message) {
    if (!event.thread && discord.replyRoot) return discord.replyRoot(event.id, message);
    return discord.send(event.thread || event.id, message);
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

  // 별도 질문은 저장된 작업과 PR을 건드리지 않는다
  async function answerNow(event, job, current) {
    const { signal } = job;
    const { text } = event;
    const request = job.request;
    const sameActor = current?.actor === event.actor;
    const compatible = sameActor && (!request.provider || request.provider === current.provider);
    if (compatible && current.steer && request.action === 'answer') {
      const accepted = await current.steer(text);
      if (signal.aborted) return;
      if (accepted) {
        current.additions.push(text);
        return respond(event, '진행 중인 Codex 작업에 전달했습니다');
      }
    }
    const data = { request: text };
    if (sameActor) data.ongoingRequest = current.text;
    if (job.previousAnswer) data.history = [job.previousAnswer];
    job.provider = models.select(request.provider || (sameActor && current.provider));
    const result = await models.execute(
      job.provider,
      '현재 질문에 바로 답한다. 저장소, 외부 서비스, 다른 작업에 접근하거나 변경했다고 주장하지 않는다.',
      data,
      signal,
      (steer) => {
        job.steer = steer;
      },
    );
    signal.throwIfAborted();
    if (!result?.trim()) throw new Error('empty answer');
    const answer = scrub(result).slice(0, 1850);
    if (event.memberOnly && job.serial) job.answer = { request: [text, ...job.additions].join('\n'), answer };
    return respond(event, answer);
  }

  async function processEvent(event, job, current, read) {
    const { signal, controller } = job;
    const { text } = event;
    let thread = event.thread;
    let task;
    let started = false;
    let stage = '요청 처리';
    const reply = (message) => respond({ ...event, thread }, message);
    const typing = showTyping(discord, () => thread, signal);
    try {
      if (read) {
        stage = '상태 조회';
        const result = await read(signal);
        if (!signal.aborted) return reply(result);
        return;
      }
      if (event.memberOnly || !job.serial) {
        stage = '답변 작성';
        return await answerNow(event, job, current);
      }
      task = thread && store.get(thread);
      if (task?.waiting && task.waiting !== event.actor)
        return event.mentioned ? await answerNow(event, job) : undefined;
      if (task?.state === 'done') return reply('종료된 작업입니다\n새 스레드에서 시작해 주세요');
      if (task?.state === 'handoff' && event.mentioned && job.request.action === 'answer')
        return await answerNow(event, job);
      if (stopped(task) || task?.state === 'handoff') return reply(status(task));
      if (event.auto && task?.incident?.recovered) return;

      const decision = plan(text, task, job.request);
      const change = decision.action === 'change';
      const automatic =
        event.auto && autoFix && task?.incident?.evidence?.sha && task.incident.evidence.frame;
      if (
        change &&
        !automatic &&
        (event.auto || !event.writer || (task && task.owner !== event.actor && !event.operator))
      )
        return reply('변경 권한이 있는 담당자가 수정 범위를 명시해 주세요');
      decision.provider = models.select(decision.provider);
      job.provider = decision.provider;
      const needsRepo = decision.action !== 'answer' || task?.pr || task?.reviewNumber || task?.repo;
      stage = 'GitHub 저장소 확인';
      const selected = repositories && needsRepo ? await repositories.select(text, task, event) : repo;
      signal.throwIfAborted();
      stage = 'Discord 스레드 생성';
      if (!thread) {
        try {
          thread = await discord.start(event.id);
        } catch (error) {
          if (event.mentioned && decision.action === 'answer' && error.code === 50013) {
            stage = '답변 작성';
            return await answerNow(event, job);
          }
          throw error;
        }
      }
      signal.throwIfAborted();
      task ??= { thread, owner: event.actor, version: 0, history: [], state: 'ready' };
      if (selected) task.repo = selected;
      let question;
      if (repositories && needsRepo && !task.repo)
        question = change
          ? '저장소 이름과 함께 수정 요청을 다시 적어 주세요'
          : '어느 저장소인가요? 저장소 이름이나 GitHub 링크를 적어 주세요';
      else if (decision.action === 'review' && !decision.pr && !task.pr && !task.reviewNumber)
        question = '검토할 PR 번호를 알려 주세요';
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
      task.reason = question || progress[decision.action];
      task.waiting = null;
      delete task.followUp;
      record({
        action: question ? 'clarify' : decision.action,
        provider: decision.provider,
        reason: task.reason,
      });
      checkpoint();
      started = true;
      let result;
      if (question) {
        task.state = 'waiting';
        task.waiting = event.auto ? null : event.actor;
        if (!change) task.followUp = decision;
        result = question;
      } else {
        task.publish = !!(change && !event.auto && (decision.publish || task.pr));
        const label = decision.provider === 'openai' ? openaiLabel : 'Claude';
        stage = 'Discord 진행 안내';
        await reply(label + ' · ' + progress[decision.action] + '…');
        typing.restart();
        signal.throwIfAborted();
        stage = progress[decision.action];
        result = await work({
          task,
          decision,
          request: text,
          signal,
          checkpoint,
          record,
          onSteer: (steer) => {
            job.steer = steer;
          },
        });
        task.state = 'ready';
        task.reason = '요청 처리 완료';
      }
      if (!result?.trim()) throw new Error('empty answer');
      const answer = scrub(result).slice(0, 1850);
      task.history.push({
        request: [text, ...job.additions].join('\n'),
        answer,
        provider: decision.provider,
      });
      task.history = task.history.slice(-8);
      checkpoint();
      return reply(answer);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = failure(error, stage);
      let handoff = false;
      if (started) {
        const last = store.get(thread) ?? task;
        if (stopped(last) || last.version !== task.version) return;
        handoff = !!(last.incident || last.pending || job.request.write);
        last.state = handoff ? 'handoff' : 'ready';
        last.reason = reason;
        store.save(last);
      }
      store.record(thread || event.id, {
        event: event.id,
        action: handoff ? 'handoff' : 'error',
        stage,
        reason,
      });
      return reply(reason + (handoff ? '\n확인 후 “재개해 줘”로 다시 열 수 있습니다' : ''));
    } finally {
      typing.stop();
    }
  }

  function receive(raw) {
    if (!raw || store.seen('discord:' + raw.id)) return;
    const { text, queued } = delivery(raw.text);
    const event = { ...raw, text };
    const reply = (message) => respond(event, message);
    if (text !== scrub(text))
      return reply('민감한 정보가 포함되어 처리하지 않았습니다\n내용을 지운 뒤 다시 요청해 주세요');
    if (/^(?:\s*>|[“"‘'\x60])/u.test(text) || (event.mentionsOthers && !event.mentioned)) return;
    if (!text) return reply('봇을 멘션한 뒤 “Grafana 분석해 줘”처럼 질문을 함께 적어 주세요');
    if (!event.mentioned && /^(?:고마워|감사합니다|ㅇㅋ|네|넵|ㅎㅎ|ㅋㅋ)[.!~]*$/u.test(text)) return;
    const thread = event.thread || event.id;
    // 일반 멤버의 질문과 중단은 같은 스레드에서도 작성자별로 분리한다
    const key = event.memberOnly ? (event.thread || 'channel') + ':' + event.actor : thread;
    const session = sessions.get(key) ?? { jobs: new Set() };
    const action = command(text);
    if (action) {
      const task = !event.memberOnly && event.thread && store.get(thread);
      if (task) return control(task, event, action);
      if (action === 'status' && session.jobs.size) return reply('요청을 처리하고 있습니다');
      if (
        action === 'stop' &&
        (session.primary?.actor === event.actor || (event.memberOnly && session.jobs.size))
      ) {
        cancel(key);
        return reply('작업을 중단했습니다');
      }
      return reply('이 스레드에는 진행 중인 작업이 없습니다');
    }

    let read;
    if (!event.auto) {
      const checks = monitoringTargets(text)
        .map((name) => readers[name])
        .filter(Boolean);
      if (checks.length) {
        read = async (signal) => (await Promise.all(checks.map((check) => check(signal)))).join('\n\n');
      } else if (readCloudflare && isCloudflareCheck(text)) {
        if (!event.operator) return reply('Cloudflare 조회에는 운영자 권한이 필요합니다');
        read = readCloudflare;
      }
    }
    const request = intent(text);
    if (!read && event.memberOnly && request.action !== 'answer')
      return reply(
        '저장소 작업은 등록된 사용자만 요청할 수 있습니다\n일반 질문이나 Grafana·Sentry 조회를 요청해 주세요',
      );
    const controller = new AbortController();
    const job = {
      actor: event.actor,
      text,
      controller,
      additions: [],
      request,
      provider: request.provider,
    };
    // 명시적으로 대기한 요청은 먼저 시작한 독립 답변과 조회도 끝난 뒤 실행한다
    const ordered = !read && (request.action !== 'answer' || event.auto);
    // 일반 멤버가 대기시킨 후속 질문에는 본인이 요청한 직전 답변만 메모리에서 전달한다
    const prior = queued && event.memberOnly && [...session.jobs].findLast((active) => active.serial);
    const previous =
      queued && session.jobs.size
        ? Promise.allSettled(Array.from(session.jobs, (active) => active.done))
        : ordered && session.tail;
    job.serial = !read && (!session.tail || ordered || queued);
    const run = async () => {
      if (previous) await previous.catch(() => {});
      if (controller.signal.aborted) return;
      if (prior?.answer) job.previousAnswer = prior.answer;
      const current = session.primary;
      if (job.serial) session.primary = job;
      job.signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60000)]);
      try {
        await processEvent(event, job, current, read);
      } finally {
        if (session.primary === job) session.primary = null;
        if (session.tail === job.done) session.tail = null;
        session.jobs.delete(job);
        if (!session.jobs.size && sessions.get(key) === session) sessions.delete(key);
      }
    };
    sessions.set(key, session);
    session.jobs.add(job);
    job.done = run();
    if (job.serial || queued) session.tail = job.done;
    return job.done;
  }
  return { receive };
}

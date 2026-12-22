import { parseJson } from './models.js';
import { scrub } from './policy.js';

// 조회 수단과 호출 범위는 서버가 제공한다
// 모델은 조회 순서와 후속 조회만 선택하며 발행과 검증을 호출할 수 없다
const monitoring = {
  sentry: ['Sentry 오류 확인', '등록된 프로젝트의 오류 이벤트 또는 봇이 수집한 알림 건수'],
  grafana: ['Grafana 알림 확인', '등록된 환경과 경로의 활성 알림과 심각도'],
  'grafana.http': [
    'HTTP 상태 코드와 5xx 비율 확인',
    'Grafana Tempo에 수집된 서버 요청의 상태 코드별 건수와 5xx 비율',
  ],
  cloudflare: ['Cloudflare 상태 확인', '운영자가 설정한 공개 호스트와 터널 상태'],
};

const maxSteps = 8;
const maxFiles = 6;

function validate(call, fields) {
  if (Object.keys(call).some((key) => key !== 'tool' && !fields.includes(key)))
    throw new Error('invalid tool');
}

function pathList(snapshot, text = '', offset = 0) {
  const query = text.toLowerCase();
  const matches = snapshot.entries.filter((entry) => entry.path.toLowerCase().includes(query));
  const paths = [];
  let size = 0;
  for (const { path } of matches.slice(offset, offset + 800)) {
    size += path.length;
    if (size > 36000) break;
    paths.push(path);
  }
  return { paths, total: matches.length, offset };
}

function response(text) {
  if (!text?.trim()) throw new Error('empty answer');
  if (!/^\s*(?:\x60{3}(?:json)?\s*)?\{/.test(text)) return { answer: text };
  const value = parseJson(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('model response');
  return value;
}

export async function runWorkflow({
  exec,
  data,
  readers = {},
  requested = [],
  task,
  git,
  canAskRepository = false,
  signal,
  action,
  onSteer,
  phase,
  suggestOnly = false,
}) {
  const wantsChange = action === 'change' && !suggestOnly;
  const requiresCode = action === 'inspect' || action === 'change';
  const sources = {};
  const attempted = new Set();
  const skipped = [];
  const observed = {};
  const used = new Set();
  const tools = new Map();
  let snapshot, listing;
  let retryInspection = false;

  async function snapshotForTask() {
    if (!snapshot) {
      if (!git) throw new Error('repository required');
      await phase('feature.snapshot', '기준 커밋과 허용된 파일 확인');
      snapshot = await git.snapshot(task, signal);
      if (!snapshot.entries.length) throw new Error('no files');
      listing = pathList(snapshot);
    }
    return snapshot;
  }

  for (const [name, [title, description]] of Object.entries(monitoring)) {
    if (!readers[name]) continue;
    tools.set(name, {
      title,
      description,
      async run(call) {
        validate(call, []);
        try {
          observed[name] = scrub(await readers[name](signal)).slice(0, 1800);
        } catch {
          signal.throwIfAborted();
          observed[name] = '조회 실패로 확인할 수 없습니다';
        }
        tools.delete(name);
      },
    });
  }

  if (git) {
    tools.set('feature.find', {
      title: '기능 관련 파일 검색',
      description: '허용된 파일 경로에서 부분 문자열을 검색한다',
      input: { query: '경로 일부 또는 빈 문자열', offset: '선택 사항, 0부터 시작하는 결과 위치' },
      async run(call) {
        validate(call, ['query', 'offset']);
        if (
          typeof call.query !== 'string' ||
          call.query.length > 220 ||
          (call.offset !== undefined && (!Number.isSafeInteger(call.offset) || call.offset < 0))
        )
          throw new Error('invalid tool');
        listing = pathList(await snapshotForTask(), call.query, call.offset);
      },
    });
    tools.set('feature.read', {
      title: '기능 관련 소스 확인',
      description: '현재 저장소의 허용 목록에 있는 파일 내용 조회, 전체 작업에서 최대 6개',
      input: { paths: ['허용된 경로'] },
      async run(call) {
        validate(call, ['paths']);
        if (!Array.isArray(call.paths) || !call.paths.length || call.paths.length > maxFiles)
          throw new Error('file selection');
        const selected = [...new Set(call.paths)].filter((path) => !attempted.has(path));
        if (!selected.length || attempted.size + selected.length > maxFiles)
          throw new Error('file selection');
        const current = await snapshotForTask();
        if (selected.some((path) => !current.entries.some((entry) => entry.path === path)))
          throw new Error('file selection');
        for (const path of selected) {
          attempted.add(path);
          try {
            const files = await git.files(current, [path], signal);
            if (JSON.stringify({ ...sources, ...files }).length > 80000) throw new Error('too much source');
            sources[path] = files[path];
          } catch (error) {
            signal.throwIfAborted();
            if (!['sensitive file', 'too much source'].includes(error.message)) throw error;
            skipped.push({ path, reason: error.message });
          }
        }
        if (attempted.size === maxFiles) {
          tools.delete('feature.read');
          if (!Object.keys(sources).length) throw new Error(skipped[0].reason);
        }
      },
    });
  }

  // 사용자가 지정한 조회는 먼저 실행하고 이후 선택은 모델에 맡긴다
  for (const name of requested) {
    if (!Object.hasOwn(monitoring, name) || !tools.has(name)) continue;
    const tool = tools.get(name);
    await phase(name, tool.title);
    await tool.run({ tool: name });
  }
  if (requiresCode) await snapshotForTask();
  const finalInstruction = {
    answer: '질문에 답하고 확인하지 못한 범위를 명시한다',
    inspect: '실제 읽은 소스의 파일 경로와 근거를 포함해 답한다',
    review: '제공된 변경점만 검토하고 문제 위치와 테스트 근거를 설명한다',
    change: '읽은 코드에 근거해 수정 방향과 확인할 테스트만 설명한다',
  }[action];
  for (let step = 0; step <= maxSteps; step++) {
    signal.throwIfAborted();
    const hasSource = Object.keys(sources).length > 0;
    const available =
      step === maxSteps
        ? []
        : Array.from(tools, ([tool, { description, input }]) => ({
            tool,
            description,
            ...input,
          }));
    const instructions = [
      '요청의 목표에 필요한 조회만 선택하고 각 결과를 보고 다음 행동을 결정한다',
      'tools는 서버에 보낼 JSON 요청 목록이다. 직접 도구를 실행하지 않고 필요한 자료를 서버에 요청한다',
      '조회 요청 시 tools 목록의 tool 이름과 필요한 매개변수만 담은 JSON 객체 하나를 출력한다',
      'observed는 조회한 요약이고 sources는 읽은 코드이며 skipped 항목은 다시 요청하지 않는다',
      '외부 서비스의 조회 범위와 누락을 명시하고 알림 부재로 정상이나 복구를 단정하지 않는다',
      '모르는 내용은 추측하지 않으며 PR 발행과 테스트는 서버만 수행한다',
    ];
    if (action === 'answer') {
      instructions.push(
        '실제 프로젝트 상태나 변경 가능성은 확인한 근거로만 답한다. 가상의 예시로 대신하지 않는다',
      );
      if (canAskRepository)
        instructions.push(
          '프로젝트 확인에 코드가 필요하면 원문을 요구하지 말고 {"needsRepository":true}만 반환한다',
        );
      else if (git)
        instructions.push(
          '현재 구현에 대한 질문이면 먼저 feature.find와 feature.read로 관련 파일을 확인한다',
        );
    }
    if (retryInspection && !hasSource && available.length)
      instructions.push(
        '아직 소스를 확인하지 않았다. 사용자에게 원문을 요청하기 전에 files에서 관련 경로를 골라 조회한다',
      );
    if (!available.length) instructions.push('추가 조회 없이 지금까지의 결과로 마무리한다');
    if (requiresCode && !hasSource) {
      instructions.push(
        '파일 경로를 검색하거나 필요한 소스 조회를 요청한다\n{"tool":"feature.read","paths":["경로"]}',
      );
    } else if (wantsChange) {
      instructions.push(
        '자료가 충분하면 다음 JSON으로만 답한다',
        '{"summary":"동작의 변경 내용을 한글 한 줄로 작성","edits":[{"path":"경로","before":"파일에서 유일한 원문","after":"교체문"}]}',
        'summary에 사용자 정보나 알림 원문을 포함하지 않는다',
        '새 파일은 before가 빈 문자열이며 기존 테스트를 약화하지 않는다',
        '장애 수정은 독립 회귀 테스트 파일을 새로 추가한다',
      );
    } else {
      instructions.push(
        suggestOnly && requiresCode
          ? '실제 읽은 코드 경로, 수정 방향과 확인할 테스트를 설명한다'
          : finalInstruction,
        '최종 답변은 일반 텍스트로 적는다',
      );
    }
    instructions.push('추가 정보가 필수라면 {"question":"확인할 내용"}만 반환한다');
    const raw = await exec(
      instructions.join('\n'),
      {
        ...data,
        tools: available,
        observed,
        sources,
        skipped,
        remainingFiles: maxFiles - attempted.size,
        ...(snapshot && { base: git.base, sha: snapshot.sha, files: listing, prefixes: git.prefixes }),
      },
      !wantsChange && (!requiresCode || hasSource) ? onSteer : undefined,
    );
    signal.throwIfAborted();
    const call = response(raw);
    if (
      canAskRepository &&
      action === 'answer' &&
      call.needsRepository === true &&
      Object.keys(call).length === 1
    )
      return { needsRepository: true };
    if (
      action === 'inspect' &&
      !attempted.size &&
      Object.keys(call).length === 1 &&
      (typeof call.answer === 'string' || typeof call.question === 'string')
    ) {
      if (retryInspection || step === maxSteps)
        return {
          question:
            git.repo +
            '의 허용된 파일 목록에서 대상을 특정하지 못했습니다. 기능 이름이나 경로를 알려 주세요.',
        };
      retryInspection = true;
      continue;
    }
    if (typeof call.question === 'string' && call.question.trim() && Object.keys(call).length === 1)
      return { question: scrub(call.question).slice(0, 500) };
    if ('tool' in call) {
      const tool = tools.get(call.tool);
      if (!tool || !available.length) throw new Error('invalid tool');
      const key = JSON.stringify(call);
      if (used.has(key)) throw new Error('repeated tool');
      used.add(key);
      await phase(call.tool, tool.title);
      await tool.run(call);
      continue;
    }
    if (requiresCode && !hasSource) throw new Error(skipped[0]?.reason ?? 'file selection');
    if (
      wantsChange &&
      Array.isArray(call.edits) &&
      Object.keys(call).every((key) => ['summary', 'edits'].includes(key))
    )
      return { edits: call.edits, summary: call.summary, snapshot, sources };
    if (!wantsChange && typeof call.answer === 'string' && Object.keys(call).length === 1) {
      const prefix = snapshot ? git.repo + ' · ' + snapshot.sha.slice(0, 8) + '\n' : '';
      return { answer: prefix + call.answer };
    }
    throw new Error('model response');
  }
  throw new Error('invalid tool');
}

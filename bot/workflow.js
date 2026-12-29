import { parseJson } from './models.js';
import { scrub } from './policy.js';
import { allowed } from './github.js';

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
const commandShape = /"(?:tool|tools|tool_calls?|function_call|command|edits?|patch|changes|publish)"\s*:/i;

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

function searchTerms(request, repo) {
  const words = new Set(request.replaceAll('-', '').match(/[a-z][a-z0-9_]{2,}/g) ?? []);
  for (const part of repo?.toLowerCase().replaceAll('-', '').split('/') ?? []) words.delete(part);
  for (const [label, aliases] of Object.entries({
    통계: ['stats', 'statistics'],
    기록: ['record', 'history'],
    일기: ['diary', 'diaries'],
    로그인: ['login', 'signin'],
    음성: ['voice', 'audio'],
    채팅: ['chat'],
    알림: ['notification', 'push'],
    검색: ['search'],
    회원가입: ['signup'],
    상담: ['chat', 'session'],
    감정: ['emotion'],
    질문: ['question'],
    주간: ['week'],
    월간: ['month'],
    일지: ['journal'],
  })) {
    if (request.includes(label) || aliases.some((alias) => words.has(alias) || words.has(alias + 's')))
      for (const alias of aliases) words.add(alias);
  }
  for (const generic of 'api get post delete patch put http https src java repo tsx draft'.split(' '))
    words.delete(generic);
  return [...words].slice(0, 32);
}

// 오류 설명이나 원문은 반환하지 않는다.
export function errorDefinition(source, code) {
  for (const line of source?.split('\n') ?? []) {
    const match = /^\s*([A-Z_]+)\(\s*([A-Z_]+),\s*(\d+),/.exec(line);
    if (match && match[3] === code) return { name: match[1], status: match[2] };
  }
}

function errorTerms(source, code) {
  return (errorDefinition(source, code)?.name ?? '')
    .split('_')
    .filter((word) => !['NOT', 'FOUND', 'INVALID', 'USER', 'ERROR', 'EXISTS'].includes(word))
    .join(' ');
}

// 첫 페이지에 없더라도 스택 파일명과 API 경로, 사용자가 언급한 기능을 찾는다.
// 후보는 오직 현재 커밋에서 조회가 허용된 항목으로만 구성한다.
function rankCandidates(snapshot, data, definitions) {
  const card = data.incident?.card;
  const details = card?.details;
  const request = [
    details?.path,
    errorTerms(definitions, details?.code),
    data.incident?.frame,
    data.request,
    ...(data.additions ?? []),
  ]
    .join(' ')
    .toLowerCase()
    .replace(/sentry\s*알림/g, 'sentry');
  const frames = new Set(details?.stack?.map((f) => f.file) ?? []);
  const app = /^(user|care)-/.exec(card?.environment ?? '')?.[1];
  const terms = searchTerms(request, data.repo);
  const hints = searchTerms(
    (details?.httpCandidates ?? [])
      .map((item) => item.path)
      .join(' ')
      .toLowerCase(),
  );
  const ranked = [];
  for (const { path } of snapshot.entries) {
    if (app && /^apps\/(care|user)\//.test(path) && !path.startsWith('apps/' + app + '/')) continue;
    const file = path.split('/').at(-1);
    const name = file.toLowerCase().replaceAll('-', '');
    const full = path.toLowerCase().replaceAll('-', '');
    let score = frames.has(file) ? 1000 : request.includes(file.toLowerCase()) ? 500 : 0;
    if (details?.code && file === 'ErrorStatus.java') score += 1200;
    if (
      (card?.status || details?.status || details?.code) &&
      ['ExceptionAdvice.java', 'ApiResponseDto.java'].includes(file)
    )
      score += 1;
    if (hints.some((term) => full.includes(term))) score += 2;
    if (card?.error === 'AxiosError' && !details?.path && /\/axios\/(telemetry|client)\.ts$/.test(path))
      score += 100;
    if (card?.error === 'AxiosError' && /\/axios\/axios\.method\.ts$/.test(path)) score += 20;
    for (const term of terms) {
      if (name.includes(term)) score += 8;
      else if (full.includes(term)) score += 3;
      if (full.includes('/' + term + '/')) score += 3;
    }
    if (score || snapshot.entries.length === 1) {
      if (/\.test\.|\.spec\.|Test\.java$|\.md$/.test(path)) score -= 2;
      if (/(?:Controller|Service|UseCase)\.java$/.test(file)) score += 1;
      if (/Controller\.java$/.test(file)) score += 1;
      ranked.push({ path, score });
    }
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 16)
    .map(({ path }) => path);
}

function response(text) {
  if (!text?.trim()) throw new Error('empty answer');
  if (!/^\s*(?:\x60{3}(?:json)?\s*)?(?:\{|\[\s*\{)/i.test(text)) return { answer: text };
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
  onCommonResponse,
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
  let candidates = [];
  let definitions;
  let retryInspection = false;
  let recovery;
  let attemptedFallback = false;

  async function snapshotForTask() {
    if (!snapshot) {
      if (!git) throw new Error('repository required');
      await phase('feature.snapshot', '기준 커밋과 허용된 파일 확인');
      snapshot = await git.snapshot(task, signal);
      if (!snapshot.entries.length) throw new Error('no files');
      listing = pathList(snapshot);
      candidates = rankCandidates(snapshot, data);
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
        if (call.query.trim() && listing.total <= maxFiles)
          candidates = [...new Set([...listing.paths, ...candidates])].slice(0, 16);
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
        if (!selected.length) throw new Error('repeated tool');
        if (attempted.size + selected.length > maxFiles) throw new Error('file selection');
        const current = await snapshotForTask();
        if (selected.some((path) => !current.entries.some((entry) => entry.path === path)))
          throw new Error('file selection');
        for (const path of selected) {
          signal.throwIfAborted();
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

  async function readCandidates() {
    if (attemptedFallback || !tools.has('feature.read')) return false;
    const paths = candidates.filter((path) => !attempted.has(path));
    if (!paths.length) return false;
    attemptedFallback = true;
    await phase('feature.read', '관련 소스 자동 확인');
    const before = Object.keys(sources).length;
    // 상위 후보가 민감정보 등으로 제외되면 남은 범위에서 다음 후보를 확인한다.
    for (const path of paths) {
      if (!tools.has('feature.read') || Object.keys(sources).length >= before + 2) break;
      await tools.get('feature.read').run({ tool: 'feature.read', paths: [path] });
    }
    return true;
  }

  // 질문과 답변에 사용한 조회 범위를 모델의 설명과 독립적으로 기록한다.
  function evidence() {
    return {
      files: Object.keys(sources),
      skipped: skipped.length,
      observed: { ...observed },
    };
  }

  // 사용자가 지정한 조회는 먼저 실행하고 이후 선택은 모델에 맡긴다
  for (const name of requested) {
    if (!Object.hasOwn(monitoring, name) || !tools.has(name)) continue;
    const tool = tools.get(name);
    await phase(name, tool.title);
    used.add(JSON.stringify({ tool: name }));
    await tool.run({ tool: name });
  }
  if (requiresCode) {
    await snapshotForTask();
    if (data.incident?.card?.details?.code)
      definitions = candidates.find((path) => path.endsWith('/ErrorStatus.java'));
    if (definitions) {
      await phase('feature.read', '서버 오류 코드 정의 확인');
      await tools.get('feature.read').run({ tool: 'feature.read', paths: [definitions] });
      candidates = rankCandidates(snapshot, data, sources[definitions]);
      await readCandidates();
    }
  }
  const finalInstruction = {
    answer: '질문에 답하고 확인하지 못한 범위를 명시한다',
    inspect: data.incident?.card
      ? '실제 읽은 코드에서 확인한 동작과 근거를 경로와 코드 원문 없이 간단히 답한다'
      : '실제 읽은 소스의 파일 경로와 근거를 포함해 답한다',
    review: '제공된 변경점만 검토하고 문제 위치와 테스트 근거를 설명한다',
    change: '읽은 코드에 근거해 수정 방향과 확인할 테스트만 설명한다',
  }[action];

  function answer(text) {
    const prefix = snapshot ? git.repo + ' · ' + snapshot.sha.slice(0, 8) + '\n' : '';
    return { answer: prefix + text, evidence: evidence() };
  }

  // 잘못된 형식이나 반복 조회로 조사가 멈추면 이미 읽은 자료로 한 번만 마무리한다.
  // 잘못된 응답 자체는 넘기지 않고, 재작성 결과는 도구나 변경안으로 해석하지 않는다.
  async function finishInspection() {
    signal.throwIfAborted();
    const text = await exec(
      [
        finalInstruction,
        '읽기 전용 조사 최종 답변이다. 추가 조회 없이 sources에서 확인한 사실과 한계만 한국어 일반 텍스트로 적는다.',
        '요청한 구현이 sources에 없으면 그 사실을 명시하고 추가 자료를 요청하지 않는다.',
        'JSON, 도구 요청, 코드 블록, 변경안 출력을 금지한다. 코드 원문과 민감정보를 노출하지 않는다.',
        'httpCandidates와 오류 정의만으로 실제 원인을 단정하지 않는다. login과 mismatch가 모두 참일 때만 비밀번호 불일치로 판단한다.',
      ].join('\n'),
      {
        ...data,
        tools: [],
        remainingFiles: 0,
        sha: snapshot.sha,
        base: git.base,
        sources,
        observed,
        skipped,
      },
    );
    signal.throwIfAborted();
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      /^\s*(?:\{|\[|\x60{3})/.test(text) ||
      commandShape.test(text)
    )
      throw new Error('model response');
    return answer(scrub(text.trim()));
  }
  // 등록된 로그인 거절인데 서버 허용 목록에 로그인 구현과 오류 정의가 모두 없는 경우,
  // 조회 가능한 공통 응답 처리 코드만 확인하고 목록 밖 구현을 반복 검색하지 않는다.
  if (
    action === 'inspect' &&
    onCommonResponse &&
    data.incident?.rejection &&
    /Server$/i.test(git.repo) &&
    !definitions &&
    !snapshot.entries.some(({ path }) => /login|sign[-_]?in|auth|securityaccess/i.test(path))
  ) {
    const paths = snapshot.entries
      .map(({ path }) => path)
      .filter((path) => /\/(?:ApiResponseDto|ExceptionAdvice)\.java$/.test(path))
      .slice(0, 2);
    if (paths.length) {
      await phase('feature.read', '서버 공통 응답과 예외 처리 확인');
      await tools.get('feature.read').run({ tool: 'feature.read', paths });
      if (Object.keys(sources).length) {
        signal.throwIfAborted();
        return answer(onCommonResponse({ sha: snapshot.sha, sources, skipped }));
      }
    }
  }
  for (let step = 0; step <= maxSteps; step++) {
    signal.throwIfAborted();
    const hasSource = Object.keys(sources).length > 0;
    const onlyDefinition = definitions && sources[definitions] && Object.keys(sources).length === 1;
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
      'candidates는 전체 허용 목록에서 찾은 후보일 뿐이다. 근거로 쓰려면 소스를 읽는다',
      'feature.find는 허용된 파일명에서만 검색한다. files에 전체 허용 목록이 있으면 거기에 없는 경로를 다시 찾지 않는다',
      '조회할 수 있는 내용을 사용자에게 요구하지 않는다. 확인한 동작과 미확인 범위, 다음 조치를 구분한다',
    ];
    if (recovery) instructions.push(recovery);
    if (data.incident?.card)
      instructions.push(
        'httpCandidates는 직전 HTTP 요청의 검색 단서일 뿐이다. 오류 발생 경로나 로그인 시도로 단정하지 않는다',
        '오류 코드 정의와 실제 발생 조건을 구분하고 관련 구현·호출부까지 조사한다. login과 mismatch가 모두 참일 때만 비밀번호 불일치로 판단한다',
        '관련 구현을 찾지 못한 경우 확인된 범위만 밝힌다. 오류 정의만으로 수정하거나 관측 코드를 무력화하지 않는다',
      );
    if (attemptedFallback && hasSource)
      instructions.push(
        '서버가 관련 후보를 자동으로 읽었다. sources에 있는 근거부터 확인하고 사용자에게 원문을 다시 요구하지 않는다',
      );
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
    if (onlyDefinition) {
      instructions.push(
        '오류 코드 정의만 읽은 상태다. 호출부나 검증 코드를 찾고 확인할 수 없으면 question으로 남긴다',
      );
    } else if (requiresCode && !hasSource) {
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
        ...(snapshot && {
          base: git.base,
          sha: snapshot.sha,
          files: listing,
          prefixes: git.prefixes,
          candidates,
        }),
      },
      !wantsChange && (!requiresCode || hasSource) ? onSteer : undefined,
    );
    signal.throwIfAborted();
    const canRewrite = action === 'inspect' && hasSource && !onlyDefinition;
    let call;
    try {
      call = response(raw);
    } catch (error) {
      if (commandShape.test(raw)) throw new Error('invalid tool');
      if (wantsChange || (requiresCode && !hasSource)) throw error;
      if (canRewrite) return finishInspection();
      if (recovery || step === maxSteps) throw error;
      recovery = '이전 응답 형식이 잘못됐다. 조회 결과를 다시 요청하지 말고 지시된 형식으로 답한다';
      continue;
    }
    if (
      canAskRepository &&
      action === 'answer' &&
      call.needsRepository === true &&
      Object.keys(call).length === 1
    )
      return { needsRepository: true };
    if (onlyDefinition && !('tool' in call)) {
      if (
        !retryInspection &&
        step < maxSteps &&
        attempted.size < snapshot.entries.length &&
        tools.has('feature.read')
      ) {
        retryInspection = true;
        continue;
      }
      return {
        question: '오류 코드 정의만 확인했습니다. 실제 호출부와 거절 조건을 확인하지 못했습니다.',
        evidence: evidence(),
      };
    }
    if (
      requiresCode &&
      (!wantsChange ||
        data.incident ||
        (typeof call.question === 'string' && /원문|파일|경로|소스|저장소/.test(call.question))) &&
      Object.keys(call).length === 1 &&
      (typeof call.question === 'string' || (!hasSource && typeof call.answer === 'string'))
    ) {
      if (step < maxSteps && (await readCandidates())) continue;
      if (!hasSource && !retryInspection && step < maxSteps) {
        retryInspection = true;
        continue;
      }
      if (!hasSource && !data.incident?.card)
        return {
          question:
            git.repo +
            '의 허용된 파일 목록에서 관련 구현을 확인하지 못했습니다. 일기 검색, 음성 재생, 로그인처럼 기능 이름과 동작을 알려 주세요.',
          evidence: evidence(),
        };
    }
    if (typeof call.question === 'string' && call.question.trim() && Object.keys(call).length === 1)
      return { question: scrub(call.question).slice(0, 500), evidence: evidence() };
    if ('tool' in call) {
      const tool = tools.get(call.tool);
      const key = JSON.stringify(call);
      if (!available.length) {
        if (canRewrite && data.incident?.card && used.has(key)) return finishInspection();
        throw new Error('invalid tool');
      }
      try {
        if (used.has(key)) throw new Error('repeated tool');
        if (!tool) throw new Error('invalid tool');
        used.add(key);
        await phase(call.tool, tool.title);
        await tool.run(call);
      } catch (error) {
        signal.throwIfAborted();
        // 잘못 추측한 파일명과 중복 조회만 복구한다. 외부 URL, 금지 경로, 미등록 도구는 즉시 거절한다.
        const unknownFile =
          error.message === 'file selection' &&
          call.tool === 'feature.read' &&
          Array.isArray(call.paths) &&
          call.paths.length > 0 &&
          call.paths.length <= maxFiles &&
          call.paths.every((path) => allowed(path, git.prefixes));
        const duplicate = error.message === 'repeated tool';
        if (recovery && duplicate && canRewrite && data.incident?.card) return finishInspection();
        if (recovery || (!unknownFile && !duplicate)) throw error;
        recovery =
          '이전 조회가 중복이거나 파일 선택이 잘못되어 생략했다. sources를 활용하고 files와 candidates에 있는 미조회 경로만 선택한다';
        if (requiresCode && !hasSource) await readCandidates();
      }
      continue;
    }
    if (requiresCode && !hasSource) throw new Error(skipped[0]?.reason ?? 'file selection');
    if (
      wantsChange &&
      Array.isArray(call.edits) &&
      Object.keys(call).every((key) => ['summary', 'edits'].includes(key))
    )
      return { edits: call.edits, summary: call.summary, snapshot, sources };
    if (
      !wantsChange &&
      typeof call.answer === 'string' &&
      call.answer.trim() &&
      Object.keys(call).length === 1
    )
      return answer(call.answer);
    if (canRewrite && !commandShape.test(JSON.stringify(call))) return finishInspection();
    throw new Error('model response');
  }
  throw new Error('invalid tool');
}

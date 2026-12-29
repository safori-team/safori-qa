const PUBLIC_THREAD_TYPE = 11;
const PRIVATE_THREAD_TYPE = 12;

// Discord의 실제 작성자·대화 범위가 권한의 출처다. 모델과 인용문은 권한을 부여하지 않는다.
export function inbound(message, config) {
  const channel = message.channel;
  if (
    message.guildId !== config.guild ||
    !message.author?.id ||
    message.author.bot ||
    message.system ||
    message.webhookId ||
    !message.content?.trim()
  )
    return;
  const thread = channel.isThread();
  const parent = thread ? channel.parentId : channel.id;
  if (parent !== config.channel) return;

  // Discord의 멘션 대상과 본문의 봇 ID가 모두 일치해야 한다
  const bot = message.client?.user?.id;
  if (!bot || !message.mentions?.users?.has?.(bot)) return;
  const content = message.content.trim();
  const withoutBot = content
    .replaceAll('<@' + bot + '>', ' ')
    .replaceAll('<@!' + bot + '>', ' ')
    .trim();
  if (withoutBot === content || /^(?:>|[“"‘'\x60])/u.test(content)) return;
  const memberOnly = !config.users.includes(message.author.id);
  return {
    id: message.id,
    thread: thread ? channel.id : null,
    actor: message.author.id,
    mentioned: true,
    memberOnly,
    mentionsOthers: message.mentions?.users?.some?.((user) => user.id !== bot) ?? false,
    privateThread: thread && channel.type === PRIVATE_THREAD_TYPE,
    // 채널 본문에서 호출하면 원본 메시지에 공개 스레드를 만든 뒤 저장소를 선택한다
    publicThreadChannel: !thread || channel.type === PUBLIC_THREAD_TYPE ? parent : null,
    text: withoutBot.replace(/^[\s,:，：]+/u, ''),
    writer: !memberOnly && config.writers.includes(message.author.id),
    operator: !memberOnly && config.operators.includes(message.author.id),
  };
}

export function scrub(input) {
  return input
    .replace(/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*/gu, '[비공개]')
    .replace(
      /(?:Authorization|Bearer|password|api[_-]?key|cookie|access[_-]?token|(?:GRAFANA|SENTRY|CLOUDFLARE_TUNNEL)_READ_TOKEN|(?:GRAFANA|SENTRY)_SECRET|DISCORD_TOKEN)\s*[:= ]+[^\n]+/gi,
      '[비공개]',
    )
    .replace(/(?:gh[pousr]_|github_pat_|sk-|AIza|AQ\.|glsa_|sntrys_|sntryu_)[\w-]{12,}/g, '[비공개]')
    .replace(/\b[\w-]{22,30}\.[\w-]{6}\.[\w-]{24,}\b/g, '[비공개]')
    .replace(/\b01[016789][- .]?\d{3,4}[- .]?\d{4}\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[비공개]')
    .replace(/(?:일기\s*본문|상담\s*(?:내용|원문)|음성\s*원문|SQL)\s*[:=][^\n]*/gi, '[비공개]');
}

export function command(text) {
  const line = text
    .trim()
    .replace(/[.!?？。]+$/u, '')
    .replace(/\s+/g, '');
  if (/[?？]$/u.test(text.trim()) && !/어디|상태|진행\s*상황/.test(line)) return null;
  if (/^(?:이작업을?|작업을?|일단|지금)?(?:중단|멈춰|중지|취소)(?:해|해줘|줘|주세요|해주세요)?$/u.test(line))
    return 'stop';
  if (/^(?:이작업|지금)?(?:어디까지됐어|어디쯤왔어|진행상황|현재상태|상태알려줘|진행상황알려줘)$/u.test(line))
    return 'status';
  if (/^(?:이어서진행|계속진행|작업재개|재개|다시시작)(?:해|해줘|해주세요)?$/u.test(line)) return 'resume';
  if (/^(?:이작업은?|작업|이작업을)?(?:끝내자|종료해줘|종료|완료처리해줘)$/u.test(line)) return 'done';
  if (/^(?:내가맡을게|제가맡을게요|인수할게)$/u.test(line)) return 'ack';
  return null;
}

export function delivery(text) {
  const prefix = /^(?:\[(대기|큐|바로|즉시|queue|now)\]|(대기|큐|바로|즉시|queue|now)\s*[:：])\s*/iu.exec(
    text,
  );
  if (!prefix) return { text, queued: false };
  return { text: text.slice(prefix[0].length), queued: /^(대기|큐|queue)$/i.test(prefix[1] || prefix[2]) };
}

export function intent(text, mentionsRepo = false) {
  // 변경은 명시적인 동사와 현재 메시지의 권한을 모두 요구한다.
  const direct = text
    .replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60]*\x60|^\s*>.*$|["“‘'][^"”’']*["”’']/gm, '')
    .trim();
  const noPublish =
    /(?:\b[pm]r\b|풀\s*리퀘스트|머지\s*리퀘스트|(?:pull|merge)\s+request|발행|게시|푸시|커밋)(?:은|는|을|를|도)?\s*(?:없이|제외|보류|금지|취소|생략|빼고|안\s*해|(?:만들|올리|열|생성하|발행하|하)?지\s*(?:마|말|않))|(?:로컬|검증|테스트|패치|변경안|수정안|제안)(?:으로|에서|까지만|만)\s*(?:작업|진행|부탁|해|줘|하고|시켜|$)|\bno\s+(?:pr|mr|push|publish)\b/iu.test(
      direct,
    );
  const blocked =
    /지\s*(?:마|말|않)|안\s*돼|금지|검토만|리뷰만|분석만|조사만|제안만|수정안만|변경안만|계획만|수\s*있|[?？]|가능|설명|방법|예시|예제|하고\s*싶|어떻게|어떨|don't|do not|how to|can (?:i|you)|should (?:i|we)/iu.test(
      direct,
    );
  const proposal =
    /(?:수정안|변경안|개선안|계획|제안서?|초안|가이드|예시|설계안)(?:을|를|도|만|으로)?\s*(?:작성|만들|생성|부탁|보여|알려|정리|제시)/u.test(
      direct,
    );
  const chatOutput =
    /(?:체크리스트|목록|요약문?|보고서|시나리오|표|문장|안내문|메시지|답변|메일|초안|글)(?:으?로|을|를|도|만)?\s*(?:작성|만들|생성|추가|변경|수정|고쳐|보완)/u.test(
      direct,
    ) &&
    !/(?:저장소|레포|파일|소스|코드|문서|\.md)(?:에|를|을|로)|커밋|풀\s*리퀘스트|\b(?:[pm]r|pull request|repo)\b/i.test(
      direct,
    );
  const write =
    !blocked &&
    !chatOutput &&
    !proposal &&
    !/라고|라는|인용/.test(direct) &&
    /(?:추가|변경|수정|작성|구현|반영|생성|보완|개발|개선|해결|리팩터링|리팩토링)(?:해(?:\s*주(?:세요|라)?|\s*줘)?|\s*부탁)(?=$|[\s.!~,])|(?:고쳐|만들어|열어|올려)(?:\s*주(?:세요|라)?|\s*줘)?(?=$|[\s.!~,])|^(?:please\s+)?(?:implement|fix|create|update|add|refactor)\s+\S|^open (?:a )?(?:draft )?[pm]r\b/iu.test(
      direct,
    );
  const publish =
    write &&
    !noPublish &&
    /(?:\b[PM]R|풀\s*리퀘스트|머지\s*리퀘스트|(?:pull|merge) request)(?:까지|을|를|에|도|으로)?\s*(?:만들|생성|올려|열어|반영)|(?:open|create) (?:a )?(?:draft )?[PM]R\b/i.test(
      direct,
    );
  let provider = null;
  if (/claude|클로드/i.test(direct)) provider = 'claude';
  else if (/open\s*ai|오픈에이아이|챗지피티|gpt|코덱스|codex/i.test(direct)) provider = 'openai';
  const number =
    direct.match(/(?:\b[pm]r\s*#?\s*|(?:pull|merge)\s*request\s*#?\s*|\/pull\/)(\d+)(?!\d)/i) ??
    direct.match(/(?:^|\s)#?(\d+)\s*번?\s*(?:[pm]r\b|풀\s*리퀘스트|머지\s*리퀘스트)/i);
  const pr = Number(number?.[1]) || 0;
  const review =
    /\b[pm]r\b|(?:풀|머지)\s*리퀘스트|(?:pull|merge)\s*request/i.test(direct) &&
    /검토|리뷰|분석|확인|누락|빠진|찾아|review|check/i.test(direct);
  const pages = [];
  if (/개인\s*정보\s*처리\s*방침|\bsafori\.cloud\/privacy\b/iu.test(direct)) pages.push('privacy');
  if (/이용\s*약관|\bsafori\.cloud\/terms\b/iu.test(direct)) pages.push('terms');
  const published =
    pages.length > 0 &&
    /사포리|\bsafori\b|우리|배포|게시|홈페이지|프로젝트|웹사이트/iu.test(direct) &&
    !/앱\s*(?:의|에서)?\s*(?:개인|이용)|(?:조회|접속|검색|확인|접근)\s*(?:없이|금지|하지\s*(?:마|말))/u.test(
      direct,
    );
  const code =
    mentionsRepo ||
    /저장소|레포|리포지토리|코드|구현부|소스|파일|구조|로직|백엔드|프론트|서버\s*구현|앱\s*화면|\b(?:github(?!\s+pages)|repo|code|feature)\b|\.(?:java|jsx?|tsx?|py|md)\b/iu.test(
      direct,
    );
  const project =
    /(?:우리|현재|이|사포리|safori)\s*(?:프로젝트|서비스|앱|웹|사이트)|(?:최근|방금|이번에)\s*(?:배포|릴리스)한|프로젝트(?:에서|가|의)\s*(?:쓰|사용|어떤|뭘)/iu.test(
      direct,
    ) &&
    /기능|화면|구현|동작|사용|쓰고|기술|스택|연동|흐름|노출|수정|변경|제거|삭제|추가|지원|버그|오류|배포한/iu.test(
      direct,
    );
  const suggest = /(?:수정|개선|변경)\s*(?:제안|방안|안(?:을|만|\s|$))/u.test(direct);
  const access =
    code &&
    /저장소\s*(?:목록|리스트)|레포\s*(?:목록|리스트)|접근|열람|권한|연결\s*(?:여부|상태)|(?:읽을|볼|조회할)\s*수|접속|access\b/iu.test(
      direct,
    ) &&
    !/분석|원인|구현부|로직|찾아|조사|살펴|검토|설명|버그|수정안|변경안/iu.test(direct);
  const inspect =
    (code || project) &&
    /비교|대조|교차|검토|분석|확인|찾아|읽어|살펴|설명|보여|봐\s*줘|어떻|어떻게|어디|파악|조사|조회|원인|설계|수정안|변경안|가능|수\s*있|알려|inspect|[?？]/iu.test(
      direct,
    );
  let action = 'answer';
  if (write) action = 'change';
  else if (pr || review) action = 'review';
  else if (suggest && code) action = 'inspect';
  else if (access) action = 'access';
  else if (published && !code) action = 'documents';
  else if (inspect) action = 'inspect';
  const request = { action, write, publish, noPublish, provider, pr: Number.isSafeInteger(pr) ? pr : 0 };
  if (action === 'documents') request.pages = pages;
  return request;
}

// 저장소나 PR 번호를 되묻고 받은 답에는 읽기 요청만 이어 붙인다
export function plan(text, task, request) {
  const previous = task?.waiting && task.followUp;
  if (!['review', 'inspect', 'access'].includes(previous?.action) || request.action !== 'answer')
    return request;
  const number = Number(text.match(/^\s*#?(\d+)\s*(?:번|이야|입니다|$)/)?.[1]);
  return {
    ...request,
    action: previous.action,
    ...(previous.action === 'inspect' && { inspection: previous.inspection ?? task.history.at(-1)?.request }),
    suggestOnly: previous.suggestOnly,
    provider: request.provider || previous.provider,
    pr: previous.action === 'review' && Number.isSafeInteger(number) && number > 0 ? number : previous.pr,
  };
}

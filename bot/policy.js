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
    text: withoutBot.replace(/^[\s,:，：]+/u, ''),
    writer: !memberOnly && config.writers.includes(message.author.id),
    operator: !memberOnly && config.operators.includes(message.author.id),
  };
}

export function scrub(input) {
  return input
    .replace(
      /(?:Authorization|Bearer|password|api[_-]?key|cookie|access[_-]?token|(?:GRAFANA|SENTRY|CLOUDFLARE_TUNNEL)_READ_TOKEN|DISCORD_TOKEN)\s*[:= ]+[^\n]+/gi,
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

export function intent(text) {
  // 변경은 명시적인 동사와 현재 메시지의 권한을 모두 요구한다.
  const direct = text
    .replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60]*\x60|^\s*>.*$|["“‘'][^"”’']*["”’']/gm, '')
    .trim();
  const blocked =
    /하지\s*마|하지\s*말|지\s*말고|지\s*마[요.!, ]?|하지\s*않|하지마|안\s*돼|금지|검토만|리뷰만|분석만|수\s*있|[?？]|가능|설명|방법|예시|don't|do not/i.test(
      direct,
    );
  const chatOutput =
    /(?:체크리스트|목록|요약문?|보고서|시나리오|표|문장|안내문|메시지|답변|메일|초안|글)(?:으?로|을|를|도|만)?\s*(?:작성|만들|생성|추가|변경|수정|고쳐|보완)/u.test(
      direct,
    ) && !/저장소|레포|파일|소스|코드|커밋|풀\s*리퀘스트|\b(?:pr|pull request|repo)\b/i.test(direct);
  const write =
    !blocked &&
    !chatOutput &&
    !/라고|라는|인용|예시|예제|[가-힣]지\s*않/.test(direct) &&
    /(?:추가|변경|수정|작성|구현|반영|고쳐|만들어|생성|열어|올려|보완)(?:해|해\s*주|해서|줘|\s*줘|\s*주|해\s*줘|하고|해서|해줘|$)|\b(?:implement|fix|create|update|add)\b/i.test(
      direct,
    );
  const publish =
    !blocked &&
    /(?:\bPR|풀\s*리퀘스트|pull request)(?:까지|을|를|에|도|으로)?\s*(?:만들|생성|올려|열어|반영)|(?:open|create) (?:a )?(?:draft )?PR\b/i.test(
      direct,
    );
  let provider = null;
  if (/claude|클로드/i.test(direct)) provider = 'claude';
  else if (/open\s*ai|오픈에이아이|챗지피티|gpt|코덱스|codex/i.test(direct)) provider = 'openai';
  const number =
    direct.match(/(?:\bpr\s*#?\s*|pull\s*request\s*#?\s*|\/pull\/)(\d+)(?!\d)/i) ??
    direct.match(/(?:^|\s)#?(\d+)\s*번?\s*(?:pr\b|풀\s*리퀘스트)/i);
  const pr = Number(number?.[1]) || 0;
  const review =
    /\bpr\b|풀\s*리퀘스트|pull\s*request/i.test(direct) &&
    /검토|리뷰|분석|확인|누락|빠진|찾아|review|check/i.test(direct);
  const inspect =
    /저장소|레포|리포지토리|코드|구현부|소스|파일|구조|\brepo\b|\bcode\b/i.test(direct) &&
    /검토|분석|확인|찾아|읽어|살펴|설명|보여|봐\s*줘|inspect/i.test(direct);
  let action = 'answer';
  if (write) action = 'change';
  else if (pr || review) action = 'review';
  else if (inspect) action = 'inspect';
  return { action, write, publish, provider, pr: Number.isSafeInteger(pr) ? pr : 0 };
}

// 저장소나 PR 번호를 되묻고 받은 답에는 읽기 요청만 이어 붙인다
export function plan(text, task, request) {
  const previous = task?.waiting && task.followUp;
  if (!['review', 'inspect'].includes(previous?.action) || request.action !== 'answer') return request;
  const number = Number(text.match(/^\s*#?(\d+)\s*(?:번|이야|입니다|$)/)?.[1]);
  return {
    ...request,
    action: previous.action,
    provider: request.provider || previous.provider,
    pr: previous.action === 'review' && Number.isSafeInteger(number) && number > 0 ? number : previous.pr,
  };
}

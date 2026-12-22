const PRIVATE_THREAD_TYPE = 12;

// Discord의 실제 작성자·대화 범위가 권한의 출처다. 모델과 인용문은 권한을 부여하지 않는다.
export function inbound(message, config) {
  const channel = message.channel;
  if (
    message.guildId !== config.guild ||
    !message.author ||
    message.author.bot ||
    message.system ||
    message.webhookId ||
    !message.content?.trim() ||
    !config.users.includes(message.author.id)
  )
    return;
  const thread = channel.isThread();
  const parent = thread ? channel.parentId : channel.id;
  if (parent !== config.channel || (!thread && !config.allowRoot)) return;
  return {
    id: message.id,
    thread: thread ? channel.id : null,
    actor: message.author.id,
    mentionsOthers: message.mentions?.users?.some((user) => user.id !== message.client?.user?.id) ?? false,
    privateThread: thread && channel.type === PRIVATE_THREAD_TYPE,
    text: message.content.trim(),
    writer: config.writers.includes(message.author.id),
    operator: config.operators.includes(message.author.id),
  };
}

export function scrub(input) {
  return input
    .replace(
      /(?:Authorization|Bearer|password|api[_-]?key|cookie|access[_-]?token)\s*[:= ]+[^\n]+/gi,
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
    .replace(/[.!?。]+$/u, '')
    .replace(/\s+/g, '');
  if (/^(?:이작업을?|작업을?|일단|지금)?(?:중단|멈춰|중지|취소)(?:해|해줘|줘|주세요|해주세요)?$/u.test(line))
    return 'stop';
  if (/^(?:이작업|지금)?(?:어디까지됐어|진행상황|현재상태|상태알려줘|진행상황알려줘)$/u.test(line))
    return 'status';
  if (/^(?:이어서진행|계속진행|작업재개|재개|다시시작)(?:해|해줘|해주세요)?$/u.test(line)) return 'resume';
  if (/^(?:이작업은?|작업|이작업을)?(?:끝내자|종료해줘|종료|완료처리해줘)$/u.test(line)) return 'done';
  if (/^(?:내가맡을게|제가맡을게요|인수할게)$/u.test(line)) return 'ack';
  return null;
}

export function intent(text) {
  // 변경은 명시적인 동사와 현재 메시지의 권한을 모두 요구한다.
  const direct = text
    .replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60]*\x60|^\s*>.*$|["“‘'][^"”’']*["”’']/gm, '')
    .trim();
  const blocked =
    /하지\s*마|하지\s*말|지\s*말고|지\s*마[요.!, ]?|하지\s*않|하지마|안\s*돼|금지|검토만|리뷰만|분석만|수\s*있|\?|don't|do not/i.test(
      direct,
    );
  const write =
    !blocked &&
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
  return { write, publish, provider };
}

export const actions = [
  'ignore',
  'clarify',
  'answer',
  'review',
  'inspect',
  'change',
  'stop',
  'status',
  'resume',
  'done',
  'ack',
];
export function validateDecision(value, providers, requested) {
  if (
    !value ||
    !providers.includes(value.provider) ||
    !actions.includes(value.action) ||
    typeof value.reason !== 'string' ||
    !value.reason.trim() ||
    value.reason.length > 400 ||
    typeof value.question !== 'string' ||
    value.question.length > 400 ||
    (value.action === 'clarify' && !value.question.trim()) ||
    !Number.isSafeInteger(value.pr) ||
    value.pr < 0
  )
    throw new Error('decision');
  const provider = requested || value.provider;
  if (!providers.includes(provider)) throw new Error('provider');
  return { ...value, reason: scrub(value.reason), question: scrub(value.question), provider };
}

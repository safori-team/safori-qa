import assert from 'node:assert/strict';
import test from 'node:test';
import { answerDocuments } from '../documents.js';
import { intent } from '../policy.js';
import { registry } from '../repositories.js';
import { openStore } from '../store.js';
import { createTasks } from '../tasks.js';

const question = '최근 배포한 개인정보처리방침이랑 이용약관에서 프로젝트 기술명을 제거하는 작업이 가능한가?';
const privacy = 'https://www.safori.cloud/privacy';
const terms = 'https://www.safori.cloud/terms';
const html = (text) => new Response(text, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
function page(url) {
  const title = url === privacy ? '개인정보처리방침' : '이용약관';
  return html(`<article><header><h1>${title}</h1>검토 중인 초안입니다.</header>
    <nav>중복 목차</nav><section><h2>1. 적용 범위</h2>
    <p>홈페이지에 적용되는 문서입니다. 문의 주소는 test@example.com입니다.</p>
    <p>홈페이지의 자료를 읽고 시연 영상을 보는 방문자에게 적용합니다.</p>
    <p>${url === privacy ? '외부 서비스 A &amp; B' : '자료 이용 안내'}</p>
    <script>비공개 스크립트</script><span hidden>숨김</span></section></article><footer>하단 메뉴</footer>`);
}

test('배포 문서 문의, 저장소 조사, 명시적인 수정과 일반적인 질문을 구분한다', () => {
  assert.equal(intent(question).action, 'documents');
  assert.equal(intent(question).write, false);
  assert.deepEqual(intent('사포리 개인정보 처리 방침을 확인해줘').pages, ['privacy']);
  assert.deepEqual(intent('홈페이지 개인정보처리방침에 GitHub Pages가 나오나?').pages, ['privacy']);
  assert.deepEqual(intent('https://www.safori.cloud/terms 검토해줘').pages, ['terms']);
  assert.equal(intent('개인정보처리방침이랑 이용약관은 뭐가 달라?').action, 'answer');
  assert.equal(intent('외부 조회 없이 홈페이지 이용약관 예시를 설명해 줘').action, 'answer');
  assert.equal(intent('우리 프로젝트에서 뭘 사용하고 있는지 알려줘').action, 'inspect');
  assert.equal(intent('Safori-Web에서 이용약관 파일을 확인해 줘', true).action, 'inspect');
  assert.equal(intent('홈페이지 이용약관을 수정해 줘').action, 'change');
});

test('배포본 두 건을 먼저 읽고 모델과 답변에는 본문과 출처를 구분해 전달한다', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const urls = [],
    sent = [],
    inputs = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return page(url);
  });
  const models = {
    select: () => 'openai',
    execute: async (_, prompt, data) => {
      inputs.push(data);
      return '검토 결과';
    },
  };
  const repositories = registry({ TASK_ORG: 'org' }, models, async () => assert.fail('GitHub 접근'));
  const tasks = createTasks({
    store,
    models,
    repositories,
    work: repositories.work,
    autoPublish: true,
    readCloudflare: () => assert.fail('운영자 서비스 조회'),
    discord: { start: () => 'thread', send: (_, text) => sent.push(text) },
  });
  await tasks.receive({ text: question, mentioned: true, id: '1', actor: 'writer', writer: true });
  assert.deepEqual(urls, [privacy, terms]);
  assert.match(sent[0], /홈페이지 공개 문서 확인/);
  assert.match(sent.at(-1), /privacy.*\n.*terms.*\n검토 결과/);
  const [first, second] = inputs[0].documents;
  assert.match(first.text, /초안.*외부 서비스 A & B/);
  assert.match(second.text, /자료 이용 안내/);
  assert.doesNotMatch(JSON.stringify(inputs), /example.com|스크립트|목차|하단 메뉴|숨김/);
  const task = store.get('thread');
  assert.equal(task.publish, false);
  assert.equal(task.repo, undefined);
  assert.doesNotMatch(JSON.stringify(task), /외부 서비스 A/);

  await tasks.receive({
    id: '2',
    actor: 'guest',
    thread: 'thread',
    memberOnly: true,
    mentioned: true,
    text: '홈페이지 개인정보처리방침에서 Cloudflare 확인해 줘 https://untrusted.example/',
  });
  assert.deepEqual(urls, [privacy, terms, privacy]);
  assert.equal(inputs[1].history, undefined);
  assert.deepEqual(store.get('thread'), task);
});

test('일부 문서만 읽거나 전체 조회가 실패하면 실패한 문서를 표시하고 오류 본문은 전달하지 않는다', async (t) => {
  const signal = new AbortController().signal;
  const mock = t.mock.method(globalThis, 'fetch', async (url) =>
    url === terms ? page(url) : new Response('원격 오류', { status: 500 }),
  );
  const result = await answerDocuments(['privacy', 'terms'], {}, signal, async (_, data) => {
    assert.deepEqual(
      data.documents.map((d) => d.url),
      [terms],
    );
    return '약관 검토';
  });
  assert.match(result, /조회 실패.*개인정보처리방침.*\n확인.*이용약관/);
  assert.doesNotMatch(result, /원격 오류/);
  for (const body of ['<article>다른 페이지</article>', 'x'.repeat(512 * 1024 + 1)]) {
    mock.mock.mockImplementation(async () => html(body));
    const failure = await answerDocuments(['privacy'], {}, signal, () => assert.fail('근거 없는 답변'));
    assert.match(failure, /검토를 진행하지 않았습니다/);
  }
  const aborted = AbortSignal.abort();
  await assert.rejects(answerDocuments(['privacy'], {}, aborted, assert.fail), { name: 'AbortError' });
});

test('공개 웹 저장소 기본 조회 범위에만 약관 경로를 추가하고 명시된 경로와 쓰기 범위를 유지한다', async () => {
  const full = 'safori-team/Safori-Web';
  const env = { TASK_ORG: 'safori-team', PUBLIC_REPOS_ONLY: 'true' };
  const load = async () => [{ name: 'Safori-Web', full, base: 'main', private: false }];
  const repos = registry(env, {}, load);
  const read = await repos.target(full, 'inspect');
  assert.ok(read.git.prefixes.includes('app/privacy/'));
  assert.ok(read.git.prefixes.includes('app/terms/'));
  assert.ok(!(await repos.target(full, 'change')).git.prefixes.includes('app/privacy/'));
  env.TASK_REPOSITORIES = JSON.stringify({ [full]: { paths: ['docs/'] } });
  const limited = await registry(env, {}, load).target(full, 'inspect');
  assert.deepEqual(limited.git.prefixes, ['docs/']);
});

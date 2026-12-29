import { createHash } from 'node:crypto';

const channel = 'user-testflight-alpha';
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const scenarios = new Map([
  ['absent', '미등록 아이디 거절'],
  ['wrong', '틀린 비밀번호 거절'],
  ['ok', '정상 로그인'],
]);

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return;
  const iso = new Date(time).toISOString();
  if (value === iso || value === iso.replace('.000Z', 'Z')) return time;
}

const kst = (time) => new Date(time + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' ') + ' KST';

function recentQuestion(text) {
  if (typeof text !== 'string' || /과거|당시|그\s*(?:날|때)|예전|어제/u.test(text)) return false;
  if (/실기기|아이폰|\biphone\b/iu.test(text)) return true;
  return /최근|최신|새로|방금|이번/u.test(text) && /\bota\b|커밋/iu.test(text);
}

export function iosReport(text, card, rows) {
  if (card?.environment !== channel || !recentQuestion(text) || !Array.isArray(rows)) return;

  // 배포 순서로 먼저 고른다. 새 OTA에 검증이 없을 때 이전 기기의 통과 결과를 재사용하지 않는다.
  const updates = rows.filter((row) => row?.kind === 'ota');
  const now = Date.now();
  if (!updates.length || updates.some((row) => !(timestamp(row.publishedAt) <= now))) return;
  const [ota, next] = updates.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const published = timestamp(ota.publishedAt);
  if (
    !sha(ota.commit) ||
    timestamp(next?.publishedAt) === published ||
    updates.some((row) => row !== ota && row.key === ota.key)
  )
    return;
  const [test, duplicate] = rows.filter((row) => row?.kind === 'ios-login' && row.key === ota.key);
  if (!test || duplicate || test.commit !== ota.commit) return;
  const { updateId, runtimeVersion, version, build, sentryMatch, scenarios: passed } = test;
  const verified = timestamp(test.verifiedAt);
  if (
    !(published <= verified && verified <= now) ||
    typeof updateId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(updateId) ||
    !sha(runtimeVersion) ||
    typeof version !== 'string' ||
    !/^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(version) ||
    typeof build !== 'string' ||
    !/^\d{1,8}$/.test(build) ||
    typeof sentryMatch !== 'boolean' ||
    !Array.isArray(passed) ||
    passed.length > scenarios.size ||
    new Set(passed).size !== passed.length ||
    ![...passed].every((name) => scenarios.has(name))
  )
    return;
  const id = updateId.toLowerCase();
  const key = createHash('sha256')
    .update(JSON.stringify(['ios', channel, runtimeVersion, id]))
    .digest('hex');
  if (key !== ota.key) return;

  const login = passed.map((name) => scenarios.get(name)).join(', ');
  return [
    '최근 검토한 TestFlight 알파 OTA · ' + kst(published) + ' 배포',
    'Front 커밋 ' + ota.commit.slice(0, 8) + ' · 업데이트 ID ' + id.slice(0, 8),
    'iPhone 실기기 · ' + kst(verified) + ' · 앱 ' + version + ' · 빌드 ' + build,
    login
      ? '로그인 ' + passed.length + '/3 통과 · ' + login + (passed.length < 3 ? ' · 나머지는 미확인' : '')
      : '로그인 화면만 확인했습니다. 실기기 로그인 세 가지는 미검증입니다 (통과 기록 0/3).',
    sentryMatch ? '실행된 앱의 Git SHA와 Expo 배포 기록을 Sentry에서 대조한 결과 일치' : 'Sentry 기록과의 일치 여부 미확인',
    '검토 기록 기준이며 이후 배포와 과거 장애 복구 여부는 미확인입니다.',
  ].join('\n');
}

import { createHash } from 'node:crypto';
import { signInRejection } from './sentry-query.js';

const minute = 60000;
const day = 1440 * minute;
const kst = (time) => new Date(time + 9 * 60 * minute).toISOString().slice(0, 16).replace('T', ' ');
const labels = {
  fatal: '치명적 오류',
  server: '서버 오류',
  quota: '요청 제한',
  burst: '10분간 6건 이상',
  deploy: 'OTA 배포 직후',
  change: '요청 정보, 오류 코드 또는 배포본 변경',
  protected: '보호 기능',
  credentials: '로그인 거절',
  network: '일시적인 통신 오류 후보',
  unknown: '요약 여부를 판단할 근거가 부족합니다.',
  frequency: '10분간 3~5건이 발생해 요약 기준인 2건을 넘었습니다.',
  timing: 'OTA 배포 시각을 확인하지 못했습니다.',
  duplicate: '동일한 분석 근거',
  repeat: '반복 수신',
  conflict: '배포 정보 불일치',
};

function feature(card, d) {
  const path = d?.path ?? '';
  if (/\/(emergency|contacts)(\/|$)/.test(path)) return '긴급 연락';
  if (/\/(auth|login|sign-in|sign-up|reissue|password)(\/|$)/.test(path) || card.login) return '인증';
  if (/\/(diaries|mind-diary|journals|records)(\/|$)/.test(path)) return '일기';
  if (/\/(chatbot|chat|messages|sessions)(\/|$)/.test(path)) return '대화';
  if (/\/(tts|voices|playback-url)(\/|$)/.test(path)) return '음성';
  if (/\/(care|caregivers|patients|care-recipients)(\/|$)/.test(path)) return '돌봄';
  return card.network || card.timeout ? '통신' : '기타';
}

// 분류 결과는 통계와 설명에만 쓴다. 모델 호출, PR 발행, 기존 알림 여부를 결정하지 않는다.
export function classify(card, found, previous, now = Date.now()) {
  const d = found?.details;
  const ota = found?.loginProof?.ota;
  const at = Date.parse(d?.occurredAt);
  const age = at - Date.parse(ota?.publishedAt ?? found?.triage?.publishedAt);
  const window = found?.stats?.incidentWindow ?? found?.stats?.recent;
  const hits = window?.tenMinuteCount;
  const area = feature(card, d);
  const rate = [card.status, d?.status].some((s) => Number(s) === 429);
  const login = !!signInRejection(d) && ['4052', '4053'].includes(d.code);
  const family = rate ? '429' : login ? d.code : card.network || card.timeout ? '통신' : '기타';
  const known = d &&
    (d.path || d.code || d.status) && [
      d.method,
      d.path,
      d.code,
      d.status,
      d.version,
      d.build,
      found.triage?.update,
      ota?.update,
    ];
  const signature = known && createHash('sha256').update(JSON.stringify(known)).digest('hex');
  const same = previous?.signature && previous.signature === signature;
  function result(route, reason) {
    return { area, family, route, reason, signature };
  }
  if (card.fatal || found?.triage?.fatal) return result('review', 'fatal');
  if ([card.status, d?.status].some((s) => /^5\d\d$/.test(s))) return result('review', 'server');
  if (rate) return result('review', 'quota');
  if (ota?.commitConflict) return result('review', 'conflict');
  if (hits >= 6) return result('review', 'burst');
  if (age >= 0 && age <= 5 * minute) return result('review', 'deploy');
  if (area === '긴급 연락' || d?.code === '4351') return result('review', 'protected');
  if (signature && previous?.signature && !same) return result('review', 'change');
  if (
    same &&
    window?.partial === false &&
    hits > 0 &&
    previous.received > now - minute &&
    previous.received <= now &&
    previous.route !== 'review'
  )
    return result('duplicate', 'duplicate');
  if (login || card.network || card.timeout) {
    if (hits > 2 && hits < 6 && window?.partial === false) return result('model', 'frequency');
    if (!Number.isFinite(age)) return result('model', 'timing');
    const complete = window?.partial === false && [1, 2].includes(hits) && age > 5 * minute;
    if (complete && (login || (area !== '인증' && !d?.status && !card.status)))
      return result('digest', login ? 'credentials' : 'network');
  }
  return result('model', 'unknown');
}

export function triageStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS alert_triage(
    id TEXT PRIMARY KEY, channel TEXT, environment TEXT, issue TEXT, received INTEGER,
    area TEXT, family TEXT, route TEXT, reason TEXT, signature TEXT, analyzed INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS triage_period ON alert_triage(channel,received);
  CREATE INDEX IF NOT EXISTS triage_issue ON alert_triage(channel,environment,issue,received);`);
  function record({ id, channel, issue, card, received }, found, repeat = false) {
    const env = card.environment || '환경 미확인';
    const prior = db
      .prepare(
        `SELECT signature,received,route FROM alert_triage
      WHERE channel=? AND environment=? AND issue=? AND received<=? AND signature IS NOT NULL AND id<>?
      ORDER BY received DESC,rowid DESC LIMIT 1`,
      )
      .get(channel, env, issue, received, id);
    const row = classify(card, found, prior, received);
    if (repeat && !found && row.route === 'model') Object.assign(row, { route: 'repeat', reason: 'repeat' });
    db.prepare(
      `INSERT INTO alert_triage(id,channel,environment,issue,received,area,family,route,reason,signature)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET area=excluded.area,family=excluded.family,
      route=excluded.route,reason=excluded.reason,signature=excluded.signature`,
    ).run(
      id,
      channel,
      env,
      issue,
      received,
      row.area,
      row.family,
      row.route,
      row.reason,
      row.signature ?? null,
    );
    return row;
  }
  const calls = db.prepare('UPDATE alert_triage SET analyzed=analyzed+1 WHERE id=?');
  function summary(channel, from, to) {
    const groups = db
      .prepare(
        `SELECT environment,area,family,route,reason,count(*) n,sum(analyzed) calls
       FROM alert_triage WHERE channel=? AND received>=? AND received<? GROUP BY environment,area,family,route,reason
       ORDER BY n DESC,environment,area,family,route,reason`,
      )
      .all(channel, from, to);
    const total = (route) => groups.reduce((s, g) => s + (!route || route === g.route ? g.n : 0), 0);
    const count = total();
    if (!count) return;
    const parts = new Map();
    for (const g of groups) {
      const key = g.environment + ' · ' + g.area + (g.family === '기타' ? '' : ' · ' + g.family);
      parts.set(key, (parts.get(key) || 0) + g.n);
    }
    const reviews = groups.filter((g) => g.route === 'review');
    const top = [...parts].sort((a, b) => b[1] - a[1]);
    return [
      'Sentry 일일 보고 · ' + kst(from) + ' ~ ' + kst(to) + ' KST',
      'Discord 수신 ' + count + '건 · 초기 분석 모델 요청 ' + groups.reduce((s, g) => s + g.calls, 0) + '회',
      '우선 확인 ' +
        total('review') +
        '건 · 요약 후보 ' +
        total('digest') +
        '건 · 추가 분석 ' +
        total('model') +
        '건',
      '동일 근거 ' + total('duplicate') + '건 · 재조회하지 못한 반복 알림 ' + total('repeat') + '건',
      ...reviews
        .slice(0, 6)
        .map(
          (g) =>
            '우선 확인 · ' + g.environment + ' · ' + g.area + ' · ' + labels[g.reason] + ' ' + g.n + '건',
        ),
      reviews.length > 6 && '그 외 우선 확인 항목 ' + (reviews.length - 6) + '개',
      '기능별 수신 현황' + (top.length > 10 ? ' · 상위 10개' : ''),
      ...top.slice(0, 10).map(([key, n]) => key + ' ' + n + '건'),
      groups.some((g) => g.family === '429') &&
        '429는 요청 제한 응답입니다. 정상 요청 증가와 반복 재시도 여부를 확인하세요.',
      '분류를 시작한 뒤 이 채널에서 받은 알림만 집계했습니다. Sentry 이벤트 수와 다를 수 있습니다.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const tracked = db.prepare('SELECT 1 FROM alert_triage WHERE id=?');
  return { record, summary, has: (id) => !!tracked.get(id), model: (id) => calls.run(id) };
}

export function triageNote(row) {
  return row?.route === 'review'
    ? '우선 확인 · ' +
        row.area +
        ' · ' +
        labels[row.reason] +
        (['4052', '4053'].includes(row.family) ? ' · 최근 표본 ' + row.family : '') +
        (row.family === '429' ? ' · HTTP 429만으로 공격 여부를 판단할 수 없습니다.' : '')
    : '';
}

export function dailyReport(store, channel, now = Date.now()) {
  return (
    store.triage.summary(channel, now - day + 1, now + 1) ||
    '최근 24시간 동안 이 채널에 기록된 알림이 없습니다. 실제 오류가 없었다고 단정할 수 없습니다.'
  );
}

export function explainTriage(card, found) {
  const row = classify(card, found);
  const recent = found.stats?.incidentWindow ?? found.stats?.recent;
  const at = Date.parse(found.details?.occurredAt);
  const reason = signInRejection(found.details);
  return [
    'Sentry 최근 표본 · ' + (card.environment || '환경 미확인') + ' · ' + row.area,
    triageNote(row) || (row.route === 'digest' ? '요약 후보' : '추가 분석') + ' · ' + labels[row.reason],
    found.loginProof?.ota?.update && 'OTA ' + found.loginProof.ota.update,
    reason && found.details.code + ' · ' + reason,
    Number.isFinite(at) && '마지막 발생 ' + kst(at) + ' KST',
    recent?.tenMinuteCount != null
      ? '마지막 발생까지 10분간 같은 이슈 ' +
        recent.tenMinuteCount +
        '건' +
        (recent.partial ? ' 이상 (부분 표본)' : '')
      : '마지막 발생 전 10분간의 건수는 확인하지 못했습니다.',
    '기존 알림은 유지합니다. 이 조회는 일일 보고 건수에 포함되지 않습니다.',
  ]
    .filter(Boolean)
    .join('\n');
}

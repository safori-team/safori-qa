import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { iosReport } from './ios-report.js';

// 검토 기록은 봇 이미지에 포함한다. Discord 메시지와 모델 출력은 증거로 등록하지 않는다.
const records = JSON.parse(readFileSync(new URL('./verification-records.json', import.meta.url), 'utf8'));
export const reviewedIos = (text, card) => iosReport(text, card, records);
const digest = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const front = 'safori-team/SAFORI-Front';
const channel = 'user-testflight-alpha';
const hex = (v, n) => typeof v === 'string' && v.length === n && /^[0-9a-f]+$/.test(v);
const uuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const kst = (date) =>
  new Date(Date.parse(date) + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' ') + ' KST';
function verified(rows, kind, key) {
  const matches = rows.filter((row) => row.kind === kind && row.key === key);
  // 중복 검토 기록은 미등록과 구분해 앱 보고값으로도 대체하지 않는다.
  if (matches.length > 1) return null;
  if (matches.length === 1) return matches[0];
}

export function androidReport(repo, sha, rows = records) {
  if (repo !== front || !hex(sha, 40)) return '';
  const record = verified(rows, 'android-login', digest([repo, sha]));
  if (
    !record ||
    !hex(record.apkHash, 64) ||
    !(Date.parse(record.verifiedAt) <= Date.now()) ||
    JSON.stringify(record.scenarios) !== '["absent","wrong","ok"]'
  )
    return '';
  return [
    '별도 검증 · ' +
      kst(record.verifiedAt) +
      ' · 같은 커밋의 Android 에뮬레이터 + 알파 API · Maestro 3/3 통과',
    '미등록 아이디와 틀린 비밀번호에는 같은 안내가 표시됐고 정상 계정은 홈으로 이동했습니다. iOS 복구 여부는 별도 확인이 필요합니다.',
  ].join('\n');
}

// Sentry 이벤트가 실제로 실행한 업데이트만 대조한다. 릴리스의 마지막 커밋을 OTA에 대입하지 않는다.
export function otaEvidence(event, card, details, rows = records) {
  const ota = event?.contexts?.ota_updates;
  const app = event?.contexts?.app;
  if (
    card?.environment !== channel ||
    ota?.channel !== channel ||
    app?.app_identifier !== 'com.safori.app' ||
    !uuid(app.app_id) ||
    !details?.version ||
    !details.build ||
    app.app_version !== details.version ||
    String(app.app_build) !== details.build ||
    !hex(ota.runtime_version, 40)
  )
    return;
  if (ota.is_embedded_launch === true) return { embedded: true };
  if (ota.is_embedded_launch !== false || !uuid(ota.update_id) || ota.is_emergency_launch === true) return;
  const id = ota.update_id.toLowerCase();
  const record = verified(rows, 'ota', digest(['ios', channel, ota.runtime_version, id]));
  const proof = { update: id.slice(0, 8), runtime: ota.runtime_version.slice(0, 8) };
  if (record === null || (record && !(Date.parse(record.publishedAt) <= Date.parse(details.occurredAt))))
    return proof;
  if (record) {
    proof.published = kst(record.publishedAt);
    proof.publishedAt = record.publishedAt;
  }

  // 사용자 정의 컨텍스트는 같은 이벤트의 Expo 식별자 세 가지가 모두 일치해야 한다.
  const report = event.contexts.safori_ota;
  const matches =
    report?.channel === ota.channel &&
    report.update_id === ota.update_id &&
    report.runtime_version === ota.runtime_version &&
    hex(report.git_sha, 40);
  if (hex(record?.commit, 40)) {
    if (matches && record.commit !== report.git_sha) proof.commitConflict = true;
    else proof.commit = record.commit.slice(0, 8);
  } else if (matches) proof.reportedCommit = report.git_sha.slice(0, 8);
  return proof;
}

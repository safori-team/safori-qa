// 한 이슈와 환경에 해당하는 Sentry 이벤트 목록을 표준 입력으로 받는다.
// 페이지 완전성을 보장할 수 없으므로 적은 건수를 근거로 요약을 추천하지 않는다.
import { readFileSync } from 'node:fs';
import { eventDetails } from '../sentry-details.js';
import { triageMetadata } from '../sentry-query.js';
import { otaEvidence } from '../verification.js';
import { classify } from '../triage.js';

try {
  const rows = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(rows) || !rows.length) throw Error();
  const ids = new Set();
  const samples = [];
  let scope;
  for (const event of rows) {
    const tags = Object.fromEntries(event.tags.map((t) => [t.key, t.value]));
    const key = JSON.stringify([event.groupID, event.projectID, tags.environment]);
    const time = Date.parse(event.dateCreated);
    if (
      !tags.environment ||
      !event.groupID ||
      !event.projectID ||
      !event.eventID ||
      !Number.isFinite(time) ||
      (scope && scope !== key)
    )
      throw Error();
    scope = key;
    if (ids.has(event.eventID)) continue;
    ids.add(event.eventID);
    const card = { environment: tags.environment };
    const { details } = eventDetails(event, tags, card);
    samples.push({
      time,
      card,
      found: {
        details,
        loginProof: { ota: otaEvidence(event, card, details) },
        ...triageMetadata(event, tags, card),
      },
    });
  }
  samples.sort((a, b) => a.time - b.time);
  const counts = {};
  let previous,
    start = 0;
  for (const [i, { time, card, found }] of samples.entries()) {
    while (samples[start].time <= time - 600000) start++;
    found.stats = { recent: { tenMinuteCount: i - start + 1, partial: true } };
    const row = classify(card, found, previous, time);
    const group = [row.area, row.family, row.route, row.reason].join(' · ');
    counts[group] = (counts[group] ?? 0) + 1;
    previous = { ...row, received: time };
  }
  console.log(JSON.stringify({ samples: samples.length, partial: true, counts }));
} catch {
  console.error('같은 이슈와 환경의 Sentry 상세 이벤트 목록이 필요합니다.');
  process.exitCode = 1;
}

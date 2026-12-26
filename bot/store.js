import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// 단일 Gateway 프로세스, 영속 볼륨 하나. 작업과 결정 기록은 스레드별로 분리한다.
export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, received INTEGER);
    CREATE TABLE IF NOT EXISTS tasks(thread TEXT PRIMARY KEY, body TEXT, updated INTEGER);
    CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY, thread TEXT, body TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS incidents(key TEXT PRIMARY KEY, thread TEXT, opened INTEGER);
    CREATE TABLE IF NOT EXISTS discord_alert_groups(
      key TEXT PRIMARY KEY, channel TEXT, thread TEXT, receipt TEXT, total INTEGER, updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS alert_chats(
      thread TEXT, actor TEXT, body TEXT, updated INTEGER, PRIMARY KEY(thread,actor)
    );
  `);
  // 중간에 종료된 작업을 재발행하지 않는다. 발행 확인은 다음 요청에서 수행한다.
  db.exec(`UPDATE tasks SET body=json_set(body,'$.state','handoff','$.reason','재시작 후 확인 필요')
    WHERE json_extract(body,'$.state')='running'`);
  return {
    seen: (id) => !db.prepare('INSERT OR IGNORE INTO events VALUES (?,?)').run(id, Date.now()).changes,
    get: (thread) =>
      JSON.parse(db.prepare('SELECT body FROM tasks WHERE thread=?').get(thread)?.body ?? 'null'),
    forget: (id) => db.prepare('DELETE FROM events WHERE id=?').run(id),
    sentryCount: (since) =>
      db
        .prepare(
          "SELECT count(*) AS total FROM events WHERE id GLOB 'alert:sentry:*:false' AND received >= ?",
        )
        .get(since).total,
    discordSentryCount: (since) =>
      db
        .prepare("SELECT count(*) AS total FROM events WHERE id GLOB 'sentry-discord:*' AND received >= ?")
        .get(since).total,
    dueAlerts: (now) =>
      db
        .prepare(
          `
      SELECT a.thread FROM alert_chats a
      LEFT JOIN tasks t ON t.thread=a.thread
      WHERE a.actor='' AND json_extract(a.body,'$.nextCheck')<=?
      AND a.updated>=? AND (
         (t.thread IS NULL AND json_extract(a.body,'$.failed')=1)
         OR (json_extract(t.body,'$.state')='handoff' AND json_extract(t.body,'$.retryable')=1
             AND json_extract(t.body,'$.version')<3 AND json_extract(t.body,'$.pr') IS NULL AND json_extract(t.body,'$.pending') IS NULL))
      ORDER BY a.updated LIMIT 5
    `,
        )
        .all(now, now - 3600000),
    recentGroups: (channel, since) =>
      db
        .prepare(
          'SELECT thread,total,updated FROM discord_alert_groups WHERE channel=? AND updated>=? ORDER BY updated DESC LIMIT 25',
        )
        .all(channel, since),
    discordGroup: (key) => db.prepare('SELECT * FROM discord_alert_groups WHERE key=?').get(key),
    isCurrentGroup: (thread, channel) =>
      !!db.prepare('SELECT 1 FROM discord_alert_groups WHERE thread=? AND channel=?').get(thread, channel),
    hasAlert: (thread) => !!db.prepare('SELECT 1 FROM events WHERE id=?').get('sentry-discord:' + thread),
    alertChat(thread, actor = '') {
      return JSON.parse(
        db.prepare('SELECT body FROM alert_chats WHERE thread=? AND actor=?').get(thread, actor)?.body ??
          'null',
      );
    },
    saveAlertChat(thread, body, actor = '') {
      db.prepare('INSERT OR REPLACE INTO alert_chats VALUES (?,?,?,?)').run(
        thread,
        actor,
        JSON.stringify(body),
        Date.now(),
      );
    },
    startDiscordGroup(key, channel, thread, receipt) {
      db.prepare('INSERT OR REPLACE INTO discord_alert_groups VALUES (?,?,?,?,1,?)').run(
        key,
        channel,
        thread,
        receipt ?? null,
        Date.now(),
      );
    },
    repeatDiscordGroup(key) {
      return db
        .prepare('UPDATE discord_alert_groups SET total=total+1, updated=? WHERE key=? RETURNING total')
        .get(Date.now(), key).total;
    },
    sentryJobs: () =>
      db
        .prepare(
          `
      SELECT body FROM tasks WHERE updated >= ?
      AND json_extract(body,'$.sentry.issue') IS NOT NULL
      AND json_extract(body,'$.state') IN ('ready','handoff')
      AND (json_extract(body,'$.pending.sha') IS NOT NULL OR json_extract(body,'$.pr.sha') IS NOT NULL)
      AND json_extract(body,'$.poll.done') IS NOT 1
    `,
        )
        .all(Date.now() - 86400000)
        .map((row) => JSON.parse(row.body)),
    published: () =>
      db
        .prepare(
          "SELECT body FROM tasks WHERE json_extract(body,'$.pr.sha') IS NOT NULL AND json_extract(body,'$.state') != 'done'",
        )
        .all()
        .map((row) => JSON.parse(row.body)),
    save(task) {
      db.prepare('INSERT OR REPLACE INTO tasks VALUES (?,?,?)').run(
        task.thread,
        JSON.stringify(task),
        Date.now(),
      );
    },
    record(thread, data) {
      db.prepare('INSERT INTO decisions(thread,body,created) VALUES (?,?,?)').run(
        thread,
        JSON.stringify(data),
        Date.now(),
      );
    },
    incident: (key) => db.prepare('SELECT * FROM incidents WHERE key=?').get(key),
    link: (key, thread) =>
      db.prepare('INSERT OR REPLACE INTO incidents VALUES (?,?,?)').run(key, thread, Date.now()),
    openIncidents: () => db.prepare('SELECT * FROM incidents').all(),
    unlink: (thread) => db.prepare('DELETE FROM incidents WHERE thread=?').run(thread),
    clean() {
      const cutoff = Date.now() - 30 * 86400000;
      for (const [table, time] of [
        ['events', 'received'],
        ['decisions', 'created'],
        ['discord_alert_groups', 'updated'],
        ['alert_chats', 'updated'],
        ['tasks', 'updated'],
      ]) {
        db.prepare(
          `DELETE FROM ${table} WHERE ${time} < ? AND ${table === 'tasks' ? "json_extract(body,'$.state')='done'" : '1'}`,
        ).run(cutoff);
      }
    },
    close: () => db.close(),
  };
}

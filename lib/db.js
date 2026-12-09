// SQLite 저장소 (Node 22.13+ 내장 node:sqlite — 외부 패키지 없음)
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
-- 대화방은 하나. 누가 보냈는지는 저장하지 않는다.
-- edit_hash 는 보낸 브라우저만 가진 수정/삭제 키의 해시
-- AUTOINCREMENT: 지운 메시지 번호를 다시 쓰지 않는다(놓친 메시지 이어받기·내 메시지 표시가 번호에 기대므로)
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  body       TEXT NOT NULL,
  reply_to   INTEGER,
  edit_hash  TEXT NOT NULL DEFAULT '',
  likes      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 좋아요: 같은 브라우저는 한 메시지에 한 번만
CREATE TABLE IF NOT EXISTS likes (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  liker_hash TEXT NOT NULL,
  PRIMARY KEY (message_id, liker_hash)
);

-- 첨부 사진·파일. 올린 직후엔 message_id 가 비어 있고, 메시지를 보낼 때 붙는다.
-- 실제 파일은 업로드 폴더에 id 이름으로 저장한다.
CREATE TABLE IF NOT EXISTS files (
  id         TEXT PRIMARY KEY,
  message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_by_message ON files(message_id);

-- 답장·하트 알림(웹 푸시). 알림을 켠 기기의 알림 주소(브라우저 회사가 발급한 무작위 주소)와,
-- 그 기기에서 보낸 메시지를 잇는다. 메시지가 지워지면 연결도 지워진다.
CREATE TABLE IF NOT EXISTS push_subs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_watch (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  sub_id     INTEGER NOT NULL REFERENCES push_subs(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, sub_id)
);
CREATE INDEX IF NOT EXISTS push_watch_by_sub ON push_watch(sub_id);

-- 서버 설정값 (알림 서명 키 등)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** 번호를 다시 쓰던 예전 messages 테이블을 AUTOINCREMENT 테이블로 옮긴다(내용·좋아요·첨부 그대로) */
function migrateMessages(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  if (!row || /AUTOINCREMENT/i.test(row.sql)) return;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    tx(db, () => {
      db.exec(`CREATE TABLE messages_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, reply_to INTEGER,
        edit_hash TEXT NOT NULL DEFAULT '', likes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        INSERT INTO messages_new (id, body, reply_to, edit_hash, likes, created_at)
          SELECT id, body, reply_to, edit_hash, likes, created_at FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_new RENAME TO messages;`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 3000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  migrateMessages(db);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** 여러 문장을 하나의 트랜잭션으로 */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

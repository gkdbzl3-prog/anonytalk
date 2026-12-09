// SQLite 저장소 (Node 22.13+ 내장 node:sqlite — 외부 패키지 없음)
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
-- 대화방은 하나. 누가 보냈는지는 저장하지 않는다.
-- edit_hash 는 보낸 브라우저만 가진 수정/삭제 키의 해시
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY,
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
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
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

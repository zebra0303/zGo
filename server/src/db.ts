import Database from "better-sqlite3";
import path from "path";
import fs from "fs";

const dbDir = path.resolve(__dirname, "../database");
// Allow overriding SQLite path (e.g. ":memory:" in automated tests) without touching local data
const dbPath = process.env.ZGO_DB_PATH || path.join(dbDir, "zgo.db");
if (dbPath !== ":memory:" && !fs.existsSync(path.dirname(dbPath))) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

const db: InstanceType<typeof Database> = new Database(dbPath);

// perf: WAL mode and busy_timeout for concurrent reads/writes
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("foreign_keys = ON");

db.exec(`CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  aiDifficulty INTEGER,
  humanColor TEXT,
  winner TEXT,
  date TEXT NOT NULL,
  sgfData TEXT NOT NULL
)`);

// refactor: system_settings for auth + admin config
db.exec(`CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`);

// Online rooms for multiplayer
db.exec(`CREATE TABLE IF NOT EXISTS online_rooms (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'waiting',
  board_size INTEGER NOT NULL DEFAULT 19,
  handicap INTEGER NOT NULL DEFAULT 0,
  host_nickname TEXT NOT NULL,
  host_character TEXT NOT NULL,
  host_color TEXT NOT NULL DEFAULT 'BLACK',
  guest_nickname TEXT,
  guest_character TEXT,
  moves TEXT DEFAULT '[]',
  current_player TEXT DEFAULT 'BLACK',
  undo_host_used INTEGER DEFAULT 0,
  undo_guest_used INTEGER DEFAULT 0,
  winner TEXT,
  result_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);

db.exec(`CREATE TABLE IF NOT EXISTS online_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (room_id) REFERENCES online_rooms(id) ON DELETE CASCADE
)`);

db.exec(
  `CREATE INDEX IF NOT EXISTS idx_online_chat_room_id ON online_chat(room_id)`,
);
// Index status + updated_at to keep periodic online room retention cleanup fast
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_online_rooms_status_updated ON online_rooms(status, updated_at)`,
);

const WAITING_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const runOnlineRoomCleanup = db.transaction(
  (waitingCutoff: string, staleCutoff: string) => {
    // Delete child online_chat rows explicitly so legacy DBs created without ON DELETE CASCADE succeed
    db.prepare(
      `DELETE FROM online_chat WHERE room_id IN (
        SELECT id FROM online_rooms WHERE status = 'waiting' AND updated_at < ?
      )`,
    ).run(waitingCutoff);

    const waitingResult = db
      .prepare(
        `DELETE FROM online_rooms WHERE status = 'waiting' AND updated_at < ?`,
      )
      .run(waitingCutoff);

    db.prepare(
      `DELETE FROM online_chat WHERE room_id IN (
        SELECT id FROM online_rooms WHERE status != 'waiting' AND updated_at < ?
      )`,
    ).run(staleCutoff);

    const staleResult = db
      .prepare(
        `DELETE FROM online_rooms WHERE status != 'waiting' AND updated_at < ?`,
      )
      .run(staleCutoff);

    return {
      deletedWaiting: waitingResult.changes,
      deletedStale: staleResult.changes,
    };
  },
);

/** Delete abandoned waiting rooms (>24h) and old finished/stale rooms (>30d). */
export function cleanupOldOnlineRooms(nowMs = Date.now()): {
  deletedWaiting: number;
  deletedStale: number;
} {
  const waitingCutoff = new Date(nowMs - WAITING_ROOM_TTL_MS).toISOString();
  const staleCutoff = new Date(nowMs - STALE_ROOM_TTL_MS).toISOString();
  return runOnlineRoomCleanup(waitingCutoff, staleCutoff);
}

console.log("Connected to the SQLite database at", dbPath);

export default db;

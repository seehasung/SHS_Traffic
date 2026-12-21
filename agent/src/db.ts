import Database from 'better-sqlite3';
import { dbPath } from './paths';
import { DEFAULT_SETTINGS } from '@shared/types';

let _db: Database.Database | null = null;

export function db(): Database.Database {
  if (_db) return _db;
  _db = new Database(dbPath());
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  migrate(_db);
  return _db;
}

function migrate(db: Database.Database) {
  // 매우 단순한 버전 테이블 — 0 → 1 한 번만 마이그레이션.
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);`);
  const row = db.prepare(`SELECT version FROM schema_version`).get() as { version: number } | undefined;
  const current = row?.version ?? 0;

  if (current < 1) {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE knowledges (
        id TEXT PRIMARY KEY,
        keyword TEXT NOT NULL,
        item_name TEXT NOT NULL,
        purchase_name TEXT,
        group_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE naver_accounts (
        id TEXT PRIMARY KEY,
        naver_id TEXT NOT NULL,
        naver_password TEXT NOT NULL,
        user_agent TEXT
      );

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL,
        level TEXT NOT NULL,
        progress_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_logs_created_at ON logs(created_at);
    `);

    db.prepare(`INSERT INTO settings(key, value) VALUES('app', ?)`).run(JSON.stringify(DEFAULT_SETTINGS));

    if (row) db.prepare(`UPDATE schema_version SET version = 1`).run();
    else db.prepare(`INSERT INTO schema_version(version) VALUES(1)`).run();
  }

  const current2 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current2 < 2) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS keyword_groups (
        id TEXT PRIMARY KEY,
        group_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    db.prepare(`UPDATE schema_version SET version = 2`).run();
  }

  const current3 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current3 < 3) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        login_id TEXT NOT NULL UNIQUE,
        login_password TEXT NOT NULL,
        assigned_group_names TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `);
    db.prepare(`UPDATE schema_version SET version = 3`).run();
  }

  const current4 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current4 < 4) {
    const cols = db.pragma('table_info(workers)') as { name: string }[];
    if (!cols.some((c) => c.name === 'settings_override')) {
      db.exec(`ALTER TABLE workers ADD COLUMN settings_override TEXT DEFAULT NULL;`);
    }
    db.prepare(`UPDATE schema_version SET version = 4`).run();
  }

  const current5 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current5 < 5) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        product_name TEXT NOT NULL,
        product_number TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    db.prepare(`UPDATE schema_version SET version = 5`).run();
  }

  const current6 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current6 < 6) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        message TEXT NOT NULL,
        level TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_worker_logs_worker_id ON worker_logs(worker_id);
      CREATE INDEX idx_worker_logs_created_at ON worker_logs(created_at);
    `);
    db.prepare(`UPDATE schema_version SET version = 6`).run();
  }

  const current7 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current7 < 7) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS failed_keywords (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worker_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        keyword TEXT NOT NULL,
        item_name TEXT NOT NULL,
        purchase_name TEXT,
        group_name TEXT,
        pages_scanned INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_failed_keywords_worker_id ON failed_keywords(worker_id);
      CREATE INDEX idx_failed_keywords_created_at ON failed_keywords(created_at);
    `);
    db.prepare(`UPDATE schema_version SET version = 7`).run();
  }

  const current8 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current8 < 8) {
    // knowledges.is_active: 키워드별 on/off (기본 켜짐)
    const kCols = db.pragma('table_info(knowledges)') as { name: string }[];
    if (!kCols.some((c) => c.name === 'is_active')) {
      db.exec(`ALTER TABLE knowledges ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;`);
    }
    // failed_keywords.knowledge_id: 어느 키워드 행에서 실패했는지 추적 → 자동 비활성화에 사용
    const fCols = db.pragma('table_info(failed_keywords)') as { name: string }[];
    if (!fCols.some((c) => c.name === 'knowledge_id')) {
      db.exec(`ALTER TABLE failed_keywords ADD COLUMN knowledge_id TEXT DEFAULT NULL;`);
    }
    db.prepare(`UPDATE schema_version SET version = 8`).run();
  }

  const current9 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current9 < 9) {
    // knowledges.mode: 'shopping' (기본) 또는 'blog'
    const kCols9 = db.pragma('table_info(knowledges)') as { name: string }[];
    if (!kCols9.some((c) => c.name === 'mode')) {
      db.exec(`ALTER TABLE knowledges ADD COLUMN mode TEXT NOT NULL DEFAULT 'shopping';`);
    }
    // knowledges.site_url: 블로그 모드에서 매칭할 URL/제목
    if (!kCols9.some((c) => c.name === 'site_url')) {
      db.exec(`ALTER TABLE knowledges ADD COLUMN site_url TEXT DEFAULT NULL;`);
    }
    db.prepare(`UPDATE schema_version SET version = 9`).run();
  }

  const current10 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current10 < 10) {
    // workers.mode: 'shopping' (기본) 또는 'blog'
    const wCols = db.pragma('table_info(workers)') as { name: string }[];
    if (!wCols.some((c) => c.name === 'mode')) {
      db.exec(`ALTER TABLE workers ADD COLUMN mode TEXT NOT NULL DEFAULT 'shopping';`);
    }
    // 설정 분리: 기존 'app' 키의 설정을 'app:shopping'과 'app:blog'로 복제
    const existingRow = db.prepare(`SELECT value FROM settings WHERE key = 'app'`).get() as { value: string } | undefined;
    if (existingRow) {
      db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES('app:shopping', ?)`).run(existingRow.value);
      db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES('app:blog', ?)`).run(existingRow.value);
    } else {
      const def = JSON.stringify(DEFAULT_SETTINGS);
      db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES('app:shopping', ?)`).run(def);
      db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES('app:blog', ?)`).run(def);
    }
    db.prepare(`UPDATE schema_version SET version = 10`).run();
  }

  const current11 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current11 < 11) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rank_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL,
        item_name TEXT NOT NULL,
        purchase_name TEXT,
        group_name TEXT,
        rank_position INTEGER,
        page_number INTEGER,
        found INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER NOT NULL
      );
    `);
    db.prepare(`UPDATE schema_version SET version = 11`).run();
  }

  const current12 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current12 < 12) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cafe_entries (
        id TEXT PRIMARY KEY,
        cafe_name TEXT NOT NULL,
        post_title TEXT NOT NULL,
        target_keyword TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crank_groups (
        id TEXT PRIMARY KEY,
        group_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crank_knowledges (
        id TEXT PRIMARY KEY,
        keyword TEXT NOT NULL,
        cafe_name TEXT NOT NULL,
        post_title TEXT NOT NULL,
        group_name TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crank_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL,
        cafe_name TEXT NOT NULL,
        post_title TEXT NOT NULL,
        group_name TEXT,
        rank_position INTEGER,
        found INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER NOT NULL
      );
    `);
    // C랭크 설정 초기값
    const def = JSON.stringify(DEFAULT_SETTINGS);
    db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES('app:crank', ?)`).run(def);

    db.prepare(`UPDATE schema_version SET version = 12`).run();
  }

  const current13 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current13 < 13) {
    // 순위 추적 리포트: 기록마다 "어느 워커가 했는지"를 남기고, 날짜 범위 조회를 빠르게 한다.
    const addColumn = (table: string, column: string) => {
      const cols = db.pragma(`table_info(${table})`) as { name: string }[];
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT DEFAULT NULL;`);
      }
    };
    addColumn('rank_checks', 'worker_id');
    addColumn('rank_checks', 'worker_name');
    // rank_checks.mode: 'shopping' 또는 'blog'. 비어 있으면 쇼핑(이전 기록은 모두 쇼핑이다).
    addColumn('rank_checks', 'mode');
    addColumn('crank_checks', 'worker_id');
    addColumn('crank_checks', 'worker_name');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rank_checks_checked_at ON rank_checks(checked_at);
      CREATE INDEX IF NOT EXISTS idx_crank_checks_checked_at ON crank_checks(checked_at);

      CREATE TABLE IF NOT EXISTS report_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        period_key TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_report_runs_period ON report_runs(kind, period_key);
    `);
    db.prepare(`UPDATE schema_version SET version = 13`).run();
  }

  const current14 = (db.prepare(`SELECT version FROM schema_version`).get() as { version: number }).version;
  if (current14 < 14) {
    // 광고를 뺀 전체 순위. 페이지마다 광고 개수가 달라 "(페이지-1)×40 + 순위" 로는 맞출 수 없어서
    // 워커가 직접 센 값을 그대로 받는다. 이전 기록에는 없으므로 비어 있을 수 있다.
    const cols = db.pragma(`table_info(rank_checks)`) as { name: string }[];
    if (!cols.some((c) => c.name === 'rank_absolute')) {
      db.exec(`ALTER TABLE rank_checks ADD COLUMN rank_absolute INTEGER DEFAULT NULL;`);
    }
    db.prepare(`UPDATE schema_version SET version = 14`).run();
  }
}

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./schema.ts";

export type Database = DatabaseSync;

/**
 * Open the private SQLite database and apply pending migrations.
 * Use ":memory:" for tests.
 */
export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  migrate(db);
  return db;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const safeTable = table.replaceAll('"', '""');
  const rows = db.prepare(`PRAGMA table_info("${safeTable}")`).all() as Record<string, unknown>[];
  return rows.some((row) => String(row["name"]) === column);
}

export function migrate(db: Database): number {
  const applied = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((row) => Number(row["version"])),
  );
  let count = 0;
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN");
    try {
      const guard = migration.skipIfColumn;
      if (guard === undefined || !hasColumn(db, guard.table, guard.name)) db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    count++;
  }
  return count;
}

/** Consistent single-file backup without stopping the app. */
export function backupDatabase(db: Database, targetPath: string): void {
  db.exec(`VACUUM INTO '${targetPath.replaceAll("'", "''")}'`);
}

/** Delete all local application data in this database connection. */
export function eraseDatabase(db: Database): void {
  db.exec("PRAGMA foreign_keys = OFF");
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row["name"]));
  db.exec("BEGIN");
  try {
    for (const table of tables) db.exec(`DELETE FROM "${table.replaceAll('"', '""')}"`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  db.exec("PRAGMA foreign_keys = ON");
}

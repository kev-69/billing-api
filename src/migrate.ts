import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTx, type Db } from "./db.js";

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const LOCK_ID = 727_001; // arbitrary constant for pg_advisory_xact_lock

/** Applies any migrations/*.sql files not yet recorded, in filename order, each in its own transaction. */
export async function migrate(db: Db, log: (msg: string) => void = console.log): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  for (const file of files) {
    await withTx(db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
      const done = await tx.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount) return;
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      await tx.query(sql);
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      log(`migration applied: ${file}`);
    });
  }
}

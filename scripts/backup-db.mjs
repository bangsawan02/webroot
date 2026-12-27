#!/usr/bin/env node
/**
 * Node fallback for scripts/backup-db.sh when python3 is unavailable
 * (e.g. the published container has Node 22 but no python3/git).
 * Produces the same artifact: an updated opencode.db.bak via SQLite
 * `VACUUM INTO` (consistent online snapshot; Node 22's node:sqlite has no
 * backup() API yet), integrity-checked, atomically renamed into place.
 * Git commit/push remains backup-db.sh's job when a checkout exists.
 *
 * Env:
 *   OPENCODE_DB               live DB path (default ~/.local/share/opencode/opencode.db)
 *   OPENCODE_DB_BACKUP_FILE   destination (default <repo>/opencode.db.bak)
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDb = process.env.OPENCODE_DB || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
const destEnv = process.env.OPENCODE_DB_BACKUP_FILE || "";
const destDb = destEnv
  ? (path.isAbsolute(destEnv) ? destEnv : path.join(repoRoot, destEnv))
  : path.join(repoRoot, "opencode.db.bak");

function fail(msg) {
  console.error(`[backup-db] ${msg}`);
  process.exit(1);
}

if (!existsSync(srcDb)) fail(`live DB not found: ${srcDb}`);
if (path.resolve(destDb) === path.resolve(srcDb)) fail("backup destination is the live DB path, refusing");

mkdirSync(path.dirname(destDb), { recursive: true });
const tmpDb = `${destDb}.tmp.${process.pid}`;
try {
  let src;
  try {
    src = new DatabaseSync(srcDb, { readOnly: true });
  } catch {
    src = new DatabaseSync(srcDb);
  }
  try {
    src.exec(`VACUUM INTO '${tmpDb.replaceAll("'", "''")}'`);
  } finally {
    src.close();
  }
  const check = new DatabaseSync(tmpDb, { readOnly: true });
  let row;
  try {
    row = check.prepare("PRAGMA integrity_check").get();
    if (row && row.integrity_check === "ok") {
      check.prepare("SELECT count(*) AS c FROM sqlite_master").get();
    }
  } finally {
    check.close();
  }
  if (!row || row.integrity_check !== "ok") fail(`integrity_check failed on new backup: ${JSON.stringify(row)}`);

  const hashFile = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  if (existsSync(destDb) && hashFile(tmpDb) === hashFile(destDb)) {
    rmSync(tmpDb, { force: true });
    console.log("[backup-db] unchanged, nothing to do");
    process.exit(0);
  }
  renameSync(tmpDb, destDb);
  try { chmodSync(destDb, 0o600); } catch { /* best effort */ }
  console.log(`[backup-db] backed up ${srcDb} -> ${destDb} (${readFileSync(destDb).length} bytes, via node:sqlite VACUUM INTO)`);
} catch (e) {
  try { rmSync(tmpDb, { force: true }); } catch { /* best effort */ }
  fail(`node sqlite backup failed: ${e.message}`);
}

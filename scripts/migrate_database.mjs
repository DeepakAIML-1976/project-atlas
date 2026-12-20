#!/usr/bin/env node
/**
 * Project Atlas — Enterprise Database Migration CLI
 *
 * Seamlessly migrates data from:
 *  - Local Workstation Embedded PostgreSQL (PGlite) -> Company PostgreSQL
 *  - Cloud Web Database (Supabase / Render)        -> Company PostgreSQL
 *  - Exported JSON Snapshot                         -> Company PostgreSQL
 *
 * Examples:
 *   node scripts/migrate_database.mjs --from pglite --to "postgresql://user:pass@company-db.internal:5432/atlas"
 *   node scripts/migrate_database.mjs --from "postgresql://old..." --to "postgresql://new..." --dry-run
 *   node scripts/migrate_database.mjs --from pglite --export "./atlas-backup.json"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lib/db/package.json", import.meta.url));
const { Pool } = require("pg");
const { PGlite } = require("@electric-sql/pglite");

const TABLES = [
  "atlas_workspaces",
  "atlas_users",
  "atlas_memberships",
  "atlas_twins",
  "atlas_twin_fields",
  "atlas_uploads",
  "atlas_sources",
  "atlas_meetings",
  "atlas_actions",
  "atlas_decisions",
  "atlas_knowledge_units",
  "atlas_email_drafts",
  "atlas_sent_emails",
  "atlas_meeting_contributions",
  "atlas_live_meetings",
  "atlas_meeting_triggers",
  "atlas_delegation_rules",
  "atlas_knowledge_links",
  "atlas_activity",
  "atlas_socratic_interviews",
  "atlas_benchmark_results",
  "atlas_linked_accounts",
  "atlas_twin_preferences",
  "atlas_app_health",
  "atlas_chat_drafts",
  "atlas_device_tokens",
];

function getArg(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function openSource(fromArg) {
  if (!fromArg || fromArg === "pglite" || fromArg.startsWith("pglite://")) {
    const dir = fromArg && fromArg.startsWith("pglite://")
      ? fromArg.slice("pglite://".length)
      : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".project-atlas"), "ProjectAtlas", "pgdata");
    console.log(`[Migrate] Opening Local Embedded PGlite database: ${dir}`);
    const pgl = new PGlite(dir);
    return {
      query: async (sql, params) => pgl.query(sql, params),
      close: async () => pgl.close(),
    };
  }
  if (fs.existsSync(fromArg)) {
    const snap = JSON.parse(fs.readFileSync(fromArg, "utf8"));
    console.log(`[Migrate] Loaded JSON snapshot: ${fromArg} (${snap.totalRows || 0} rows)`);
    return { snapshot: snap, close: async () => {} };
  }
  console.log(`[Migrate] Connecting to source PostgreSQL...`);
  const isLocal = fromArg.includes("localhost") || fromArg.includes("127.0.0.1");
  const pool = new Pool({ connectionString: fromArg, ssl: isLocal ? undefined : { rejectUnauthorized: false } });
  return {
    query: (sql, params) => pool.query(sql, params),
    close: () => pool.end(),
  };
}

async function main() {
  const fromArg = getArg("--from") || "pglite";
  const toArg = getArg("--to");
  const exportFile = getArg("--export");
  const dryRun = process.argv.includes("--dry-run");

  if (!toArg && !exportFile) {
    console.error("Usage: node scripts/migrate_database.mjs --from <pglite|postgres_url|snapshot.json> (--to <target_postgres_url> | --export <file.json>) [--dry-run]");
    process.exit(1);
  }

  const src = await openSource(fromArg);
  const data = {};
  let totalRead = 0;

  try {
    if (src.snapshot) {
      Object.assign(data, src.snapshot.data || {});
      for (const t of TABLES) totalRead += (data[t] || []).length;
    } else {
      for (const t of TABLES) {
        try {
          const res = await src.query(`SELECT * FROM "${t}"`);
          data[t] = res.rows || [];
          totalRead += data[t].length;
        } catch {
          data[t] = [];
        }
      }
    }

    if (exportFile) {
      const payload = {
        schemaVersion: "2.0",
        exportedAt: new Date().toISOString(),
        totalRows: totalRead,
        data,
      };
      fs.writeFileSync(exportFile, JSON.stringify(payload, null, 2), "utf8");
      console.log(`[Migrate] Exported ${totalRead} total rows across ${TABLES.length} tables to ${exportFile}`);
      return;
    }

    const isLocalTarget = toArg.includes("localhost") || toArg.includes("127.0.0.1");
    const targetPool = new Pool({ connectionString: toArg, ssl: isLocalTarget ? undefined : { rejectUnauthorized: false } });
    const client = await targetPool.connect();
    try {
      await client.query("SELECT 1");
      console.log(`[Migrate] Connected to target PostgreSQL (${dryRun ? "DRY RUN" : "LIVE MIGRATION"}).`);
      let totalInserted = 0;
      for (const t of TABLES) {
        const rows = data[t] || [];
        if (rows.length === 0) continue;
        if (dryRun) {
          console.log(`  [DRY RUN] ${t}: ${rows.length} row(s) ready to migrate`);
          continue;
        }
        let ins = 0;
        let skip = 0;
        for (const row of rows) {
          const cols = Object.keys(row);
          const colSql = cols.map((c) => `"${c}"`).join(", ");
          const ph = cols.map((_, i) => `$${i + 1}`).join(", ");
          const vals = cols.map((c) => {
            const v = row[c];
            if (v == null) return null;
            if (v instanceof Date) return v.toISOString();
            return typeof v === "object" ? JSON.stringify(v) : v;
          });
          try {
            const r = await client.query(`INSERT INTO "${t}" (${colSql}) VALUES (${ph}) ON CONFLICT DO NOTHING`, vals);
            if ((r.rowCount || 0) > 0) ins++;
            else skip++;
          } catch {
            skip++;
          }
        }
        totalInserted += ins;
        console.log(`  ${t}: ${ins} inserted, ${skip} skipped (${rows.length} source rows)`);
      }
      console.log(`[Migrate] Complete! Total read: ${totalRead} | Total inserted: ${totalInserted}`);
    } finally {
      client.release();
      await targetPool.end();
    }
  } finally {
    await src.close();
  }
}

main().catch((err) => {
  console.error("[Migrate] Failed:", err?.message || err);
  process.exit(1);
});

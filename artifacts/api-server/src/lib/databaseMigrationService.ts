import { createTargetPgPool, pool, dbEngine, dbLocationLabel, parseConnectionStringToPgConfig } from "@workspace/db";
import { runFullSchemaBootstrapOnClient } from "./createTables.js";

/**
 * Exact foreign-key topological order of all Atlas tables so exports, imports,
 * and live database-to-database migrations never hit FK constraint errors.
 */
export const ATLAS_MIGRATION_TABLES = [
  "atlas_workspaces",
  "atlas_users",
  "atlas_user_sessions",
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
  "atlas_change_control",
] as const;

export interface DatabaseSnapshot {
  schemaVersion: string;
  exportedAt: string;
  sourceEngine: string;
  sourceLocation: string;
  tableCounts: Record<string, number>;
  totalRows: number;
  data: Record<string, Array<Record<string, unknown>>>;
}

export interface DatabaseMigrationReport {
  success: boolean;
  dryRun: boolean;
  sourceEngine: string;
  targetHost: string;
  totalRowsRead: number;
  totalRowsMigrated: number;
  tables: Array<{
    table: string;
    sourceCount: number;
    inserted: number;
    skipped: number;
  }>;
  completedAt: string;
}

function serializeValueForPg(val: unknown): unknown {
  if (val === undefined) return null;
  if (val === null) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "object") {
    return JSON.stringify(val);
  }
  return val;
}

/**
 * Exports all Atlas tables from the currently active database (Local PGlite OR Cloud PostgreSQL)
 * into a portable, versioned migration snapshot.
 */
export async function exportFullDatabaseSnapshot(options?: {
  excludeSessions?: boolean;
}): Promise<DatabaseSnapshot> {
  const data: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};
  let totalRows = 0;

  for (const table of ATLAS_MIGRATION_TABLES) {
    if (options?.excludeSessions && table === "atlas_user_sessions") {
      data[table] = [];
      tableCounts[table] = 0;
      continue;
    }
    try {
      const res = await pool.query(`SELECT * FROM "${table}"`);
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      data[table] = rows;
      tableCounts[table] = rows.length;
      totalRows += rows.length;
    } catch {
      data[table] = [];
      tableCounts[table] = 0;
    }
  }

  return {
    schemaVersion: "2.0",
    exportedAt: new Date().toISOString(),
    sourceEngine: dbEngine,
    sourceLocation: dbLocationLabel,
    tableCounts,
    totalRows,
    data,
  };
}

async function insertRowsIdempotently(
  queryFn: (sqlText: string, params?: unknown[]) => Promise<{ rowCount?: number | null }>,
  table: string,
  rows: Array<Record<string, unknown>>,
): Promise<{ inserted: number; skipped: number }> {
  let inserted = 0;
  let skipped = 0;

  for (const row of rows) {
    const cols = Object.keys(row);
    if (cols.length === 0) continue;
    const colList = cols.map((c) => `"${c}"`).join(", ");
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(", ");
    const values = cols.map((c) => serializeValueForPg(row[c]));
    const stmt = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
    try {
      const res = await queryFn(stmt, values);
      const affected = Number(res?.rowCount ?? 0);
      if (affected > 0) inserted += affected;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  return { inserted, skipped };
}

/**
 * Imports a previously exported Atlas DatabaseSnapshot into the active database idempotently.
 */
export async function importSnapshotIntoCurrentDb(snapshot: DatabaseSnapshot): Promise<{
  totalRowsImported: number;
  tables: Array<{ table: string; sourceCount: number; inserted: number; skipped: number }>;
}> {
  if (!snapshot || typeof snapshot !== "object" || !snapshot.data) {
    throw new Error("Invalid snapshot format: expected an Atlas migration snapshot object.");
  }

  await runFullSchemaBootstrapOnClient((stmt) => pool.query(stmt));

  const tables: Array<{ table: string; sourceCount: number; inserted: number; skipped: number }> = [];
  let totalRowsImported = 0;

  for (const table of ATLAS_MIGRATION_TABLES) {
    const rows = Array.isArray(snapshot.data[table]) ? snapshot.data[table] : [];
    if (rows.length === 0) {
      tables.push({ table, sourceCount: 0, inserted: 0, skipped: 0 });
      continue;
    }
    const { inserted, skipped } = await insertRowsIdempotently(
      (sqlText, params) => pool.query(sqlText, params),
      table,
      rows,
    );
    totalRowsImported += inserted;
    tables.push({ table, sourceCount: rows.length, inserted, skipped });
  }

  return { totalRowsImported, tables };
}

/**
 * Live Database Migration Engine:
 * Migrates ALL data from the currently active database (Local Embedded PGlite OR Cloud Supabase)
 * directly into a target Company PostgreSQL database (on-prem, Azure Postgres, AWS RDS, etc.).
 */
export async function migrateCurrentDbToTargetPostgres(
  targetDatabaseUrl: string,
  options?: { dryRun?: boolean; includeSessions?: boolean },
): Promise<DatabaseMigrationReport> {
  const dryRun = Boolean(options?.dryRun);
  const pgConfig = parseConnectionStringToPgConfig(targetDatabaseUrl);
  const targetHost = pgConfig.host ? `${pgConfig.host}:${pgConfig.port || 5432}/${pgConfig.database || "postgres"}` : "target-postgres";

  const snapshot = await exportFullDatabaseSnapshot({ excludeSessions: !options?.includeSessions });

  const targetPool = createTargetPgPool(targetDatabaseUrl);
  const client = await targetPool.connect();
  try {
    // Verify connectivity
    await client.query("SELECT 1");

    const tables: DatabaseMigrationReport["tables"] = [];
    let totalRowsMigrated = 0;

    if (!dryRun) {
      // Ensure full schema exists on target Company PostgreSQL database
      await runFullSchemaBootstrapOnClient((stmt) => client.query(stmt));
    }

    for (const table of ATLAS_MIGRATION_TABLES) {
      const rows = snapshot.data[table] || [];
      if (dryRun || rows.length === 0) {
        tables.push({ table, sourceCount: rows.length, inserted: 0, skipped: 0 });
        continue;
      }
      const { inserted, skipped } = await insertRowsIdempotently(
        (sqlText, params) => client.query(sqlText, params),
        table,
        rows,
      );
      totalRowsMigrated += inserted;
      tables.push({ table, sourceCount: rows.length, inserted, skipped });
    }

    return {
      success: true,
      dryRun,
      sourceEngine: dbEngine,
      targetHost,
      totalRowsRead: snapshot.totalRows,
      totalRowsMigrated,
      tables,
      completedAt: new Date().toISOString(),
    };
  } finally {
    client.release();
    await targetPool.end();
  }
}

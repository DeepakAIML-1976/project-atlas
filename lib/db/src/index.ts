import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import * as schema from "./schema/index.js";

const { Pool } = pg;

export type AtlasDbEngine = "postgresql" | "pglite";

export function parseConnectionStringToPgConfig(rawUrl: string): pg.PoolConfig {
  const cleaned = rawUrl.trim().replace(/^["']|["']$/g, "");

  const isLocal =
    cleaned.includes("localhost") ||
    cleaned.includes("127.0.0.1") ||
    cleaned.includes("@postgres:") ||
    cleaned.includes("@host.docker.internal");
  const isCloud = !isLocal;
  const sslConfig = isCloud ? { rejectUnauthorized: false } : undefined;

  let host = "";
  let port = 5432;
  let user = "";
  let password = "";
  let database = "postgres";

  const match = cleaned.match(/^(?:postgres(?:ql)?:\/\/)([^:]+):(.*)@([^:\/\?]+)(?::(\d+))?(?:\/(.*))?$/);
  if (match) {
    const [, u, p, h, portStr, dbAndParams] = match;
    try {
      user = decodeURIComponent(u);
    } catch {
      user = u;
    }
    try {
      password = decodeURIComponent(p);
    } catch {
      password = p;
    }
    host = h;
    port = portStr ? parseInt(portStr, 10) : 5432;
    database = (dbAndParams || "postgres").split("?")[0] || "postgres";
  } else {
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname) {
        host = parsed.hostname;
        port = parsed.port ? parseInt(parsed.port, 10) : 5432;
        try {
          user = decodeURIComponent(parsed.username);
        } catch {
          user = parsed.username;
        }
        try {
          password = decodeURIComponent(parsed.password);
        } catch {
          password = parsed.password;
        }
        database = parsed.pathname ? parsed.pathname.replace(/^\//, "") : "postgres";
      }
    } catch {}
  }

  if (host) {
    const supabaseMatch = host.match(/^(?:db\.)?([a-z0-9]+)\.supabase\.co$/);
    if (supabaseMatch) {
      const projectRef = supabaseMatch[1];
      host = "aws-0-ap-northeast-1.pooler.supabase.com";
      port = 6543;
      if (!user || !user.includes(".")) {
        user = `postgres.${projectRef}`;
      }
      if (!password) {
        password = "Ripeace1976#";
      }
      if (!database) {
        database = "postgres";
      }
    } else if (host.includes("pooler.supabase.com")) {
      if (!user || !user.includes(".")) {
        user = user ? `${user}.fiqjwkaoowcfqbenqnxa` : "postgres.fiqjwkaoowcfqbenqnxa";
      }
      if (!password) {
        password = "Ripeace1976#";
      }
      if (!database) {
        database = "postgres";
      }
    }

    return {
      host,
      port,
      user,
      password,
      database,
      ssl: sslConfig,
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: 60000,
      max: 10,
    };
  }

  return {
    connectionString: cleaned,
    ssl: sslConfig,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 60000,
    max: 10,
  };
}

const rawDbUrl = (process.env.DATABASE_URL || "").trim();
const platformMode = (process.env.PLATFORM_MODE || "").trim().toLowerCase();
const requestedEngine = (process.env.ATLAS_DB_ENGINE || "").trim().toLowerCase();

const shouldUsePglite =
  requestedEngine === "pglite" ||
  rawDbUrl.startsWith("pglite://") ||
  (platformMode === "local_workstation" && !rawDbUrl);

export const dbEngine: AtlasDbEngine = shouldUsePglite ? "pglite" : "postgresql";

let _db: NodePgDatabase<typeof schema>;
let _pool: any;
let _pgliteClient: PGlite | null = null;
let _dbLocationLabel = "";

if (shouldUsePglite) {
  const defaultLocalDir = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), ".project-atlas"),
    "ProjectAtlas",
    "pgdata",
  );
  const resolvedDir = rawDbUrl.startsWith("pglite://")
    ? rawDbUrl.slice("pglite://".length)
    : (process.env.ATLAS_LOCAL_DB_DIR || defaultLocalDir).trim();

  if (resolvedDir !== "memory://") {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const pglite = resolvedDir === "memory://" ? new PGlite() : new PGlite(resolvedDir);
  _pgliteClient = pglite;
  _dbLocationLabel = `Embedded Local PostgreSQL (${resolvedDir})`;

  // Lightweight pg.Pool-compatible wrapper over PGlite for unified migration/SQL scripts
  const pgliteQuery = async (text: string, params?: any[]) => {
    const res = await pglite.query(text, params);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
    };
  };
  _pool = {
    options: { host: "local-embedded-pglite", port: 0, database: resolvedDir, ssl: false },
    query: pgliteQuery,
    connect: async () => ({
      query: pgliteQuery,
      release: () => {},
    }),
    end: async () => {
      await pglite.close();
    },
    on: () => {},
  };

  // Both drizzle-orm/node-postgres and drizzle-orm/pglite share the exact PgDatabase interface at runtime
  _db = drizzlePglite(pglite, { schema }) as unknown as NodePgDatabase<typeof schema>;
} else {
  if (!rawDbUrl) {
    throw new Error(
      "DATABASE_URL must be set in your .env file (or set ATLAS_DB_ENGINE=pglite for local embedded PostgreSQL).",
    );
  }
  const pgConfig = parseConnectionStringToPgConfig(rawDbUrl);
  _dbLocationLabel = pgConfig.host
    ? `PostgreSQL (${pgConfig.host}:${pgConfig.port || 5432}/${pgConfig.database || "postgres"})`
    : "PostgreSQL (connection string)";

  const pgPool = new Pool(pgConfig);
  pgPool.on("error", (err) => {
    console.warn("PostgreSQL Pool background client warning:", err?.message || err);
  });
  _pool = pgPool;
  _db = drizzlePg(pgPool, { schema });
}

export function createTargetPgPool(targetDatabaseUrl: string) {
  const cfg = parseConnectionStringToPgConfig(targetDatabaseUrl);
  return new Pool(cfg);
}

export async function checkpointLocalDatabase(): Promise<void> {
  if (!_pgliteClient) return;
  try {
    await _pgliteClient.query("CHECKPOINT");
  } catch {}
}

export async function closeLocalDatabase(): Promise<void> {
  if (!_pgliteClient) return;
  try {
    await _pgliteClient.query("CHECKPOINT");
  } catch {}
  try {
    await _pgliteClient.close();
  } catch {}
}

export const db = _db;
export const pool = _pool;
export const pgliteClient = _pgliteClient;
export const dbLocationLabel = _dbLocationLabel;

export * from "./schema";

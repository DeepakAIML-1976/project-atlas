import { createRequire } from "node:module";
const require = createRequire(new URL("../lib/db/package.json", import.meta.url));
const { Pool } = require("pg");

const pool = new Pool({
  host: "aws-0-ap-northeast-1.pooler.supabase.com",
  port: 6543,
  user: "postgres.fiqjwkaoowcfqbenqnxa",
  password: "Ripeace1976#",
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query(`
      ALTER TABLE "atlas_knowledge_units"
        ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS "priority" text NOT NULL DEFAULT 'standard',
        ADD COLUMN IF NOT EXISTS "usage_count" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone,
        ADD COLUMN IF NOT EXISTS "last_used_channel" text,
        ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now();
      CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_active_idx" ON "atlas_knowledge_units" ("is_active");
    `);
    const res = await client.query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'atlas_knowledge_units'
        AND column_name IN ('is_active', 'priority', 'usage_count', 'last_used_at', 'last_used_channel', 'updated_at')
      ORDER BY column_name;
    `);
    console.log("Verified columns on atlas_knowledge_units:", res.rows);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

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
      ALTER TABLE "atlas_live_meetings"
        ADD COLUMN IF NOT EXISTS "meeting_script_notes" text,
        ADD COLUMN IF NOT EXISTS "meeting_talking_points" jsonb NOT NULL DEFAULT '[]'::jsonb;
    `);
    const res = await client.query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'atlas_live_meetings'
        AND column_name IN ('meeting_script_notes', 'meeting_talking_points')
      ORDER BY column_name;
    `);
    console.log("Verified columns on atlas_live_meetings:", res.rows);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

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
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_at" timestamp with time zone;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_status" text NOT NULL DEFAULT 'none';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_lead_minutes" integer NOT NULL DEFAULT 2;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "join_mode" text NOT NULL DEFAULT 'teams_desktop_app';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "interaction_mode_override" text NOT NULL DEFAULT 'use_global';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "post_disclosure" boolean NOT NULL DEFAULT true;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "last_alarm_error" text;
      ALTER TABLE "atlas_twin_preferences" ADD COLUMN IF NOT EXISTS "meeting_interaction_policy" jsonb;
    `);
    console.log("Successfully ensured alarm & join-mode columns on atlas_live_meetings.");
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export async function ensurePCOSTablesExist() {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_socratic_interviews" (
        "id" text PRIMARY KEY,
        "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
        "interviewer_question" text NOT NULL,
        "sme_answer" text,
        "extracted_knowledge_unit_id" text,
        "status" text NOT NULL DEFAULT 'pending',
        "created_at" timestamp with time zone DEFAULT now()
      );
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_benchmark_results" (
        "id" text PRIMARY KEY,
        "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
        "scenario_id" text NOT NULL,
        "scenario_title" text NOT NULL,
        "category" text NOT NULL,
        "sme_expected_decision" text NOT NULL,
        "twin_decision" text NOT NULL,
        "alignment_score" double precision NOT NULL DEFAULT 0.0,
        "provenance_accuracy" double precision NOT NULL DEFAULT 1.0,
        "reasoning_summary" text,
        "created_at" timestamp with time zone DEFAULT now()
      );
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_linked_accounts" (
        "id" text PRIMARY KEY,
        "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
        "account_type" text NOT NULL,
        "account_email" text NOT NULL,
        "display_name" text,
        "access_token" text,
        "refresh_token" text,
        "tenant_id" text,
        "client_id" text,
        "client_secret" text,
        "sync_enabled" boolean NOT NULL DEFAULT true,
        "last_synced_at" timestamp with time zone,
        "created_at" timestamp with time zone DEFAULT now()
      );
    `);

    // Ensure alarm, join-mode & interaction guidelines columns
    await db.execute(sql`
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_at" timestamp with time zone;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_status" text NOT NULL DEFAULT 'none';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_lead_minutes" integer NOT NULL DEFAULT 2;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "join_mode" text NOT NULL DEFAULT 'teams_desktop_app';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "interaction_mode_override" text NOT NULL DEFAULT 'use_global';
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "post_disclosure" boolean NOT NULL DEFAULT true;
      ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "last_alarm_error" text;
      ALTER TABLE "atlas_twin_preferences" ADD COLUMN IF NOT EXISTS "meeting_interaction_policy" jsonb;
    `);

    // Ensure owner_email on atlas_twins
    await db.execute(sql`
      ALTER TABLE "atlas_twins" ADD COLUMN IF NOT EXISTS "owner_email" text;
    `);

    // Ensure is_global, unit_type, source_draft_id on atlas_knowledge_units
    await db.execute(sql`
      ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "is_global" boolean DEFAULT false;
      ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "unit_type" text DEFAULT 'heuristic';
      ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "source_draft_id" text;
      CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_global_idx" ON "atlas_knowledge_units" ("is_global");
    `);

    // Ensure atlas_twin_preferences table
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_twin_preferences" (
        "id" text PRIMARY KEY,
        "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
        "owner_email" text NOT NULL,
        "ingestion_keywords" jsonb NOT NULL DEFAULT '["Alky Reactor", "Alky Flare", "5884", "5333"]'::jsonb,
        "allowed_sender_emails" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "excluded_domains" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "offline_courtesy_message" text NOT NULL DEFAULT 'I am Deepak''s AI Representative, my twin is currently offline, I will make sure your message is replied once he is online.',
        "offline_courtesy_mode" text NOT NULL DEFAULT 'dms_and_mentions',
        "signature" text NOT NULL DEFAULT 'Deepak''s AI Representative',
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "atlas_twin_preferences_ws_owner_unique" UNIQUE ("workspace_id", "owner_email")
      );
      CREATE INDEX IF NOT EXISTS "atlas_twin_preferences_owner_idx" ON "atlas_twin_preferences" ("owner_email");
    `);

    // Ensure atlas_chat_drafts table
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_chat_drafts" (
        "id" text PRIMARY KEY,
        "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
        "chat_id" text NOT NULL,
        "message_id" text NOT NULL,
        "sender_name" text NOT NULL,
        "sender_email" text,
        "incoming_message" text NOT NULL,
        "twin_draft_response" text NOT NULL,
        "reasoning" text,
        "confidence" double precision,
        "is_llm_fallback" boolean NOT NULL DEFAULT false,
        "owner_presence_at_arrival" text NOT NULL DEFAULT 'offline',
        "courtesy_notice_sent" boolean NOT NULL DEFAULT false,
        "status" text NOT NULL DEFAULT 'pending_authorization',
        "authorized_at" timestamp with time zone,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "atlas_chat_drafts_workspace_idx" ON "atlas_chat_drafts" ("workspace_id");
      CREATE INDEX IF NOT EXISTS "atlas_chat_drafts_chat_idx" ON "atlas_chat_drafts" ("chat_id");
    `);

    // Ensure Knowledge Units lifecycle, priority, and usage analytics columns exist
    await db.execute(sql`
      ALTER TABLE "atlas_knowledge_units"
        ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS "priority" text NOT NULL DEFAULT 'standard',
        ADD COLUMN IF NOT EXISTS "usage_count" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone,
        ADD COLUMN IF NOT EXISTS "last_used_channel" text,
        ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now();
      CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_active_idx" ON "atlas_knowledge_units" ("is_active");
    `);

    // Ensure on-demand calendar sync signaling columns exist on atlas_app_health
    await db.execute(sql`
      ALTER TABLE "atlas_app_health"
        ADD COLUMN IF NOT EXISTS "calendar_sync_requested_at" timestamp with time zone,
        ADD COLUMN IF NOT EXISTS "last_calendar_sync_at" timestamp with time zone,
        ADD COLUMN IF NOT EXISTS "last_calendar_sync_result" jsonb;
    `);

    // Ensure meeting script / talking points columns exist on atlas_live_meetings
    await db.execute(sql`
      ALTER TABLE "atlas_live_meetings"
        ADD COLUMN IF NOT EXISTS "meeting_script_notes" text,
        ADD COLUMN IF NOT EXISTS "meeting_talking_points" jsonb NOT NULL DEFAULT '[]'::jsonb;
    `);

    // Ensure atlas_users table exists for database-driven authentication & consent audit
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "atlas_users" (
        "id" text PRIMARY KEY,
        "email" text NOT NULL UNIQUE,
        "password_hash" text NOT NULL,
        "display_name" text NOT NULL,
        "role" text NOT NULL DEFAULT 'engineer',
        "encrypted_email_password" text,
        "consent_given" boolean NOT NULL DEFAULT false,
        "consent_given_at" timestamp with time zone,
        "last_login_at" timestamp with time zone,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "atlas_users_email_idx" ON "atlas_users" ("email");
    `);

    // Seed default SME engineer credentials if not yet present
    const { hashPassword } = await import("./authCrypto");
    const defaultPassword = process.env.DEFAULT_SME_PASSWORD || "KentPiping#2026!";
    const defaultHash = hashPassword(defaultPassword);

    await db.execute(sql`
      INSERT INTO "atlas_users" ("id", "email", "password_hash", "display_name", "role", "consent_given", "consent_given_at")
      VALUES
        ('user_deepak_sme', 'deepak.paranjape@kentplc.com', ${defaultHash}, 'Deepak Paranjape', 'Lead Piping Engineer & Project 5884 SME', true, now()),
        ('user_sunil_hiremath', 'sunil.hiremath@kentplc.com', ${defaultHash}, 'Sunil Hiremath', 'Senior Piping Engineer', true, now())
      ON CONFLICT ("email") DO NOTHING;
    `);

    // Ensure linked accounts exist for active workspaces so multi-workspace polling is dynamic
    await db.execute(sql`
      INSERT INTO "atlas_linked_accounts" ("id", "workspace_id", "account_type", "account_email", "display_name", "tenant_id", "sync_enabled", "last_synced_at")
      VALUES
        ('acc_deepak_kent', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'teams_company', 'deepak.paranjape@kentplc.com', 'Deepak Paranjape (Kent PLC)', '60b4016c-366c-4f2f-af05-dc2fda09d07b', true, now()),
        ('acc_deepak_personal', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'teams_personal', 'DeepakParanjape@DPEngineeringservices.onmicrosoft.com', 'Deepak Paranjape (Engineering)', '5af47cf9-2cb5-4b53-a5ec-f7fa67c69552', true, now()),
        ('acc_sunil_kent', 'eb62cc6b-8b2c-457f-b515-7baecaf11d4f', 'teams_company', 'sunil.hiremath@kentplc.com', 'Sunil Hiremath (Kent PLC)', '60b4016c-366c-4f2f-af05-dc2fda09d07b', true, now())
      ON CONFLICT ("id") DO NOTHING;
    `);

    console.log("PCOS Database tables, atlas_users, and schema migrations ensured successfully!");
  } catch (err) {
    console.warn("Table auto-creation notice:", err);
  }
}

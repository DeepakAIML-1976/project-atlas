import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";

/**
 * Complete, idempotent DDL statements for every Atlas table in foreign-key dependency order.
 * Runs cleanly on:
 *  - Local Workstation Embedded PostgreSQL (PGlite)
 *  - Web Platform Cloud PostgreSQL (Supabase / Render)
 *  - Target Enterprise / Company PostgreSQL during database migration
 */
export const FULL_ATLAS_DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "atlas_workspaces" (
    "id" text PRIMARY KEY,
    "name" text NOT NULL,
    "industry" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_users" (
    "id" text PRIMARY KEY,
    "email" text NOT NULL UNIQUE,
    "password_hash" text NOT NULL,
    "display_name" text NOT NULL,
    "role" text NOT NULL DEFAULT 'engineer',
    "encrypted_email_password" text,
    "consent_given" boolean NOT NULL DEFAULT false,
    "consent_given_at" timestamp with time zone,
    "last_login_at" timestamp with time zone,
    "active_session_token" text,
    "last_session_ip" text,
    "last_session_user_agent" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_users_email_idx" ON "atlas_users" ("email")`,

  `CREATE TABLE IF NOT EXISTS "atlas_user_sessions" (
    "id" text PRIMARY KEY,
    "user_id" text NOT NULL REFERENCES "atlas_users"("id") ON DELETE CASCADE,
    "email" text NOT NULL,
    "session_token" text NOT NULL UNIQUE,
    "platform" text NOT NULL DEFAULT 'web',
    "device_label" text,
    "user_agent" text,
    "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_user_sessions_email_idx" ON "atlas_user_sessions" ("email")`,
  `CREATE INDEX IF NOT EXISTS "atlas_user_sessions_token_idx" ON "atlas_user_sessions" ("session_token")`,

  `CREATE TABLE IF NOT EXISTS "atlas_memberships" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL,
    "role" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE ("workspace_id", "user_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_memberships_user_idx" ON "atlas_memberships" ("user_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_twins" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "owner_id" text NOT NULL,
    "owner_email" text,
    "display_name" text,
    "autonomy_level" integer NOT NULL DEFAULT 1,
    "autonomy_reason" text,
    "autonomy_updated_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE ("workspace_id", "owner_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_twins_workspace_idx" ON "atlas_twins" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_twin_fields" (
    "id" text PRIMARY KEY,
    "twin_id" text NOT NULL REFERENCES "atlas_twins"("id") ON DELETE CASCADE,
    "key" text NOT NULL,
    "value" text,
    "evidence_status" text NOT NULL DEFAULT 'unknown',
    "source_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "confidence" double precision,
    "updated_at" timestamp with time zone,
    UNIQUE ("twin_id", "key")
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_uploads" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL,
    "object_path" text NOT NULL UNIQUE,
    "name" text NOT NULL,
    "size" integer NOT NULL,
    "content_type" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "consumed_at" timestamp with time zone
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_sources" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "creator_id" text NOT NULL,
    "title" text NOT NULL,
    "kind" text NOT NULL,
    "content" text,
    "object_path" text,
    "content_type" text,
    "source_date" timestamp with time zone,
    "permission_confirmed" boolean NOT NULL DEFAULT true,
    "profile_analysis_consent" boolean NOT NULL DEFAULT false,
    "analysis_status" text NOT NULL DEFAULT 'not_requested',
    "analysis_suggestions" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_sources_workspace_idx" ON "atlas_sources" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_meetings" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "creator_id" text NOT NULL,
    "title" text NOT NULL,
    "scheduled_at" timestamp with time zone,
    "participants" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "agenda" text,
    "notes" text,
    "participants_informed" boolean NOT NULL DEFAULT false,
    "source_id" text REFERENCES "atlas_sources"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_actions" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "meeting_id" text NOT NULL REFERENCES "atlas_meetings"("id") ON DELETE CASCADE,
    "title" text NOT NULL,
    "owner" text,
    "due_at" timestamp with time zone,
    "status" text NOT NULL DEFAULT 'open',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_decisions" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "creator_id" text NOT NULL,
    "title" text NOT NULL,
    "domain" text NOT NULL,
    "context" text NOT NULL,
    "recommendation" text NOT NULL,
    "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "confidence" double precision,
    "status" text NOT NULL DEFAULT 'pending',
    "review_note" text,
    "reviewed_by" text,
    "missing_information" text,
    "rejected_alternatives" jsonb DEFAULT '[]'::jsonb,
    "trade_offs" text,
    "expected_outcome" text,
    "actual_outcome" text,
    "lessons_learned" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_knowledge_units" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "domain" text NOT NULL,
    "topic" text NOT NULL,
    "problem" text,
    "context" text,
    "experience" text,
    "reasoning" text,
    "decision" text,
    "outcome" text,
    "lesson" text,
    "heuristic" text,
    "exception" text,
    "source_record_id" text,
    "source_draft_id" text,
    "is_global" boolean NOT NULL DEFAULT false,
    "is_active" boolean NOT NULL DEFAULT true,
    "priority" text NOT NULL DEFAULT 'standard',
    "unit_type" text NOT NULL DEFAULT 'heuristic',
    "confidence" double precision NOT NULL DEFAULT 1.0,
    "validation_status" text NOT NULL DEFAULT 'validated',
    "usage_count" integer NOT NULL DEFAULT 0,
    "last_used_at" timestamp with time zone,
    "last_used_channel" text,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_workspace_idx" ON "atlas_knowledge_units" ("workspace_id")`,
  `CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_domain_idx" ON "atlas_knowledge_units" ("domain")`,
  `CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_global_idx" ON "atlas_knowledge_units" ("is_global")`,
  `CREATE INDEX IF NOT EXISTS "atlas_knowledge_units_active_idx" ON "atlas_knowledge_units" ("is_active")`,

  `CREATE TABLE IF NOT EXISTS "atlas_email_drafts" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "sender" text NOT NULL,
    "subject" text NOT NULL,
    "incoming_body" text NOT NULL,
    "twin_draft_response" text NOT NULL,
    "reasoning" text,
    "confidence" double precision,
    "status" text NOT NULL DEFAULT 'pending_authorization',
    "is_llm_fallback" boolean DEFAULT false,
    "authorized_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_email_drafts_workspace_idx" ON "atlas_email_drafts" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_sent_emails" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "recipient" text NOT NULL,
    "subject" text NOT NULL,
    "sent_body" text NOT NULL,
    "sent_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_meeting_contributions" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "meeting_id" text NOT NULL REFERENCES "atlas_meetings"("id") ON DELETE CASCADE,
    "topic" text NOT NULL,
    "twin_proposed_statement" text NOT NULL,
    "engineering_basis" text,
    "status" text NOT NULL DEFAULT 'pending_authorization',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_live_meetings" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "meeting_title" text NOT NULL,
    "platform" text NOT NULL DEFAULT 'teams',
    "meeting_url" text,
    "location" text,
    "scheduled_at" timestamp with time zone,
    "bot_status" text NOT NULL DEFAULT 'idle',
    "bot_display_name" text NOT NULL DEFAULT 'deepak.paranjape@kentplc.com',
    "alarm_at" timestamp with time zone,
    "alarm_status" text NOT NULL DEFAULT 'none',
    "alarm_lead_minutes" integer NOT NULL DEFAULT 2,
    "join_mode" text NOT NULL DEFAULT 'teams_desktop_app',
    "interaction_mode_override" text NOT NULL DEFAULT 'use_global',
    "post_disclosure" boolean NOT NULL DEFAULT true,
    "last_alarm_error" text,
    "meeting_script_notes" text,
    "meeting_talking_points" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "answered_questions" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "bot_introduced_at" timestamp with time zone,
    "screen_share_config" jsonb,
    "screen_share_state" jsonb,
    "transcript_log" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "meeting_mom_summary" jsonb,
    "mom_emailed_at" timestamp with time zone,
    "joined_at" timestamp with time zone,
    "left_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_live_meetings_workspace_idx" ON "atlas_live_meetings" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_screen_share_relays" (
    "request_id" text PRIMARY KEY,
    "workspace_id" text NOT NULL,
    "live_meeting_id" text NOT NULL,
    "meeting_title" text NOT NULL,
    "requested_by" text NOT NULL,
    "target_label" text NOT NULL,
    "token_hash" text NOT NULL,
    "status" text NOT NULL DEFAULT 'pending_approval',
    "responded_via" text,
    "expires_at" timestamp with time zone NOT NULL,
    "responded_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_meeting_triggers" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "live_meeting_id" text NOT NULL REFERENCES "atlas_live_meetings"("id") ON DELETE CASCADE,
    "speaker_name" text,
    "trigger_phrase" text NOT NULL,
    "question_asked" text NOT NULL,
    "twin_proposed_response" text NOT NULL,
    "output_mode" text NOT NULL DEFAULT 'chat',
    "human_alert_status" text NOT NULL DEFAULT 'notified',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_delegation_rules" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "domain" text NOT NULL,
    "category" text NOT NULL,
    "max_risk_level" text NOT NULL DEFAULT 'low',
    "requires_human_approval" boolean NOT NULL DEFAULT true,
    "auto_execution_enabled" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_knowledge_links" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "source_record_id" text NOT NULL,
    "target_record_id" text NOT NULL,
    "source_type" text NOT NULL,
    "target_type" text NOT NULL,
    "relationship" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_activity" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL,
    "action" text NOT NULL,
    "record_type" text NOT NULL,
    "record_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_activity_workspace_idx" ON "atlas_activity" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_socratic_interviews" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "interviewer_question" text NOT NULL,
    "sme_answer" text,
    "extracted_knowledge_unit_id" text,
    "status" text NOT NULL DEFAULT 'pending',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_benchmark_results" (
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
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_linked_accounts" (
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
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS "atlas_twin_preferences" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "owner_email" text NOT NULL,
    "ingestion_keywords" jsonb NOT NULL DEFAULT '["Alky Reactor", "Alky Flare", "5884", "5333"]'::jsonb,
    "allowed_sender_emails" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "excluded_domains" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "offline_courtesy_message" text NOT NULL DEFAULT 'I am Deepak''s AI Representative, my twin is currently offline, I will make sure your message is replied once he is online.',
    "offline_courtesy_mode" text NOT NULL DEFAULT 'dms_and_mentions',
    "signature" text NOT NULL DEFAULT 'Deepak''s AI Representative',
    "owner_is_online" boolean NOT NULL DEFAULT false,
    "meeting_interaction_policy" jsonb,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE ("workspace_id", "owner_email")
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_twin_preferences_owner_idx" ON "atlas_twin_preferences" ("owner_email")`,

  `CREATE TABLE IF NOT EXISTS "atlas_app_health" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "device_name" text NOT NULL DEFAULT 'Workstation',
    "outlook_running" boolean NOT NULL DEFAULT false,
    "teams_running" boolean NOT NULL DEFAULT false,
    "zoom_running" boolean NOT NULL DEFAULT false,
    "account_email" text NOT NULL DEFAULT 'deepak.paranjape@kentplc.com',
    "last_heartbeat" timestamp with time zone NOT NULL DEFAULT now(),
    "calendar_sync_requested_at" timestamp with time zone,
    "last_calendar_sync_at" timestamp with time zone,
    "last_calendar_sync_result" jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_app_health_workspace_idx" ON "atlas_app_health" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_chat_drafts" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "platform" text NOT NULL DEFAULT 'teams',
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
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_chat_drafts_workspace_idx" ON "atlas_chat_drafts" ("workspace_id")`,
  `CREATE INDEX IF NOT EXISTS "atlas_chat_drafts_chat_idx" ON "atlas_chat_drafts" ("chat_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_device_tokens" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL,
    "platform" text NOT NULL DEFAULT 'android',
    "push_token" text NOT NULL UNIQUE,
    "device_name" text,
    "active" boolean NOT NULL DEFAULT true,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_device_tokens_ws_idx" ON "atlas_device_tokens" ("workspace_id")`,

  `CREATE TABLE IF NOT EXISTS "atlas_change_control" (
    "id" text PRIMARY KEY,
    "workspace_id" text NOT NULL REFERENCES "atlas_workspaces"("id") ON DELETE CASCADE,
    "record_type" text NOT NULL DEFAULT 'change_order',
    "ref_number" text NOT NULL,
    "title" text NOT NULL,
    "revision" text NOT NULL DEFAULT 'Rev 0',
    "status" text NOT NULL DEFAULT 'open',
    "discipline" text NOT NULL DEFAULT 'Piping Engineering',
    "project_code" text,
    "linked_tags" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "summary" text NOT NULL,
    "impact_scope" text,
    "cost_schedule_impact" text NOT NULL DEFAULT 'none',
    "action_owner" text,
    "due_date" timestamp with time zone,
    "source_email_id" text,
    "attachment_name" text,
    "auto_extracted" boolean NOT NULL DEFAULT false,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "atlas_change_control_workspace_idx" ON "atlas_change_control" ("workspace_id")`,
  `CREATE INDEX IF NOT EXISTS "atlas_change_control_type_idx" ON "atlas_change_control" ("record_type")`,
  `CREATE INDEX IF NOT EXISTS "atlas_change_control_ref_idx" ON "atlas_change_control" ("ref_number")`,
];

export const INCREMENTAL_COLUMN_MIGRATIONS: string[] = [
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_at" timestamp with time zone`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_status" text NOT NULL DEFAULT 'none'`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "alarm_lead_minutes" integer NOT NULL DEFAULT 2`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "join_mode" text NOT NULL DEFAULT 'teams_desktop_app'`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "interaction_mode_override" text NOT NULL DEFAULT 'use_global'`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "post_disclosure" boolean NOT NULL DEFAULT true`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "last_alarm_error" text`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "meeting_script_notes" text`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "meeting_talking_points" jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "transcript_log" jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "meeting_mom_summary" jsonb`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "mom_emailed_at" timestamp with time zone`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "answered_questions" jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "bot_introduced_at" timestamp with time zone`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "screen_share_config" jsonb`,
  `ALTER TABLE "atlas_live_meetings" ADD COLUMN IF NOT EXISTS "screen_share_state" jsonb`,
  `ALTER TABLE "atlas_twin_preferences" ADD COLUMN IF NOT EXISTS "meeting_interaction_policy" jsonb`,
  `ALTER TABLE "atlas_twin_preferences" ADD COLUMN IF NOT EXISTS "owner_is_online" boolean NOT NULL DEFAULT false`,
  `ALTER TABLE "atlas_twins" ADD COLUMN IF NOT EXISTS "owner_email" text`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "is_global" boolean NOT NULL DEFAULT false`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "unit_type" text NOT NULL DEFAULT 'heuristic'`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "source_draft_id" text`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "priority" text NOT NULL DEFAULT 'standard'`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "usage_count" integer NOT NULL DEFAULT 0`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "last_used_channel" text`,
  `ALTER TABLE "atlas_knowledge_units" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now()`,
  `ALTER TABLE "atlas_app_health" ADD COLUMN IF NOT EXISTS "calendar_sync_requested_at" timestamp with time zone`,
  `ALTER TABLE "atlas_app_health" ADD COLUMN IF NOT EXISTS "last_calendar_sync_at" timestamp with time zone`,
  `ALTER TABLE "atlas_app_health" ADD COLUMN IF NOT EXISTS "last_calendar_sync_result" jsonb`,
  `ALTER TABLE "atlas_users" ADD COLUMN IF NOT EXISTS "active_session_token" text`,
  `ALTER TABLE "atlas_users" ADD COLUMN IF NOT EXISTS "last_session_ip" text`,
  `ALTER TABLE "atlas_users" ADD COLUMN IF NOT EXISTS "last_session_user_agent" text`,
  `ALTER TABLE "atlas_linked_accounts" ADD COLUMN IF NOT EXISTS "token_expires_at" timestamp with time zone`,
];

export async function runFullSchemaBootstrapOnClient(queryFn: (text: string) => Promise<any>) {
  for (const stmt of FULL_ATLAS_DDL_STATEMENTS) {
    await queryFn(stmt);
  }
  for (const stmt of INCREMENTAL_COLUMN_MIGRATIONS) {
    await queryFn(stmt);
  }
}

export async function ensurePCOSTablesExist() {
  try {
    await runFullSchemaBootstrapOnClient((stmt) => pool.query(stmt));

    // Ensure default workspace exists on fresh local workstation or brand-new company DB
    await db.execute(sql`
      INSERT INTO "atlas_workspaces" ("id", "name", "industry")
      VALUES ('1a39970a-abf0-48c3-8b89-08b669e80bbe', 'Deepak''s Piping Engineering Workspace', 'Oil & Gas Piping Engineering')
      ON CONFLICT ("id") DO NOTHING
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
      ON CONFLICT ("email") DO NOTHING
    `);

    await db.execute(sql`
      INSERT INTO "atlas_memberships" ("id", "workspace_id", "user_id", "role")
      VALUES ('mem_deepak_owner', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'user_deepak_sme', 'owner')
      ON CONFLICT ("workspace_id", "user_id") DO NOTHING
    `);

    await db.execute(sql`
      INSERT INTO "atlas_twins" ("id", "workspace_id", "owner_id", "owner_email", "display_name", "autonomy_level")
      VALUES ('twin_deepak_sme', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'user_deepak_sme', 'deepak.paranjape@kentplc.com', 'Deepak''s AI Representative', 2)
      ON CONFLICT ("workspace_id", "owner_id") DO NOTHING
    `);

    // Ensure linked accounts exist for active workspaces
    await db.execute(sql`
      INSERT INTO "atlas_linked_accounts" ("id", "workspace_id", "account_type", "account_email", "display_name", "tenant_id", "sync_enabled", "last_synced_at")
      VALUES
        ('acc_deepak_kent', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'teams_company', 'deepak.paranjape@kentplc.com', 'Deepak Paranjape (Kent PLC)', '60b4016c-366c-4f2f-af05-dc2fda09d07b', true, now()),
        ('acc_deepak_personal', '1a39970a-abf0-48c3-8b89-08b669e80bbe', 'teams_personal', 'DeepakParanjape@DPEngineeringservices.onmicrosoft.com', 'Deepak Paranjape (Engineering)', '5af47cf9-2cb5-4b53-a5ec-f7fa67c69552', true, now())
      ON CONFLICT ("id") DO NOTHING
    `);
  } catch (err) {
    console.warn("Schema bootstrap check warning:", err);
  }
}

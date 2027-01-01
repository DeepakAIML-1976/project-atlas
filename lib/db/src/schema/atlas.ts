import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { randomUUID } from "node:crypto";

const id = () => text("id").primaryKey().$defaultFn(() => randomUUID());
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const atlasWorkspacesTable = pgTable("atlas_workspaces", {
  id: id(),
  name: text("name").notNull(),
  industry: text("industry").notNull(),
  createdAt: createdAt(),
});

export const atlasMembershipsTable = pgTable(
  "atlas_memberships",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique().on(table.workspaceId, table.userId),
    index("atlas_memberships_user_idx").on(table.userId),
  ],
);

export const atlasTwinsTable = pgTable(
  "atlas_twins",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    ownerEmail: text("owner_email"),
    displayName: text("display_name"),
    autonomyLevel: integer("autonomy_level").notNull().default(1),
    autonomyReason: text("autonomy_reason"),
    autonomyUpdatedAt: timestamp("autonomy_updated_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    unique().on(table.workspaceId, table.ownerId),
    index("atlas_twins_workspace_idx").on(table.workspaceId),
  ],
);

export const atlasTwinFieldsTable = pgTable(
  "atlas_twin_fields",
  {
    id: id(),
    twinId: text("twin_id")
      .notNull()
      .references(() => atlasTwinsTable.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value"),
    evidenceStatus: text("evidence_status").notNull().default("unknown"),
    sourceIds: jsonb("source_ids").$type<string[]>().notNull().default([]),
    confidence: doublePrecision("confidence"),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (table) => [unique().on(table.twinId, table.key)],
);

export const atlasUploadsTable = pgTable(
  "atlas_uploads",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    objectPath: text("object_path").notNull().unique(),
    name: text("name").notNull(),
    size: integer("size").notNull(),
    contentType: text("content_type").notNull(),
    createdAt: createdAt(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [index("atlas_uploads_owner_idx").on(table.workspaceId, table.userId)],
);

export const atlasSourcesTable = pgTable(
  "atlas_sources",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    creatorId: text("creator_id").notNull(),
    title: text("title").notNull(),
    kind: text("kind").notNull(),
    content: text("content"),
    objectPath: text("object_path"),
    contentType: text("content_type"),
    sourceDate: timestamp("source_date", { withTimezone: true }),
    permissionConfirmed: boolean("permission_confirmed").notNull(),
    profileAnalysisConsent: boolean("profile_analysis_consent").notNull(),
    analysisStatus: text("analysis_status").notNull().default("not_requested"),
    analysisSuggestions: jsonb("analysis_suggestions")
      .$type<
        Array<{
          key: string;
          suggestedValue: string;
          evidence: string;
          confidence: number;
        }>
      >()
      .notNull()
      .default([]),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_sources_workspace_idx").on(table.workspaceId)],
);

export const atlasMeetingsTable = pgTable(
  "atlas_meetings",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    creatorId: text("creator_id").notNull(),
    title: text("title").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    participants: jsonb("participants").$type<string[]>().notNull().default([]),
    agenda: text("agenda"),
    notes: text("notes"),
    participantsInformed: boolean("participants_informed").notNull(),
    sourceId: text("source_id").references(() => atlasSourcesTable.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_meetings_workspace_idx").on(table.workspaceId)],
);

export const atlasActionsTable = pgTable(
  "atlas_actions",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => atlasMeetingsTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    owner: text("owner"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    status: text("status").notNull().default("open"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_actions_workspace_idx").on(table.workspaceId)],
);

export const atlasDecisionsTable = pgTable(
  "atlas_decisions",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    creatorId: text("creator_id").notNull(),
    title: text("title").notNull(),
    domain: text("domain").notNull(),
    context: text("context").notNull(),
    recommendation: text("recommendation").notNull(),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    confidence: doublePrecision("confidence"),
    status: text("status").notNull().default("pending"),
    reviewNote: text("review_note"),
    reviewedBy: text("reviewed_by"),
    missingInformation: text("missing_information"),
    rejectedAlternatives: jsonb("rejected_alternatives").$type<string[]>().default([]),
    tradeOffs: text("trade_offs"),
    expectedOutcome: text("expected_outcome"),
    actualOutcome: text("actual_outcome"),
    lessonsLearned: text("lessons_learned"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("atlas_decisions_workspace_idx").on(table.workspaceId)],
);

export const atlasKnowledgeUnitsTable = pgTable(
  "atlas_knowledge_units",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    topic: text("topic").notNull(),
    problem: text("problem"),
    context: text("context"),
    experience: text("experience"),
    reasoning: text("reasoning"),
    decision: text("decision"),
    outcome: text("outcome"),
    lesson: text("lesson"),
    heuristic: text("heuristic"),
    exception: text("exception"),
    sourceRecordId: text("source_record_id"),
    sourceDraftId: text("source_draft_id"),
    isGlobal: boolean("is_global").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    priority: text("priority").notNull().default("standard"),
    unitType: text("unit_type").notNull().default("heuristic"),
    confidence: doublePrecision("confidence").notNull().default(1.0),
    validationStatus: text("validation_status").notNull().default("validated"),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastUsedChannel: text("last_used_channel"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [
    index("atlas_knowledge_units_workspace_idx").on(table.workspaceId),
    index("atlas_knowledge_units_domain_idx").on(table.domain),
    index("atlas_knowledge_units_global_idx").on(table.isGlobal),
    index("atlas_knowledge_units_active_idx").on(table.isActive),
  ],
);

export const atlasEmailDraftsTable = pgTable(
  "atlas_email_drafts",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    sender: text("sender").notNull(),
    subject: text("subject").notNull(),
    incomingBody: text("incoming_body").notNull(),
    twinDraftResponse: text("twin_draft_response").notNull(),
    reasoning: text("reasoning"),
    confidence: doublePrecision("confidence"),
    status: text("status").notNull().default("pending_authorization"),
    isLLMFallback: boolean("is_llm_fallback").default(false),
    authorizedAt: timestamp("authorized_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_email_drafts_workspace_idx").on(table.workspaceId)],
);

export const atlasSentEmailsTable = pgTable(
  "atlas_sent_emails",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    recipient: text("recipient").notNull(),
    subject: text("subject").notNull(),
    sentBody: text("sent_body").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_sent_emails_workspace_idx").on(table.workspaceId)],
);

export const atlasMeetingContributionsTable = pgTable(
  "atlas_meeting_contributions",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => atlasMeetingsTable.id, { onDelete: "cascade" }),
    topic: text("topic").notNull(),
    twinProposedStatement: text("twin_proposed_statement").notNull(),
    engineeringBasis: text("engineering_basis"),
    status: text("status").notNull().default("pending_authorization"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_meeting_contrib_workspace_idx").on(table.workspaceId)],
);

export interface MeetingQuestionRecord {
  id: string;
  questionKey: string;
  speaker: string;
  questionText: string;
  channel: "voice" | "chat";
  status: "unanswered" | "answered" | "deferred";
  askedAt: string;
  answeredAt?: string | null;
  deliveryChannel?: "voice" | "chat" | "voice_and_chat" | "defer" | null;
  replyPreview?: string | null;
  triggerId?: string | null;
}

export interface MeetingScreenShareConfig {
  enabled: boolean;
  targetType: "file" | "window";
  filePath?: string | null;
  windowTitleMatch?: string | null;
  displayLabel?: string | null;
}

export interface MeetingScreenShareState {
  requestId: string | null;
  status:
    | "idle"
    | "pending_approval"
    | "approved"
    | "active_sharing"
    | "denied"
    | "expired"
    | "stop_requested"
    | "stopped"
    | "failed";
  requestedBy?: string | null;
  requestText?: string | null;
  requestedAt?: string | null;
  expiresAt?: string | null;
  respondedAt?: string | null;
  respondedVia?: string | null;
  announcedDecision?: boolean;
  targetLabel?: string | null;
  approvalTokenHash?: string | null;
  alertDeliverySummary?: string[];
  lastError?: string | null;
}

export const atlasLiveMeetingsTable = pgTable(
  "atlas_live_meetings",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    meetingTitle: text("meeting_title").notNull(),
    platform: text("platform").notNull().default("teams"),
    meetingUrl: text("meeting_url"),
    location: text("location"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    botStatus: text("bot_status").notNull().default("idle"),
    botDisplayName: text("bot_display_name").notNull().default("deepak.paranjape@kentplc.com"),
    alarmAt: timestamp("alarm_at", { withTimezone: true }),
    alarmStatus: text("alarm_status").notNull().default("none"),
    alarmLeadMinutes: integer("alarm_lead_minutes").notNull().default(2),
    joinMode: text("join_mode").notNull().default("teams_desktop_app"),
    interactionModeOverride: text("interaction_mode_override").notNull().default("use_global"),
    postDisclosure: boolean("post_disclosure").notNull().default(true),
    lastAlarmError: text("last_alarm_error"),
    meetingScriptNotes: text("meeting_script_notes"),
    meetingTalkingPoints: jsonb("meeting_talking_points")
      .$type<Array<{ id: string; text: string; status: "pending" | "covered"; coveredAt?: string | null }>>()
      .notNull()
      .default([]),
    answeredQuestions: jsonb("answered_questions")
      .$type<MeetingQuestionRecord[]>()
      .notNull()
      .default([]),
    botIntroducedAt: timestamp("bot_introduced_at", { withTimezone: true }),
    screenShareConfig: jsonb("screen_share_config").$type<MeetingScreenShareConfig | null>(),
    screenShareState: jsonb("screen_share_state").$type<MeetingScreenShareState | null>(),
    transcriptLog: jsonb("transcript_log")
      .$type<
        Array<{
          timestamp: string;
          speaker: string;
          text: string;
          channel: "voice" | "chat";
          noteTag?: "action" | "decision" | "risk" | "technical" | null;
        }>
      >()
      .notNull()
      .default([]),
    meetingMomSummary: jsonb("meeting_mom_summary").$type<{
      executiveSummary: string;
      preliminaryAnalysis: string;
      keyDiscussionPoints: string[];
      decisionsMade: string[];
      actionItems: Array<{ title: string; owner: string; dueHint?: string | null }>;
      risksAndFollowUps: string[];
      participantsDetected: string[];
      botResponsesSummary: string[];
      linkedMeetingId?: string | null;
      generatedAt: string;
      emailedTo?: string | null;
      emailedAt?: string | null;
      emailDeliveryMethod?: "outlook_desktop" | "ms_graph" | "not_sent" | "failed" | null;
      emailDeliveryError?: string | null;
    } | null>(),
    momEmailedAt: timestamp("mom_emailed_at", { withTimezone: true }),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    leftAt: timestamp("left_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_live_meetings_workspace_idx").on(table.workspaceId)],
);

export const atlasScreenShareRelaysTable = pgTable("atlas_screen_share_relays", {
  requestId: text("request_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  liveMeetingId: text("live_meeting_id").notNull(),
  meetingTitle: text("meeting_title").notNull(),
  requestedBy: text("requested_by").notNull(),
  targetLabel: text("target_label").notNull(),
  tokenHash: text("token_hash").notNull(),
  status: text("status").notNull().default("pending_approval"),
  respondedVia: text("responded_via"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  respondedAt: timestamp("responded_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const atlasMeetingTriggersTable = pgTable(
  "atlas_meeting_triggers",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    liveMeetingId: text("live_meeting_id")
      .notNull()
      .references(() => atlasLiveMeetingsTable.id, { onDelete: "cascade" }),
    speakerName: text("speaker_name"),
    triggerPhrase: text("trigger_phrase").notNull(),
    questionAsked: text("question_asked").notNull(),
    twinProposedResponse: text("twin_proposed_response").notNull(),
    outputMode: text("output_mode").notNull().default("chat"),
    humanAlertStatus: text("human_alert_status").notNull().default("notified"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_meeting_triggers_workspace_idx").on(table.workspaceId)],
);

export const atlasDelegationRulesTable = pgTable(
  "atlas_delegation_rules",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    category: text("category").notNull(),
    maxRiskLevel: text("max_risk_level").notNull().default("low"),
    requiresHumanApproval: boolean("requires_human_approval").notNull().default(true),
    autoExecutionEnabled: boolean("auto_execution_enabled").notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_delegation_rules_workspace_idx").on(table.workspaceId)],
);

export const atlasKnowledgeLinksTable = pgTable(
  "atlas_knowledge_links",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    sourceRecordId: text("source_record_id").notNull(),
    targetRecordId: text("target_record_id").notNull(),
    sourceType: text("source_type").notNull(),
    targetType: text("target_type").notNull(),
    relationship: text("relationship").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_links_workspace_idx").on(table.workspaceId)],
);

export const atlasActivityTable = pgTable(
  "atlas_activity",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    action: text("action").notNull(),
    recordType: text("record_type").notNull(),
    recordId: text("record_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_activity_workspace_idx").on(table.workspaceId)],
);

export const atlasSocraticInterviewsTable = pgTable(
  "atlas_socratic_interviews",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    interviewerQuestion: text("interviewer_question").notNull(),
    smeAnswer: text("sme_answer"),
    extractedKnowledgeUnitId: text("extracted_knowledge_unit_id"),
    status: text("status").notNull().default("pending"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_socratic_workspace_idx").on(table.workspaceId)],
);

export const atlasBenchmarkResultsTable = pgTable(
  "atlas_benchmark_results",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    scenarioId: text("scenario_id").notNull(),
    scenarioTitle: text("scenario_title").notNull(),
    category: text("category").notNull(),
    smeExpectedDecision: text("sme_expected_decision").notNull(),
    twinDecision: text("twin_decision").notNull(),
    alignmentScore: doublePrecision("alignment_score").notNull().default(0.0),
    provenanceAccuracy: doublePrecision("provenance_accuracy").notNull().default(1.0),
    reasoningSummary: text("reasoning_summary"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_benchmark_workspace_idx").on(table.workspaceId)],
);

export const atlasLinkedAccountsTable = pgTable(
  "atlas_linked_accounts",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    accountType: text("account_type").notNull(), // 'teams_personal', 'teams_company', 'outlook_personal', 'outlook_company', 'zoom'
    accountEmail: text("account_email").notNull(),
    displayName: text("display_name"),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    tenantId: text("tenant_id"),
    clientId: text("client_id"),
    clientSecret: text("client_secret"),
    syncEnabled: boolean("sync_enabled").notNull().default(true),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_linked_accounts_workspace_idx").on(table.workspaceId)],
);

export const atlasTwinPreferencesTable = pgTable(
  "atlas_twin_preferences",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    ownerEmail: text("owner_email").notNull(),
    ingestionKeywords: jsonb("ingestion_keywords").$type<string[]>().notNull().default(["Alky Reactor", "Alky Flare", "5884", "5333"]),
    allowedSenderEmails: jsonb("allowed_sender_emails").$type<string[]>().notNull().default([]),
    excludedDomains: jsonb("excluded_domains").$type<string[]>().notNull().default([]),
    offlineCourtesyMessage: text("offline_courtesy_message").notNull().default("I am Deepak's AI Representative, my twin is currently offline, I will make sure your message is replied once he is online."),
    offlineCourtesyMode: text("offline_courtesy_mode").notNull().default("dms_and_mentions"),
    signature: text("signature").notNull().default("Deepak's AI Representative"),
    ownerIsOnline: boolean("owner_is_online").notNull().default(false),
    meetingInteractionPolicy: jsonb("meeting_interaction_policy").$type<Record<string, unknown> | null>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [
    unique().on(table.workspaceId, table.ownerEmail),
    index("atlas_twin_preferences_owner_idx").on(table.ownerEmail),
  ],
);

export const atlasAppHealthTable = pgTable(
  "atlas_app_health",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull().default("Workstation"),
    outlookRunning: boolean("outlook_running").notNull().default(false),
    teamsRunning: boolean("teams_running").notNull().default(false),
    zoomRunning: boolean("zoom_running").notNull().default(false),
    accountEmail: text("account_email").notNull().default("deepak.paranjape@kentplc.com"),
    lastHeartbeat: timestamp("last_heartbeat", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_app_health_workspace_idx").on(table.workspaceId)],
);

export const atlasChatDraftsTable = pgTable(
  "atlas_chat_drafts",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    platform: text("platform").notNull().default("teams"),
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    senderName: text("sender_name").notNull(),
    senderEmail: text("sender_email"),
    incomingMessage: text("incoming_message").notNull(),
    twinDraftResponse: text("twin_draft_response").notNull(),
    reasoning: text("reasoning"),
    confidence: doublePrecision("confidence"),
    isLLMFallback: boolean("is_llm_fallback").notNull().default(false),
    ownerPresenceAtArrival: text("owner_presence_at_arrival").notNull().default("offline"),
    courtesyNoticeSent: boolean("courtesy_notice_sent").notNull().default(false),
    status: text("status").notNull().default("pending_authorization"),
    authorizedAt: timestamp("authorized_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    index("atlas_chat_drafts_workspace_idx").on(table.workspaceId),
    index("atlas_chat_drafts_chat_idx").on(table.chatId),
  ],
);

export const atlasUsersTable = pgTable(
  "atlas_users",
  {
    id: id(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    displayName: text("display_name").notNull(),
    role: text("role").notNull().default("engineer"),
    encryptedEmailPassword: text("encrypted_email_password"),
    consentGiven: boolean("consent_given").notNull().default(false),
    consentGivenAt: timestamp("consent_given_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    activeSessionToken: text("active_session_token"),
    lastSessionIp: text("last_session_ip"),
    lastSessionUserAgent: text("last_session_user_agent"),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_users_email_idx").on(table.email)],
);

export const atlasUserSessionsTable = pgTable(
  "atlas_user_sessions",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => atlasUsersTable.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    sessionToken: text("session_token").notNull().unique(),
    platform: text("platform").notNull().default("web"), // 'web' | 'desktop' | 'mobile'
    deviceLabel: text("device_label"),
    userAgent: text("user_agent"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [
    index("atlas_user_sessions_email_idx").on(table.email),
    index("atlas_user_sessions_token_idx").on(table.sessionToken),
  ],
);

export const atlasDeviceTokensTable = pgTable(
  "atlas_device_tokens",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    platform: text("platform").notNull().default("android"), // 'android' | 'ios' | 'web_push'
    pushToken: text("push_token").notNull().unique(),
    deviceName: text("device_name"),
    active: boolean("active").notNull().default(true),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [index("atlas_device_tokens_ws_idx").on(table.workspaceId)],
);

export const atlasChangeControlTable = pgTable(
  "atlas_change_control",
  {
    id: id(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => atlasWorkspacesTable.id, { onDelete: "cascade" }),
    recordType: text("record_type").notNull().default("change_order"), // 'change_order' | 'variation_order' | 'moc' | 'tq' | 'rfi' | 'deviation' | 'mom'
    refNumber: text("ref_number").notNull(),
    title: text("title").notNull(),
    revision: text("revision").notNull().default("Rev 0"),
    status: text("status").notNull().default("open"), // 'open' | 'under_review' | 'approved' | 'rejected' | 'closed'
    discipline: text("discipline").notNull().default("Piping Engineering"),
    projectCode: text("project_code"),
    linkedTags: jsonb("linked_tags").$type<string[]>().notNull().default([]),
    summary: text("summary").notNull(),
    impactScope: text("impact_scope"),
    costScheduleImpact: text("cost_schedule_impact").notNull().default("none"), // 'none' | 'low' | 'medium' | 'high' | 'commercial_vo_required'
    actionOwner: text("action_owner"),
    dueDate: timestamp("due_date", { withTimezone: true }),
    sourceEmailId: text("source_email_id"),
    attachmentName: text("attachment_name"),
    autoExtracted: boolean("auto_extracted").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (table) => [
    index("atlas_change_control_workspace_idx").on(table.workspaceId),
    index("atlas_change_control_type_idx").on(table.recordType),
    index("atlas_change_control_ref_idx").on(table.refNumber),
  ],
);

export const insertAtlasUserSchema = createInsertSchema(atlasUsersTable).omit({ id: true, createdAt: true });
export type AtlasUser = typeof atlasUsersTable.$inferSelect;
export type InsertAtlasUser = z.infer<typeof insertAtlasUserSchema>;

export const insertAtlasWorkspaceSchema = createInsertSchema(atlasWorkspacesTable).omit({ id: true, createdAt: true });
export const insertAtlasMembershipSchema = createInsertSchema(atlasMembershipsTable).omit({ id: true, createdAt: true });
export const insertAtlasTwinSchema = createInsertSchema(atlasTwinsTable).omit({ id: true, createdAt: true });
export const insertAtlasTwinFieldSchema = createInsertSchema(atlasTwinFieldsTable).omit({ id: true });
export const insertAtlasUploadSchema = createInsertSchema(atlasUploadsTable).omit({ id: true, createdAt: true, consumedAt: true });
export const insertAtlasSourceSchema = createInsertSchema(atlasSourcesTable).omit({ id: true, createdAt: true });
export const insertAtlasMeetingSchema = createInsertSchema(atlasMeetingsTable).omit({ id: true, createdAt: true });
export const insertAtlasActionSchema = createInsertSchema(atlasActionsTable).omit({ id: true, createdAt: true });
export const insertAtlasDecisionSchema = createInsertSchema(atlasDecisionsTable).omit({ id: true, createdAt: true, updatedAt: true });
export const insertAtlasKnowledgeUnitSchema = createInsertSchema(atlasKnowledgeUnitsTable).omit({ id: true, createdAt: true });
export const insertAtlasEmailDraftSchema = createInsertSchema(atlasEmailDraftsTable).omit({ id: true, createdAt: true });
export const insertAtlasMeetingContributionSchema = createInsertSchema(atlasMeetingContributionsTable).omit({ id: true, createdAt: true });
export const insertAtlasLiveMeetingSchema = createInsertSchema(atlasLiveMeetingsTable).omit({ id: true, createdAt: true });
export const insertAtlasMeetingTriggerSchema = createInsertSchema(atlasMeetingTriggersTable).omit({ id: true, createdAt: true });
export const insertAtlasDelegationRuleSchema = createInsertSchema(atlasDelegationRulesTable).omit({ id: true, createdAt: true });
export const insertAtlasKnowledgeLinkSchema = createInsertSchema(atlasKnowledgeLinksTable).omit({ id: true, createdAt: true });
export const insertAtlasActivitySchema = createInsertSchema(atlasActivityTable).omit({ id: true, createdAt: true });
export const insertAtlasSocraticInterviewSchema = createInsertSchema(atlasSocraticInterviewsTable).omit({ id: true, createdAt: true });
export const insertAtlasBenchmarkResultSchema = createInsertSchema(atlasBenchmarkResultsTable).omit({ id: true, createdAt: true });
export const insertAtlasLinkedAccountSchema = createInsertSchema(atlasLinkedAccountsTable).omit({ id: true, createdAt: true });
export const insertAtlasAppHealthSchema = createInsertSchema(atlasAppHealthTable).omit({ id: true, createdAt: true });

export type AtlasWorkspace = typeof atlasWorkspacesTable.$inferSelect;
export type AtlasMembership = typeof atlasMembershipsTable.$inferSelect;
export type AtlasTwin = typeof atlasTwinsTable.$inferSelect;
export type AtlasSource = typeof atlasSourcesTable.$inferSelect;
export type AtlasMeeting = typeof atlasMeetingsTable.$inferSelect;
export type AtlasAction = typeof atlasActionsTable.$inferSelect;
export type AtlasDecision = typeof atlasDecisionsTable.$inferSelect;
export type AtlasKnowledgeUnit = typeof atlasKnowledgeUnitsTable.$inferSelect;
export type AtlasEmailDraft = typeof atlasEmailDraftsTable.$inferSelect;
export type AtlasMeetingContribution = typeof atlasMeetingContributionsTable.$inferSelect;
export type AtlasLiveMeeting = typeof atlasLiveMeetingsTable.$inferSelect;
export type AtlasMeetingTrigger = typeof atlasMeetingTriggersTable.$inferSelect;
export type AtlasDelegationRule = typeof atlasDelegationRulesTable.$inferSelect;
export type AtlasKnowledgeLink = typeof atlasKnowledgeLinksTable.$inferSelect;
export type AtlasActivity = typeof atlasActivityTable.$inferSelect;
export type AtlasSocraticInterview = typeof atlasSocraticInterviewsTable.$inferSelect;
export type AtlasBenchmarkResult = typeof atlasBenchmarkResultsTable.$inferSelect;
export type AtlasLinkedAccount = typeof atlasLinkedAccountsTable.$inferSelect;
export type AtlasAppHealth = typeof atlasAppHealthTable.$inferSelect;
export type AtlasTwinPreference = typeof atlasTwinPreferencesTable.$inferSelect;
export type AtlasChatDraft = typeof atlasChatDraftsTable.$inferSelect;
export const insertAtlasSentEmailSchema = createInsertSchema(atlasSentEmailsTable).omit({ id: true, createdAt: true });
export type AtlasSentEmail = typeof atlasSentEmailsTable.$inferSelect;
export type InsertAtlasSentEmail = z.infer<typeof insertAtlasSentEmailSchema>;
export const insertAtlasChangeControlSchema = createInsertSchema(atlasChangeControlTable).omit({ id: true, createdAt: true, updatedAt: true });
export type AtlasChangeControl = typeof atlasChangeControlTable.$inferSelect;
export type InsertAtlasChangeControl = z.infer<typeof insertAtlasChangeControlSchema>;
export type InsertAtlasWorkspace = z.infer<typeof insertAtlasWorkspaceSchema>;
import { and, eq } from "drizzle-orm";
import {
  atlasActionsTable,
  atlasDelegationRulesTable,
  atlasLiveMeetingsTable,
  atlasMeetingTriggersTable,
  atlasMeetingsTable,
  atlasTwinPreferencesTable,
  db,
} from "@workspace/db";
import {
  normalizeMeetingPolicy,
  type MeetingInteractionMode,
  type MeetingInteractionPolicy,
} from "./meetingGuidelines.js";

export type BotActionDecision = "speak" | "chat" | "both" | "defer" | "silent";

export interface ProcessTranscriptOptions {
  sourceChannel?: "voice" | "chat";
  roomActive?: boolean;
}

export interface ProcessTranscriptResult {
  processed: boolean;
  triggerDetected: boolean;
  actionDecision: BotActionDecision;
  replyText?: string | null;
  spokenText?: string | null;
  confidence?: number;
  riskLevel?: "low" | "medium" | "high";
  decisionReason?: string;
  autonomousDelivered: boolean;
  voiceConfig?: {
    voiceProvider: MeetingInteractionPolicy["voiceProvider"];
    voiceName: string;
    speechRate: number;
    audioOutputDevice: string;
    silencePauseSeconds: number;
  };
  triggeredAlert?: typeof atlasMeetingTriggersTable.$inferSelect;
  extractedNote?: string;
}

const DOMAIN_FALLBACK_KEYWORDS = [
  "piping",
  "flange",
  "valve",
  "asme",
  "b31.3",
  "alky",
  "reactor",
  "flare",
  "isometric",
  "stress analysis",
  "5884",
  "5333",
];

function stripForSpeech(text: string): string {
  return text
    .replace(/\*\*/g, "")
    .replace(/[`#*_]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isDetailedTechnicalFormat(text: string): boolean {
  if (/https?:\/\//i.test(text)) return true;
  if (/\n\s*[-*•\d]+[.)]\s/.test(text)) return true;
  if (/\|.*\|/.test(text)) return true;
  const specMatches = text.match(
    /\b(ASME|B31\.3|B16\.5|API\s?\d+|ASTM|NACE|ISO-\d+|5884-\d+|Class\s+\d{3}|PN\d+)\b/gi,
  );
  return Boolean(specMatches && specMatches.length >= 2);
}

export async function processLiveTranscriptChunk(
  workspaceId: string,
  liveMeetingId: string,
  speakerName: string,
  text: string,
  options: ProcessTranscriptOptions = {},
): Promise<ProcessTranscriptResult> {
  const sourceChannel = options.sourceChannel === "chat" ? "chat" : "voice";
  const roomActive = Boolean(options.roomActive);
  const cleanText = (text || "").trim();
  const lowerText = cleanText.toLowerCase();

  // Load workspace Meeting Interaction Guidelines + meeting override + delegation rules
  const [prefRows, meetingRows, delegationRules] = await Promise.all([
    db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
      .limit(1),
    db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(
        and(
          eq(atlasLiveMeetingsTable.id, liveMeetingId),
          eq(atlasLiveMeetingsTable.workspaceId, workspaceId),
        ),
      )
      .limit(1),
    db
      .select()
      .from(atlasDelegationRulesTable)
      .where(eq(atlasDelegationRulesTable.workspaceId, workspaceId)),
  ]);

  const policy = normalizeMeetingPolicy(prefRows[0]?.meetingInteractionPolicy);
  const meeting = meetingRows[0];
  const override = meeting?.interactionModeOverride;
  const effectiveMode: MeetingInteractionMode =
    override === "listen_only" ||
    override === "chat_only" ||
    override === "voice_only" ||
    override === "voice_and_chat" ||
    override === "smart_auto"
      ? override
      : policy.defaultMode;

  const voiceConfig = {
    voiceProvider: policy.voiceProvider,
    voiceName: policy.voiceName,
    speechRate: policy.speechRate,
    audioOutputDevice: policy.audioOutputDevice,
    silencePauseSeconds: policy.silencePauseSeconds,
  };

  // Ignore self-messages / our own disclosure or deferral lines so the bot never triggers on itself
  const speakerLower = (speakerName || "").toLowerCase();
  if (
    lowerText.includes("atlas ai assistant is active") ||
    lowerText === policy.deferralMessage.toLowerCase()
  ) {
    return {
      processed: true,
      triggerDetected: false,
      actionDecision: "silent",
      autonomousDelivered: false,
      voiceConfig,
    };
  }

  // Evaluate configured trigger points
  const matchedWakePhrase = policy.wakePhrases.find((kw) =>
    kw && lowerText.includes(kw.toLowerCase()),
  );
  const isDirectChatTrigger =
    sourceChannel === "chat" &&
    policy.respondToDirectChat &&
    !speakerLower.includes("deepak") &&
    (Boolean(matchedWakePhrase) || cleanText.includes("?"));
  const isDomainTrigger =
    policy.respondToDomainQuestionsWithoutName &&
    cleanText.includes("?") &&
    DOMAIN_FALLBACK_KEYWORDS.some((kw) => lowerText.includes(kw));

  const triggerDetected = Boolean(matchedWakePhrase || isDirectChatTrigger || isDomainTrigger);

  let triggeredAlert: typeof atlasMeetingTriggersTable.$inferSelect | undefined;
  let extractedNote: string | undefined;
  let actionDecision: BotActionDecision = "silent";
  let replyText: string | null = null;
  let spokenText: string | null = null;
  let confidence = 0;
  let riskLevel: "low" | "medium" | "high" = "low";
  let decisionReason = "No wake-up trigger detected.";
  let autonomousDelivered = false;

  if (triggerDetected) {
    const { verifyContextAndResolve } = await import("./contextVerificationEngine.js");
    const enrichedMessage = policy.customInstructions
      ? `${cleanText}\n\n[MEETING BEHAVIOR GUIDELINES: ${policy.customInstructions}]`
      : cleanText;

    const verification = await verifyContextAndResolve({
      workspaceId,
      senderName: speakerName,
      messageText: enrichedMessage,
      channel: sourceChannel === "chat" ? "teams_chat" : "teams_call",
      chatId: liveMeetingId,
    });

    const proposedReply = (verification.replyText || "").trim();
    const needsClarification = verification.category === "project_clarification_needed";
    const hasGroundedMatch =
      verification.matchedContextSummary &&
      !verification.matchedContextSummary.toLowerCase().includes("no direct matching") &&
      !needsClarification;

    confidence = needsClarification
      ? 0.62
      : hasGroundedMatch
        ? verification.category === "technical_engineering"
          ? 0.93
          : 0.88
        : 0.72;

    // Assess risk against configured restricted topics + Delegation Rules
    const combinedCheck = `${lowerText} ${proposedReply.toLowerCase()}`;
    const matchedRestricted = policy.restrictedTopics.find(
      (topic) => topic && combinedCheck.includes(topic.toLowerCase()),
    );

    const blockingRule = delegationRules.find((r) => {
      const cat = (r.category || "").toLowerCase();
      const dom = (r.domain || "").toLowerCase();
      const hitsTopic =
        (cat && combinedCheck.includes(cat)) ||
        (dom && combinedCheck.includes(dom));
      return hitsTopic && r.requiresHumanApproval && !r.autoExecutionEnabled && r.maxRiskLevel === "high";
    });

    if (matchedRestricted || blockingRule) {
      riskLevel = "high";
    } else if (needsClarification || !hasGroundedMatch) {
      riskLevel = "medium";
    } else {
      riskLevel = "low";
    }

    // Decide: SPEAK vs CHAT vs DEFER vs SILENT
    if (effectiveMode === "listen_only") {
      actionDecision = "silent";
      replyText = null;
      autonomousDelivered = false;
      decisionReason = "Meeting interaction mode is set to Listen Only (logged to Executive Inbox).";
    } else if (
      riskLevel === "high" ||
      !policy.autonomousLowRiskReplies ||
      confidence < policy.minConfidenceForAutoReply
    ) {
      actionDecision = "defer";
      replyText = policy.deferralMessage;
      autonomousDelivered = false;
      decisionReason = matchedRestricted
        ? `Restricted topic ("${matchedRestricted}") requires Deepak's direct approval — queued in Executive Inbox.`
        : blockingRule
          ? `Delegation rule ("${blockingRule.category}") requires human approval — queued in Executive Inbox.`
          : `Confidence (${Math.round(confidence * 100)}%) below autonomous threshold (${Math.round(policy.minConfidenceForAutoReply * 100)}%) — deferred to Executive Inbox.`;
    } else {
      // Low-risk & high-confidence -> Autonomous real-time delivery!
      autonomousDelivered = true;
      const wordCount = stripForSpeech(proposedReply).split(/\s+/).filter(Boolean).length;

      if (effectiveMode === "chat_only") {
        actionDecision = "chat";
        replyText = proposedReply;
        spokenText = null;
        decisionReason = `Autonomous chat reply (${Math.round(confidence * 100)}% confidence, Only Type mode).`;
      } else if (effectiveMode === "voice_only") {
        actionDecision = "speak";
        replyText = stripForSpeech(proposedReply);
        spokenText = replyText;
        decisionReason = `Autonomous voice reply (${Math.round(confidence * 100)}% confidence, Only Speak mode).`;
      } else if (effectiveMode === "voice_and_chat") {
        actionDecision = "both";
        replyText = proposedReply;
        spokenText = stripForSpeech(proposedReply);
        decisionReason = `Autonomous voice + chat reply (${Math.round(confidence * 100)}% confidence, Both mode: speaks aloud and posts in chat).`;
      } else {
        // Smart Auto: Bot decides Voice vs Text using user guidelines!
        const shouldUseChat =
          (sourceChannel === "chat" && policy.alwaysTypeForChatQuestions) ||
          (roomActive && policy.preferChatWhenRoomActive) ||
          wordCount > policy.maxVoiceWords ||
          isDetailedTechnicalFormat(proposedReply);

        if (shouldUseChat) {
          actionDecision = "chat";
          replyText = proposedReply;
          spokenText = null;
          decisionReason =
            sourceChannel === "chat" && policy.alwaysTypeForChatQuestions
              ? "Smart Auto chose Chat: question originated in meeting chat."
              : roomActive && policy.preferChatWhenRoomActive
                ? "Smart Auto chose Chat: room is actively speaking (avoided interrupting)."
                : wordCount > policy.maxVoiceWords
                  ? `Smart Auto chose Chat: detailed reply (${wordCount} words > ${policy.maxVoiceWords}-word voice cap).`
                  : "Smart Auto chose Chat: reply contains technical specs/lists best read in chat.";
        } else {
          actionDecision = "speak";
          replyText = stripForSpeech(proposedReply);
          spokenText = replyText;
          decisionReason = `Smart Auto chose Voice: concise (${wordCount} words), low-risk, high-confidence (${Math.round(confidence * 100)}%) direct answer.`;
        }
      }
    }

    const storedOutputMode =
      actionDecision === "speak"
        ? "voice"
        : actionDecision === "both"
          ? "voice_and_chat"
          : actionDecision;

    const [alert] = await db
      .insert(atlasMeetingTriggersTable)
      .values({
        workspaceId,
        liveMeetingId,
        speakerName,
        triggerPhrase: (matchedWakePhrase || cleanText).slice(0, 100),
        questionAsked: cleanText,
        twinProposedResponse: proposedReply,
        outputMode: storedOutputMode,
        humanAlertStatus: autonomousDelivered ? "auto_delivered" : "notified",
      })
      .returning();

    triggeredAlert = alert;
  }

  // Action item & note logger
  if (
    lowerText.includes("action item") ||
    lowerText.includes("todo") ||
    lowerText.includes("assigned to")
  ) {
    extractedNote = `Action Item logged from ${speakerName}: "${cleanText}"`;

    const meetings = await db
      .select()
      .from(atlasMeetingsTable)
      .where(eq(atlasMeetingsTable.workspaceId, workspaceId))
      .limit(1);

    if (meetings[0]) {
      await db.insert(atlasActionsTable).values({
        workspaceId,
        meetingId: meetings[0].id,
        title: `Live Meeting Action (${speakerName}): ${cleanText.slice(0, 200)}`,
        owner: speakerName,
        status: "open",
      });
    }
  }

  return {
    processed: true,
    triggerDetected,
    actionDecision,
    replyText,
    spokenText,
    confidence,
    riskLevel,
    decisionReason,
    autonomousDelivered,
    voiceConfig,
    triggeredAlert,
    extractedNote,
  };
}

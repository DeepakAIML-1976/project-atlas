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
import { getLLMConfig } from "./atlasLLM.js";
import { tokenizeEngineeringText } from "./knowledgeHubEngine.js";

export interface MeetingTalkingPoint {
  id: string;
  text: string;
  status: "pending" | "covered";
  coveredAt?: string | null;
}

export function normalizeTalkingPoints(raw: unknown): MeetingTalkingPoint[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item, idx) => ({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `pt_${idx + 1}`,
      text: String(item.text || "").trim(),
      status: item.status === "covered" ? ("covered" as const) : ("pending" as const),
      coveredAt: typeof item.coveredAt === "string" ? item.coveredAt : null,
    }))
    .filter((pt) => pt.text.length > 0)
    .slice(0, 50);
}

const GENERAL_UPDATE_PROMPT_RE =
  /\b(update|updates|points|talking points|agenda|status|over to you|go ahead|your turn|anything to add|what do you have|share your|walk us through|piping update|next point|anything else|floor is yours|from piping|your input|any comments|feedback from)\b/i;

function selectRelevantTalkingPoints(
  utterance: string,
  pendingPoints: MeetingTalkingPoint[],
): { matchedPoints: MeetingTalkingPoint[]; isGeneralUpdate: boolean } {
  if (pendingPoints.length === 0) return { matchedPoints: [], isGeneralUpdate: false };

  const uttTokens = new Set(tokenizeEngineeringText(utterance));
  const scored = pendingPoints
    .map((pt) => {
      const ptTokens = Array.from(new Set(tokenizeEngineeringText(pt.text)));
      const shared = ptTokens.filter((t) => uttTokens.has(t));
      const ratio = ptTokens.length > 0 ? shared.length / ptTokens.length : 0;
      return { pt, sharedCount: shared.length, ratio };
    })
    .filter((x) => x.sharedCount >= 2 || (x.sharedCount >= 1 && x.ratio >= 0.25))
    .sort((a, b) => b.sharedCount - a.sharedCount || b.ratio - a.ratio);

  const isGeneralUpdate = GENERAL_UPDATE_PROMPT_RE.test(utterance);

  if (scored.length > 0 && !isGeneralUpdate) {
    return { matchedPoints: scored.slice(0, 3).map((s) => s.pt), isGeneralUpdate: false };
  }

  if (isGeneralUpdate) {
    // Deliver up to 3 pending points in order when asked for updates/points
    return { matchedPoints: pendingPoints.slice(0, 3), isGeneralUpdate: true };
  }

  return { matchedPoints: [], isGeneralUpdate: false };
}

async function generateScriptedTalkingPointsReply(params: {
  meetingTitle: string;
  speakerName: string;
  question: string;
  scriptNotes?: string | null;
  selectedPoints: MeetingTalkingPoint[];
  remainingAfterCount: number;
  alreadyCovered: MeetingTalkingPoint[];
  customInstructions: string;
  isGeneralUpdate: boolean;
}): Promise<string> {
  const {
    meetingTitle,
    speakerName,
    question,
    scriptNotes,
    selectedPoints,
    remainingAfterCount,
    alreadyCovered,
    customInstructions,
    isGeneralUpdate,
  } = params;

  const llm = getLLMConfig();
  if (llm.isConfigured && llm.client) {
    try {
      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 450,
        messages: [
          {
            role: "system",
            content: `You are Deepak's AI Representative speaking or typing on his behalf in the meeting "${meetingTitle}".
Deepak prepared explicit talking points below for you to deliver ONLY when prompted.
Rules:
- Deliver the SELECTED PENDING TALKING POINTS clearly, accurately, and concisely in a natural executive tone.
- Do NOT invent commitments, prices, or dates that are not in Deepak's prepared points.
- Do NOT repeat points listed under ALREADY COVERED.
- Keep it crisp (1-3 short sentences when speaking) so it sounds natural in a live call.
${customInstructions ? `Additional user guidelines: ${customInstructions}` : ""}`,
          },
          {
            role: "user",
            content: [
              `Participant (${speakerName}) prompted: "${question}"`,
              scriptNotes ? `Deepak's Meeting Brief Notes: ${scriptNotes}` : "",
              `SELECTED PENDING TALKING POINTS TO DELIVER NOW:\n${selectedPoints.map((p, i) => `${i + 1}. ${p.text}`).join("\n")}`,
              alreadyCovered.length > 0
                ? `ALREADY COVERED (DO NOT REPEAT):\n${alreadyCovered.map((p) => `- ${p.text}`).join("\n")}`
                : "",
              remainingAfterCount > 0
                ? `Note: ${remainingAfterCount} additional prepared point(s) remain for later if asked.`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
      });
      const content = res.choices[0]?.message?.content?.trim();
      if (content) return content;
    } catch {
      // Deterministic fallback below
    }
  }

  if (selectedPoints.length === 1) {
    return `On Deepak's behalf: ${selectedPoints[0].text}`;
  }
  const intro = isGeneralUpdate
    ? "Here are Deepak's key points for this meeting:"
    : "Regarding that, Deepak specifically noted:";
  const joined = selectedPoints.map((p, idx) => `${idx + 1}) ${p.text}`).join(" ");
  const tail = remainingAfterCount > 0 ? ` (${remainingAfterCount} more prepared point${remainingAfterCount > 1 ? "s" : ""} ready if needed.)` : "";
  return `${intro} ${joined}${tail}`;
}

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
  coveredPointIds?: string[];
  remainingPointsCount?: number;
  voiceConfig?: {
    voiceProvider: MeetingInteractionPolicy["voiceProvider"];
    voiceName: string;
    speechRate: number;
    audioOutputDevice: string;
    silencePauseSeconds: number;
    inactivityTimeoutMinutes: number;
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
    inactivityTimeoutMinutes: policy.inactivityTimeoutMinutes,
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
  let coveredPointIds: string[] = [];
  const allTalkingPoints = normalizeTalkingPoints(meeting?.meetingTalkingPoints);
  const pendingTalkingPoints = allTalkingPoints.filter((p) => p.status === "pending");
  const coveredTalkingPoints = allTalkingPoints.filter((p) => p.status === "covered");
  let remainingPointsCount = pendingTalkingPoints.length;

  if (triggerDetected) {
    // Check if Deepak prepared meeting talking points relevant to this prompt (strictly prompted/addressed only!)
    const { matchedPoints, isGeneralUpdate } = selectRelevantTalkingPoints(cleanText, pendingTalkingPoints);
    const hasScriptMatch = matchedPoints.length > 0;

    let proposedReply = "";
    let needsClarification = false;
    let hasGroundedMatch = false;

    if (hasScriptMatch) {
      const remainingAfterCount = Math.max(0, pendingTalkingPoints.length - matchedPoints.length);
      proposedReply = await generateScriptedTalkingPointsReply({
        meetingTitle: meeting?.meetingTitle || "Live Meeting",
        speakerName,
        question: cleanText,
        scriptNotes: meeting?.meetingScriptNotes,
        selectedPoints: matchedPoints,
        remainingAfterCount,
        alreadyCovered: coveredTalkingPoints,
        customInstructions: policy.customInstructions,
        isGeneralUpdate,
      });
      hasGroundedMatch = true;
      confidence = 0.95; // Explicitly authored & pre-approved by Deepak for this meeting
    } else {
      const { verifyContextAndResolve } = await import("./contextVerificationEngine.js");
      const briefParts = [
        cleanText,
        meeting?.meetingScriptNotes ? `[DEEPAK'S MEETING BRIEF: ${meeting.meetingScriptNotes}]` : null,
        pendingTalkingPoints.length > 0
          ? `[DEEPAK'S PREPARED TALKING POINTS FOR THIS MEETING:\n${pendingTalkingPoints.map((p, i) => `${i + 1}. ${p.text}`).join("\n")}]`
          : null,
        policy.customInstructions ? `[MEETING BEHAVIOR GUIDELINES: ${policy.customInstructions}]` : null,
      ].filter(Boolean);

      const verification = await verifyContextAndResolve({
        workspaceId,
        senderName: speakerName,
        messageText: briefParts.join("\n\n"),
        channel: sourceChannel === "chat" ? "teams_chat" : "teams_call",
        chatId: liveMeetingId,
      });

      proposedReply = (verification.replyText || "").trim();
      needsClarification = verification.category === "project_clarification_needed";
      hasGroundedMatch =
        Boolean(verification.matchedContextSummary) &&
        !verification.matchedContextSummary.toLowerCase().includes("no direct matching") &&
        !needsClarification;

      confidence = needsClarification
        ? 0.62
        : hasGroundedMatch
          ? verification.category === "technical_engineering"
            ? 0.93
            : 0.88
          : 0.72;
    }

    // Assess risk against configured restricted topics + Delegation Rules
    // (Pre-authored meeting talking points explicitly written by Deepak are pre-approved low-risk)
    const combinedCheck = `${lowerText} ${proposedReply.toLowerCase()}`;
    const matchedRestricted = hasScriptMatch
      ? undefined
      : policy.restrictedTopics.find(
          (topic) => topic && combinedCheck.includes(topic.toLowerCase()),
        );

    const blockingRule = hasScriptMatch
      ? undefined
      : delegationRules.find((r) => {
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
      // Mark delivered talking points as 'covered' so the bot never repeats them
      if (hasScriptMatch && matchedPoints.length > 0 && meeting) {
        const deliveredSet = new Set(matchedPoints.map((p) => p.id));
        const nowIso = new Date().toISOString();
        const updatedPoints = allTalkingPoints.map((pt) =>
          deliveredSet.has(pt.id)
            ? { ...pt, status: "covered" as const, coveredAt: nowIso }
            : pt,
        );
        coveredPointIds = matchedPoints.map((p) => p.id);
        remainingPointsCount = updatedPoints.filter((p) => p.status === "pending").length;
        try {
          await db
            .update(atlasLiveMeetingsTable)
            .set({ meetingTalkingPoints: updatedPoints })
            .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));
        } catch {
          // Non-fatal
        }
        decisionReason = `${decisionReason} Delivered ${matchedPoints.length} prepared talking point(s); ${remainingPointsCount} remaining.`;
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
    coveredPointIds,
    remainingPointsCount,
    voiceConfig,
    triggeredAlert,
    extractedNote,
  };
}

import { and, desc, eq } from "drizzle-orm";
import crypto from "node:crypto";
import {
  atlasActionsTable,
  atlasChangeControlTable,
  atlasDelegationRulesTable,
  atlasLiveMeetingsTable,
  atlasMeetingTriggersTable,
  atlasMeetingsTable,
  atlasTwinPreferencesTable,
  db,
  type MeetingQuestionRecord,
} from "@workspace/db";
import {
  extractFirstNameFromOwner,
  normalizeMeetingPolicy,
  type MeetingInteractionMode,
  type MeetingInteractionPolicy,
} from "./meetingGuidelines.js";
import { getLLMConfig } from "./atlasLLM.js";
import { tokenizeEngineeringText } from "./knowledgeHubEngine.js";
import { sendOutlookDesktopEmail } from "./integrations/outlookDesktop.js";
import { sendOutlookEmailViaGraph } from "./integrations/msGraph.js";
import {
  initiateScreenShareApprovalRequest,
  isMeetingAttendedByBot,
  recordAuthenticatedScreenShareDecision,
} from "./screenShareService.js";

export interface TranscriptLogEntry {
  timestamp: string;
  speaker: string;
  text: string;
  channel: "voice" | "chat";
  noteTag?: "action" | "decision" | "risk" | "technical" | null;
}

export interface MeetingMomSummary {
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
}

function detectTranscriptNoteTag(text: string): TranscriptLogEntry["noteTag"] {
  if (
    /\b(action item|todo|to-do|assigned to|will send|will issue|please share|follow up|follow-up|by monday|by tuesday|by wednesday|by thursday|by friday|by tomorrow|need to issue|will submit|prepare and send)\b/i.test(
      text,
    )
  ) {
    return "action";
  }
  if (/\b(decided|agreed|approved|confirmed|finalized|we will go with|resolved to|accepted|sign off|signed off)\b/i.test(text)) {
    return "decision";
  }
  if (/\b(risk|delay|on hold|hold point|deviation|clash|concern|blocker|critical|variation order|change order|\bvo\b|\bmoc\b|\brfi\b|\btq\b|overpressure|corrosion|safety)\b/i.test(text)) {
    return "risk";
  }
  if (/\b(asme|b31\.3|b16\.5|api\s?\d+|nace|astm|flange|piping|valve|stress|cii|caesar|isometric|reactor|emulsion|flare|nozzle|spec|rev\s?[a-z0-9])\b/i.test(text)) {
    return "technical";
  }
  return null;
}

async function ensureLinkedAtlasMeeting(
  workspaceId: string,
  liveMeeting: typeof atlasLiveMeetingsTable.$inferSelect,
  participants: string[],
): Promise<string> {
  const existing = await db
    .select()
    .from(atlasMeetingsTable)
    .where(and(eq(atlasMeetingsTable.workspaceId, workspaceId), eq(atlasMeetingsTable.title, liveMeeting.meetingTitle)))
    .limit(1);

  if (existing[0]) {
    const mergedParticipants = Array.from(
      new Set([...(Array.isArray(existing[0].participants) ? existing[0].participants : []), ...participants]),
    ).slice(0, 30);
    if (mergedParticipants.length > (existing[0].participants?.length || 0)) {
      await db
        .update(atlasMeetingsTable)
        .set({ participants: mergedParticipants })
        .where(eq(atlasMeetingsTable.id, existing[0].id))
        .catch(() => {});
    }
    return existing[0].id;
  }

  const [created] = await db
    .insert(atlasMeetingsTable)
    .values({
      workspaceId,
      creatorId: "user_deepak_sme",
      title: liveMeeting.meetingTitle,
      scheduledAt: liveMeeting.scheduledAt ?? new Date(),
      participants: Array.from(new Set(["Deepak Paranjape", ...participants])).slice(0, 30),
      agenda: liveMeeting.meetingScriptNotes || `Live ${liveMeeting.platform.toUpperCase()} meeting attended by Atlas AI Representative.`,
      notes: "Live meeting capture in progress...",
      participantsInformed: liveMeeting.postDisclosure !== false,
    })
    .returning();

  return created.id;
}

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

export function parseScriptNotesIntoTalkingPoints(scriptNotes?: string | null): MeetingTalkingPoint[] {
  const raw = String(scriptNotes || "").trim();
  if (!raw) return [];
  const lines = raw
    .split(/\r?\n+/)
    .map((l) => l.replace(/^\s*(?:point\s*\d+[:.)-]|\d+[.)]|[-*•])\s*/i, "").trim())
    .filter((l) => l.length >= 4);
  if (lines.length >= 2) {
    return lines.slice(0, 50).map((text, idx) => ({
      id: `script_pt_${idx + 1}`,
      text,
      status: "pending" as const,
      coveredAt: null,
    }));
  }
  return [
    {
      id: "script_pt_1",
      text: raw.slice(0, 600),
      status: "pending" as const,
      coveredAt: null,
    },
  ];
}

const GENERAL_UPDATE_PROMPT_RE =
  /\b(update|updates|points|talking\s+points|script|list|listed|items|agenda|brief|notes|status|over\s+to\s+you|go\s+ahead|go\s+through|walk\s+us\s+through|walk\s+through|cover\s+your|present\s+your|read\s+out|share\s+your|your\s+turn|anything\s+to\s+add|what\s+do\s+you\s+have|piping\s+update|next\s+point|remaining\s+points|all\s+points|anything\s+else|floor\s+is\s+yours|from\s+piping|your\s+input|any\s+comments|feedback\s+from|points\s+to\s+discuss|what\s+would\s+you\s+like\s+to\s+discuss)\b/i;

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

  const isExplicitAllPointsPrompt =
    /\b(talking\s+points|your\s+points|all\s+points|points\s+listed|your\s+script|your\s+list|go\s+through|walk\s+(?:us\s+)?through|read\s+out|remaining\s+points|over\s+to\s+you|floor\s+is\s+yours)\b/i.test(
      utterance,
    );
  const isGeneralUpdate = isExplicitAllPointsPrompt || GENERAL_UPDATE_PROMPT_RE.test(utterance);

  if (scored.length > 0 && !isExplicitAllPointsPrompt) {
    return { matchedPoints: scored.slice(0, 5).map((s) => s.pt), isGeneralUpdate: false };
  }

  if (isGeneralUpdate) {
    // Deliver ALL pending points (up to 10 at once, so a 5-point script is delivered completely!)
    return { matchedPoints: pendingPoints.slice(0, 10), isGeneralUpdate: true };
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
        max_tokens: 600,
        messages: [
          {
            role: "system",
            content: `You are Deepak's AI Representative speaking or typing on his behalf in the meeting "${meetingTitle}".
Deepak prepared explicit talking points below for you to deliver ONLY when prompted.
Rules:
- Deliver EVERY SINGLE ONE of the SELECTED PENDING TALKING POINTS (${selectedPoints.length} point(s) total) clearly, accurately, and concisely in a natural executive tone. Never skip or omit any of the ${selectedPoints.length} selected points!
- Format them cleanly as numbered points (1., 2., ...) when there are multiple points, keeping each point to 1 crisp sentence so the whole response stays under 130 words.
- Do NOT invent commitments, prices, or dates that are not in Deepak's prepared points.
- Do NOT repeat points listed under ALREADY COVERED.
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
    ? `Here are Deepak's ${selectedPoints.length} key talking points for this meeting:`
    : "Regarding that, Deepak specifically noted:";
  const joined = selectedPoints.map((p, idx) => `${idx + 1}. ${p.text}`).join("\n");
  const tail = remainingAfterCount > 0 ? `\n(${remainingAfterCount} more prepared point${remainingAfterCount > 1 ? "s" : ""} ready if needed.)` : "";
  return `${intro}\n${joined}${tail}`;
}

export type BotActionDecision = "speak" | "chat" | "both" | "defer" | "silent";

const QUESTION_FILLER_WORDS = new Set([
  "deepak",
  "paranjape",
  "mr",
  "sir",
  "ji",
  "hi",
  "hello",
  "hey",
  "dear",
  "please",
  "kindly",
  "can",
  "could",
  "would",
  "will",
  "you",
  "tell",
  "me",
  "us",
  "let",
  "know",
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "with",
  "and",
  "or",
  "sme",
]);

export function buildQuestionSignature(rawText: string): { key: string; tokens: string[] } {
  const cleaned = String(rawText || "")
    .replace(/^message\s+from\s+[a-z .'-]{2,45}[:.]\s*/i, "")
    .replace(/\s+by\s+[a-z .'-]{2,45}$/i, "")
    .replace(/\b(today|yesterday)\s+at\s+\d{1,2}:\d{2}(\s*(am|pm))?\.?$/i, "")
    .replace(/^[a-z][a-z .'-]{1,35}:\s+/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const allWords = cleaned.split(" ").filter(Boolean);
  const coreTokens = allWords.filter((w) => (w.length >= 2 || /\d/.test(w)) && !QUESTION_FILLER_WORDS.has(w));
  const tokens = coreTokens.length > 0 ? coreTokens : allWords;
  return {
    key: tokens.join(" "),
    tokens,
  };
}

export function normalizeQuestionLedger(raw: unknown): MeetingQuestionRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item, idx) => {
      const questionText = String(item.questionText || "").trim();
      const computed = buildQuestionSignature(questionText);
      const status: MeetingQuestionRecord["status"] =
        item.status === "answered"
          ? "answered"
          : item.status === "deferred"
            ? "deferred"
            : "unanswered";
      return {
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q_${idx + 1}`,
        questionKey:
          typeof item.questionKey === "string" && item.questionKey.trim()
            ? item.questionKey.trim()
            : computed.key,
        speaker: typeof item.speaker === "string" && item.speaker.trim() ? item.speaker.trim() : "Meeting Participant",
        questionText,
        channel: item.channel === "chat" ? ("chat" as const) : ("voice" as const),
        status,
        askedAt: typeof item.askedAt === "string" ? item.askedAt : new Date().toISOString(),
        answeredAt: typeof item.answeredAt === "string" ? item.answeredAt : null,
        deliveryChannel:
          item.deliveryChannel === "voice" ||
          item.deliveryChannel === "chat" ||
          item.deliveryChannel === "voice_and_chat" ||
          item.deliveryChannel === "defer"
            ? item.deliveryChannel
            : null,
        replyPreview: typeof item.replyPreview === "string" ? item.replyPreview : null,
        triggerId: typeof item.triggerId === "string" ? item.triggerId : null,
      };
    })
    .filter((q) => q.questionText.length > 0);
}

export function findMatchingQuestionInLedger(
  sig: { key: string; tokens: string[] },
  ledger: MeetingQuestionRecord[],
  allowedStatuses?: Array<MeetingQuestionRecord["status"]>,
): MeetingQuestionRecord | undefined {
  if (!sig.key) return undefined;
  const sigSet = new Set(sig.tokens);
  for (const rec of ledger) {
    if (allowedStatuses && !allowedStatuses.includes(rec.status)) continue;
    if (rec.questionKey === sig.key) return rec;
    const recTokens = rec.questionKey ? rec.questionKey.split(" ").filter(Boolean) : buildQuestionSignature(rec.questionText).tokens;
    if (recTokens.length === 0 || sig.tokens.length === 0) continue;
    let shared = 0;
    for (const t of recTokens) {
      if (sigSet.has(t)) shared++;
    }
    const maxLen = Math.max(sig.tokens.length, recTokens.length);
    if (maxLen >= 3 && shared / maxLen >= 0.8) {
      return rec;
    }
  }
  return undefined;
}

export interface ProcessTranscriptOptions {
  sourceChannel?: "voice" | "chat";
  roomActive?: boolean;
  deferMarkAnswered?: boolean;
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
  alreadyAnswered?: boolean;
  questionId?: string;
  questionKey?: string;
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
  screenShareCommand?: {
    action: "await_approval" | "stop_share";
    requestId?: string;
    targetLabel?: string;
    expiresAt?: string;
  };
}

const SCREEN_SHARE_REQUEST_RE =
  /\b(share\s+(?:a\s+|your\s+|the\s+|deepak'?s\s+)?(?:screen|window|drawing|document|file|slides|ppt|presentation|model|pdf|sheet|isometric)|screen\s*shar(?:e|ing)|present\s+(?:your\s+|the\s+)?(?:screen|window|drawing|document|file|slides|ppt|presentation|model|pdf|sheet|isometric)|project\s+(?:the\s+|your\s+)?(?:screen|drawing|document|file|slides|model|pdf|isometric)|put\s+(?:it|that|the\s+\w+)\s+on\s+(?:the\s+)?screen|show\s+(?:us\s+|it\s+)?on\s+(?:the\s+)?screen|can\s+we\s+see\s+(?:your\s+|the\s+)?(?:screen|drawing|presentation|slides|model))\b/i;

const SELF_SCREEN_SHARE_STATEMENT_RE =
  /\b(i\s+am\s+sharing|i'm\s+sharing|i\s+will\s+share|i'll\s+share|let\s+me\s+share|sharing\s+my\s+screen|can\s+you\s+see\s+my\s+screen|do\s+you\s+see\s+my\s+screen|able\s+to\s+see\s+my\s+screen)\b/i;

const STOP_SCREEN_SHARE_RE =
  /\b(stop\s+(?:screen\s*)?shar(?:e|ing)|stop\s+presenting|close\s+(?:the\s+)?screen\s*share|end\s+screen\s*share|unshare\s+(?:your\s+)?screen|you\s+can\s+stop\s+sharing|turn\s+off\s+screen\s*share)\b/i;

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

function stripForSpeech(text: string, maxChars: number = 460): string {
  const cleaned = text
    .replace(/\*\*/g, "")
    .replace(/[`#*_]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  // Keep live meeting speech crisp so it sounds executive and never monologues
  const slice = cleaned.slice(0, maxChars);
  const lastPeriod = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("? "), slice.lastIndexOf("! "));
  return (lastPeriod >= 140 ? slice.slice(0, lastPeriod + 1) : slice.replace(/\s+\S*$/, "") + ".").trim();
}

function compactForMeetingChat(text: string, maxChars: number = 850): string {
  const cleaned = String(text || "").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(". "));
  return (lastBreak >= 240 ? slice.slice(0, lastBreak + 1) : slice.replace(/\s+\S*$/, "") + "…").trim();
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

  // Load workspace Meeting Interaction Guidelines + meeting override + delegation rules + recent bot replies in this call
  const [prefRows, meetingRows, delegationRules, recentTriggers] = await Promise.all([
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
    db
      .select({ twinProposedResponse: atlasMeetingTriggersTable.twinProposedResponse })
      .from(atlasMeetingTriggersTable)
      .where(eq(atlasMeetingTriggersTable.liveMeetingId, liveMeetingId)),
  ]);

  const meeting = meetingRows[0];
  const ownerEmailResolved =
    prefRows[0]?.ownerEmail ||
    (meeting?.botDisplayName && meeting.botDisplayName.includes("@") ? meeting.botDisplayName : null) ||
    "deepak.paranjape@kentplc.com";
  const ownerFirstName = extractFirstNameFromOwner(prefRows[0]?.signature, ownerEmailResolved);
  const ownerFirstLower = ownerFirstName.toLowerCase();
  const policy = normalizeMeetingPolicy(prefRows[0]?.meetingInteractionPolicy, {
    ownerName: prefRows[0]?.signature,
    ownerEmail: ownerEmailResolved,
  });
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

  // Ignore self-messages / disclosure / deferral lines AND Live Captions transcriptions of the bot's OWN spoken voice!
  const extractSigWords = (s: string): string[] =>
    (s || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(
        (w) =>
          w.length >= 4 &&
          !["that", "this", "with", "from", "have", "will", "your", "what", "about", "deepak", ownerFirstLower].includes(w),
      );

  const incomingWords = extractSigWords(cleanText);
  const directAddrRe = new RegExp(`^\\s*(hi\\s+|hello\\s+|hey\\s+|dear\\s+)?(mr\\.?\\s+)?(${ownerFirstLower}|deepak)\\b`, "i");
  const startsWithDirectDeepakAddress = directAddrRe.test(cleanText);
  const echoThreshold = cleanText.includes("?") ? 0.72 : 0.55;
  const minEchoWords = cleanText.includes("?") ? 6 : 4;
  const isOwnSpokenReplyEcho =
    sourceChannel === "voice" &&
    !startsWithDirectDeepakAddress &&
    incomingWords.length >= minEchoWords &&
    recentTriggers.some((rt) => {
      const replyWords = new Set(extractSigWords(rt.twinProposedResponse || ""));
      if (replyWords.size < 4) return false;
      let hits = 0;
      for (const w of incomingWords) {
        if (replyWords.has(w)) hits++;
      }
      return hits / incomingWords.length >= echoThreshold;
    });

  // Reject Teams UI chrome, live typing indicators ("Deepak Paranjape is typing"), and stage roster tiles ("Deepak Paranjape, Organiser, Muted")
  const isTeamsUiStatusArtifact =
    /\b(is typing\.{0,3}|are typing\.{0,3}|closed captions overflow|hide live captions|show live captions|turn on live captions)\b/i.test(
      cleanText,
    ) ||
    /,\s*(organis[ez]er|presenter|attendee|guest|external)[\s,]*(muted|unmuted)?$/i.test(cleanText) ||
    /,\s*(muted|unmuted)$/i.test(cleanText) ||
    /^calendar\s*-\s*.*-\s*outlook$/i.test(cleanText);

  if (
    isTeamsUiStatusArtifact ||
    isOwnSpokenReplyEcho ||
    lowerText.includes("atlas ai assistant is active") ||
    lowerText.includes(`${ownerFirstLower}'s ai representative`) ||
    lowerText.includes(`attending on ${ownerFirstLower}'s behalf`) ||
    lowerText.includes("deepak's ai representative") ||
    lowerText.includes("attending on deepak's behalf") ||
    lowerText.includes("here's the verified status on") ||
    lowerText.includes("here's the verified position on") ||
    lowerText.includes("status and basis from the verified record") ||
    lowerText.includes("sent an approval alert to deepak to share") ||
    lowerText.includes(`sought approval from ${ownerFirstLower}`) ||
    lowerText.includes(`already sought approval from ${ownerFirstLower}`) ||
    lowerText.includes("sought approval from deepak for sharing the screen") ||
    lowerText.includes("sought approval for sharing the screen") ||
    lowerText.includes("already sought approval from deepak") ||
    lowerText.includes("do not have approval to share the screen") ||
    lowerText.includes("have no approval to share") ||
    lowerText.includes("unable to authorize screen sharing") ||
    lowerText.includes("wasn't able to reach deepak within 3 minutes") ||
    lowerText.includes("stopping screen sharing now") ||
    lowerText === policy.deferralMessage.toLowerCase()
  ) {
    return {
      processed: false,
      triggerDetected: false,
      actionDecision: "silent",
      autonomousDelivered: false,
      voiceConfig,
    };
  }

  // Evaluate configured trigger points:
  // - Direct person/role wake phrases ("Deepak", "Mr. Deepak", "Piping SME") ALWAYS trigger when addressed.
  // - Topic-only wake phrases ("Project 5884", "Alky Reactor") ONLY trigger when the utterance is an actual question/prompt,
  //   so general statements in the room (or trailing STT fragments) are logged silently as meeting notes without interrupting!
  const isQuestionOrPrompt =
    cleanText.includes("?") ||
    /\b(what|when|where|why|how|which|who|can you|could you|would you|do you|any\s+update|any\s+points|status\s+of|tell\s+us|let\s+us\s+know|please\s+share|please\s+confirm|need\s+attention|thoughts\s+on|opinion\s+on)\b/i.test(
      cleanText,
    );

  const matchedWakePhrase = policy.wakePhrases.find((kw) => {
    if (!kw) return false;
    const kwLower = kw.toLowerCase().trim();
    if (!lowerText.includes(kwLower)) return false;
    const isPersonOrRoleWake =
      kwLower.includes(ownerFirstLower) || kwLower.includes("deepak") || kwLower.includes("sme");
    return isPersonOrRoleWake || isQuestionOrPrompt;
  });
  const isDirectChatTrigger =
    sourceChannel === "chat" &&
    policy.respondToDirectChat &&
    (Boolean(matchedWakePhrase) || cleanText.includes("?"));
  const isDomainTrigger =
    policy.respondToDomainQuestionsWithoutName &&
    cleanText.includes("?") &&
    DOMAIN_FALLBACK_KEYWORDS.some((kw) => lowerText.includes(kw));

  const isStopScreenShareRequest = STOP_SCREEN_SHARE_RE.test(cleanText);
  const isScreenShareRequest =
    !isStopScreenShareRequest &&
    SCREEN_SHARE_REQUEST_RE.test(cleanText) &&
    !SELF_SCREEN_SHARE_STATEMENT_RE.test(cleanText);

  const triggerDetected = Boolean(
    isStopScreenShareRequest ||
      isScreenShareRequest ||
      matchedWakePhrase ||
      isDirectChatTrigger ||
      isDomainTrigger,
  );

  let triggeredAlert: typeof atlasMeetingTriggersTable.$inferSelect | undefined;
  let extractedNote: string | undefined;
  let screenShareCommand: ProcessTranscriptResult["screenShareCommand"];
  let actionDecision: BotActionDecision = "silent";
  let replyText: string | null = null;
  let spokenText: string | null = null;
  let confidence = 0;
  let riskLevel: "low" | "medium" | "high" = "low";
  let decisionReason = "No wake-up trigger detected.";
  let autonomousDelivered = false;
  let coveredPointIds: string[] = [];
  let allTalkingPoints = normalizeTalkingPoints(meeting?.meetingTalkingPoints);
  if (allTalkingPoints.length === 0 && meeting?.meetingScriptNotes) {
    // Fallback: if the user entered their 5 script points inside the "Overall Meeting Brief / Script" box instead of individual checklist items, parse them automatically!
    allTalkingPoints = parseScriptNotesIntoTalkingPoints(meeting.meetingScriptNotes);
  }
  const pendingTalkingPoints = allTalkingPoints.filter((p) => p.status === "pending");
  const coveredTalkingPoints = allTalkingPoints.filter((p) => p.status === "covered");
  let remainingPointsCount = pendingTalkingPoints.length;
  const questionLedger = normalizeQuestionLedger(meeting?.answeredQuestions);
  let questionId: string | undefined;
  let questionKey: string | undefined;

  if (triggerDetected) {
    const qSig = buildQuestionSignature(cleanText);
    questionKey = qSig.key;
    const isScreenControlIntent = isScreenShareRequest || isStopScreenShareRequest;
    const alreadyHandled = isScreenControlIntent
      ? undefined
      : findMatchingQuestionInLedger(qSig, questionLedger, ["answered", "deferred"]);
    if (alreadyHandled) {
      return {
        processed: false,
        triggerDetected: false,
        actionDecision: "silent",
        autonomousDelivered: false,
        alreadyAnswered: true,
        questionId: alreadyHandled.id,
        questionKey: alreadyHandled.questionKey,
        decisionReason: `Skipped: question was already ${alreadyHandled.status} at ${alreadyHandled.answeredAt || alreadyHandled.askedAt}.`,
        voiceConfig,
      };
    }

    // Check if Deepak prepared meeting talking points relevant to this prompt (strictly prompted/addressed only!)
    const { matchedPoints, isGeneralUpdate } = isScreenControlIntent
      ? { matchedPoints: [], isGeneralUpdate: false }
      : selectRelevantTalkingPoints(cleanText, pendingTalkingPoints);
    const hasScriptMatch = matchedPoints.length > 0;

    let proposedReply = "";
    let needsClarification = false;
    let hasGroundedMatch = false;

    if (isStopScreenShareRequest) {
      const curStatus = meeting?.screenShareState?.status;
      if (curStatus === "active_sharing" || curStatus === "approved" || curStatus === "pending_approval") {
        await recordAuthenticatedScreenShareDecision({
          workspaceId,
          liveMeetingId,
          decision: "stop",
          via: "participant_stop",
        });
        proposedReply = "Understood — stopping screen sharing now.";
        screenShareCommand = { action: "stop_share" };
      } else {
        proposedReply = "Screen sharing is already off.";
      }
      hasGroundedMatch = true;
      confidence = 0.99;
    } else if (isScreenShareRequest) {
      const botAttending = isMeetingAttendedByBot(meeting?.botStatus);
      const screenShareOptionActive = Boolean(
        botAttending && policy.enableScreenShareApproval && meeting?.screenShareConfig?.enabled,
      );

      if (!botAttending || !screenShareOptionActive) {
        proposedReply = "I apologize, I do not have approval to share the screen in this meeting.";
      } else {
        const curState = meeting?.screenShareState;
        const notExpired =
          curState?.status === "pending_approval" &&
          curState.expiresAt &&
          Date.now() < new Date(curState.expiresAt).getTime();

        if (curState?.status === "active_sharing") {
          proposedReply = `"${curState.targetLabel || "The approved window"}" is already being shared on screen.`;
        } else if (notExpired) {
          proposedReply = `I have already sought approval from ${ownerFirstName} for sharing the screen and will share it as soon as ${ownerFirstName} authorizes the request.`;
        } else {
          const reqOut = await initiateScreenShareApprovalRequest({
            workspaceId,
            liveMeetingId,
            requestedBy: speakerName || "Meeting Participant",
            requestText: cleanText,
          });
          if (!reqOut.created) {
            proposedReply = "I apologize, I do not have approval to share the screen in this meeting.";
          } else {
            const hasExplicitTarget = Boolean(
              meeting?.screenShareConfig?.displayLabel ||
                meeting?.screenShareConfig?.filePath ||
                meeting?.screenShareConfig?.windowTitleMatch,
            );
            proposedReply = hasExplicitTarget
              ? `I have sought approval from ${ownerFirstName} for sharing the screen ("${reqOut.targetLabel}") and will present it as soon as ${ownerFirstName} authorizes the request.`
              : `I have sought approval from ${ownerFirstName} for sharing the screen and will present it as soon as ${ownerFirstName} authorizes the request.`;
            screenShareCommand = {
              action: "await_approval",
              requestId: reqOut.requestId,
              targetLabel: reqOut.targetLabel,
              expiresAt: reqOut.expiresAt,
            };
          }
        }
      }
      hasGroundedMatch = true;
      confidence = 0.99;
    } else if (hasScriptMatch) {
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

      proposedReply = compactForMeetingChat((verification.replyText || "").trim(), 850);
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
    // (Check the incoming question for restricted topics so an AI reply mentioning "no variation order needed" doesn't self-block!)
    const isScreenControlAction = isScreenShareRequest || isStopScreenShareRequest;
    const matchedRestricted = hasScriptMatch || isScreenControlAction
      ? undefined
      : policy.restrictedTopics.find(
          (topic) => topic && lowerText.includes(topic.toLowerCase()),
        );

    const blockingRule = hasScriptMatch || isScreenControlAction
      ? undefined
      : delegationRules.find((r) => {
          const cat = (r.category || "").toLowerCase();
          const dom = (r.domain || "").toLowerCase();
          const hitsTopic =
            (cat && lowerText.includes(cat)) ||
            (dom && lowerText.includes(dom));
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
      const speechCharCap = hasScriptMatch ? 700 : 460;
      const wordCount = stripForSpeech(proposedReply, speechCharCap).split(/\s+/).filter(Boolean).length;
      const explicitVoiceRequested = /\b(speak|voice|say\s+it|read\s+out|aloud|audio)\b/i.test(cleanText);

      if (effectiveMode === "chat_only") {
        actionDecision = "chat";
        replyText = proposedReply;
        spokenText = null;
        decisionReason = `Autonomous chat reply (${Math.round(confidence * 100)}% confidence, Only Type mode).`;
      } else if (effectiveMode === "voice_only") {
        actionDecision = "speak";
        replyText = stripForSpeech(proposedReply, speechCharCap);
        spokenText = replyText;
        decisionReason = `Autonomous voice reply (${Math.round(confidence * 100)}% confidence, Only Speak mode).`;
      } else if (effectiveMode === "voice_and_chat") {
        actionDecision = "both";
        replyText = proposedReply;
        spokenText = stripForSpeech(proposedReply, speechCharCap);
        decisionReason = `Autonomous voice + chat reply (${Math.round(confidence * 100)}% confidence, Both mode: speaks aloud and posts in chat).`;
      } else {
        // Smart Auto: Bot decides Voice vs Chat vs Both using user guidelines!
        const isVoicePrompt = sourceChannel === "voice";
        const isChatOnlyByOrigin =
          sourceChannel === "chat" && policy.alwaysTypeForChatQuestions && !explicitVoiceRequested && !hasScriptMatch;
        const isRoomBusy = roomActive && policy.preferChatWhenRoomActive;
        const isLongOrTechnical = wordCount > policy.maxVoiceWords || isDetailedTechnicalFormat(proposedReply);

        if (hasScriptMatch || explicitVoiceRequested) {
          // When explicitly asked for Deepak's prepared talking points / script (or asked to speak), speak them aloud AND post the clean numbered checklist in chat!
          actionDecision = isRoomBusy ? "chat" : "both";
          replyText = proposedReply;
          spokenText = isRoomBusy ? null : stripForSpeech(proposedReply, speechCharCap);
          decisionReason = isRoomBusy
            ? "Smart Auto posted prepared talking points in Chat (room actively speaking)."
            : "Smart Auto chose Voice + Chat: presenting Deepak's prepared talking points aloud and posting numbered points in chat.";
        } else if (isChatOnlyByOrigin || isRoomBusy) {
          actionDecision = "chat";
          replyText = proposedReply;
          spokenText = null;
          decisionReason = isChatOnlyByOrigin
            ? "Smart Auto chose Chat: question originated in meeting chat."
            : "Smart Auto chose Chat: room is actively speaking (avoided interrupting).";
        } else if (isVoicePrompt && isLongOrTechnical) {
          // For verbal voice questions with detailed technical specs: speak concise 2-sentence summary aloud AND post full details in chat!
          actionDecision = "both";
          replyText = proposedReply;
          spokenText = stripForSpeech(proposedReply, speechCharCap);
          decisionReason = `Smart Auto chose Voice + Chat: verbal question answered concisely aloud (${Math.round(confidence * 100)}% confidence) with full technical details posted in chat.`;
        } else if (isLongOrTechnical) {
          actionDecision = "chat";
          replyText = proposedReply;
          spokenText = null;
          decisionReason =
            wordCount > policy.maxVoiceWords
              ? `Smart Auto chose Chat: detailed reply (${wordCount} words > ${policy.maxVoiceWords}-word voice cap).`
              : "Smart Auto chose Chat: reply contains technical specs/lists best read in chat.";
        } else {
          actionDecision = "speak";
          replyText = stripForSpeech(proposedReply, speechCharCap);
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

    const deferMark = Boolean(options.deferMarkAnswered);
    const initialAlertStatus = autonomousDelivered
      ? deferMark
        ? "pending_delivery"
        : "answered"
      : "notified";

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
        humanAlertStatus: initialAlertStatus,
      })
      .returning();

    triggeredAlert = alert;

    // Persist question into meeting's answered_questions ledger (starts "unanswered" when deferMarkAnswered=true until voice/chat delivery finishes!)
    if (meeting && questionKey) {
      const nowIso = new Date().toISOString();
      const qSig = buildQuestionSignature(cleanText);
      const existingUnanswered = findMatchingQuestionInLedger(qSig, questionLedger, ["unanswered"]);
      questionId = existingUnanswered?.id || `q_${crypto.randomUUID().slice(0, 8)}`;
      const targetStatus: MeetingQuestionRecord["status"] = deferMark
        ? "unanswered"
        : autonomousDelivered
          ? "answered"
          : actionDecision === "defer"
            ? "deferred"
            : "unanswered";
      const deliveryChan: MeetingQuestionRecord["deliveryChannel"] =
        !deferMark && (autonomousDelivered || actionDecision === "defer")
          ? (storedOutputMode as MeetingQuestionRecord["deliveryChannel"])
          : null;

      const nextRecord: MeetingQuestionRecord = {
        id: questionId,
        questionKey,
        speaker: speakerName || "Meeting Participant",
        questionText: cleanText,
        channel: sourceChannel,
        status: targetStatus,
        askedAt: existingUnanswered?.askedAt || nowIso,
        answeredAt: targetStatus === "answered" ? nowIso : null,
        deliveryChannel: deliveryChan,
        replyPreview: (replyText || proposedReply || "").slice(0, 280) || null,
        triggerId: alert?.id || null,
      };

      const updatedLedger = existingUnanswered
        ? questionLedger.map((q) => (q.id === existingUnanswered.id ? nextRecord : q))
        : [...questionLedger, nextRecord];

      try {
        await db
          .update(atlasLiveMeetingsTable)
          .set({ answeredQuestions: updatedLedger })
          .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));
        (meeting as any).answeredQuestions = updatedLedger;
      } catch {
        // Non-fatal
      }
    }
  }

  // 1. Always append this utterance into the rolling live transcript log for MOM & Preliminary Analysis
  const noteTag = detectTranscriptNoteTag(cleanText);
  if (meeting && cleanText.length >= 4) {
    const existingLog: TranscriptLogEntry[] = Array.isArray(meeting.transcriptLog)
      ? (meeting.transcriptLog as TranscriptLogEntry[])
      : [];
    const newEntry: TranscriptLogEntry = {
      timestamp: new Date().toISOString(),
      speaker: speakerName || "Meeting Participant",
      text: cleanText,
      channel: sourceChannel,
      noteTag,
    };
    const updatedLog = [...existingLog, newEntry].slice(-500);
    try {
      await db
        .update(atlasLiveMeetingsTable)
        .set({ transcriptLog: updatedLog })
        .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));
      (meeting as any).transcriptLog = updatedLog;
    } catch {
      // Non-fatal
    }
  }

  // 2. Real-time structured note & action item capture (creates linked Meetings record automatically if needed)
  if (meeting && (noteTag === "action" || noteTag === "decision" || noteTag === "risk")) {
    const tagLabel =
      noteTag === "action"
        ? "Action Item logged"
        : noteTag === "decision"
          ? "Decision captured"
          : "Risk / Technical Flag noted";
    extractedNote = `${tagLabel} (${speakerName}): "${cleanText}"`;

    try {
      const linkedMeetingId = await ensureLinkedAtlasMeeting(workspaceId, meeting, [speakerName]);
      if (noteTag === "action") {
        const actionTitle = `${cleanText.slice(0, 220)}`;
        const existingActions = await db
          .select({ title: atlasActionsTable.title })
          .from(atlasActionsTable)
          .where(and(eq(atlasActionsTable.workspaceId, workspaceId), eq(atlasActionsTable.meetingId, linkedMeetingId)));
        const alreadyLogged = existingActions.some(
          (a) => a.title.trim().toLowerCase() === actionTitle.trim().toLowerCase(),
        );
        if (!alreadyLogged) {
          // Extract named owner if "assigned to <Name>" appears, else default to speaker
          const assignedMatch = cleanText.match(/\bassigned to\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
          const owner = assignedMatch?.[1]?.trim() || speakerName || "Deepak Paranjape";
          await db.insert(atlasActionsTable).values({
            workspaceId,
            meetingId: linkedMeetingId,
            title: actionTitle,
            owner,
            status: "open",
          });
        }
      }
    } catch {
      // Non-fatal
    }
  } else if (cleanText.length >= 12) {
    extractedNote = `Transcript line recorded (${speakerName}${noteTag ? ` · ${noteTag}` : ""}).`;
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
    questionId,
    questionKey,
    coveredPointIds,
    remainingPointsCount,
    voiceConfig,
    triggeredAlert,
    extractedNote,
    screenShareCommand,
  };
}

export async function markMeetingQuestionAnswered(
  workspaceId: string,
  liveMeetingId: string,
  params: {
    questionId?: string;
    questionKey?: string;
    questionText?: string;
    triggerId?: string;
    deliveryChannel?: "voice" | "chat" | "voice_and_chat" | "defer";
    status?: "answered" | "deferred";
    replyPreview?: string;
  },
): Promise<{ ok: boolean; record?: MeetingQuestionRecord }> {
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)))
    .limit(1);
  if (!meeting) return { ok: false };

  const ledger = normalizeQuestionLedger(meeting.answeredQuestions);
  const nowIso = new Date().toISOString();
  const finalStatus: MeetingQuestionRecord["status"] = params.status === "deferred" ? "deferred" : "answered";
  const sig = params.questionText
    ? buildQuestionSignature(params.questionText)
    : params.questionKey
      ? { key: params.questionKey, tokens: params.questionKey.split(" ").filter(Boolean) }
      : { key: "", tokens: [] };

  let matched: MeetingQuestionRecord | undefined =
    (params.questionId ? ledger.find((q) => q.id === params.questionId) : undefined) ||
    (params.triggerId ? ledger.find((q) => q.triggerId === params.triggerId) : undefined) ||
    (sig.key ? findMatchingQuestionInLedger(sig, ledger) : undefined);

  let updatedLedger: MeetingQuestionRecord[];
  let savedRecord: MeetingQuestionRecord;

  if (matched) {
    savedRecord = {
      ...matched,
      status: finalStatus,
      answeredAt: nowIso,
      deliveryChannel: params.deliveryChannel || matched.deliveryChannel || "voice",
      replyPreview: params.replyPreview ? params.replyPreview.slice(0, 280) : matched.replyPreview,
      triggerId: params.triggerId || matched.triggerId || null,
    };
    updatedLedger = ledger.map((q) => (q.id === matched!.id ? savedRecord : q));
  } else {
    savedRecord = {
      id: params.questionId || `q_${crypto.randomUUID().slice(0, 8)}`,
      questionKey: sig.key || String(params.questionText || "question").toLowerCase(),
      speaker: "Meeting Participant",
      questionText: params.questionText || params.questionKey || "Meeting question",
      channel: params.deliveryChannel === "chat" ? "chat" : "voice",
      status: finalStatus,
      askedAt: nowIso,
      answeredAt: nowIso,
      deliveryChannel: params.deliveryChannel || "voice",
      replyPreview: params.replyPreview ? params.replyPreview.slice(0, 280) : null,
      triggerId: params.triggerId || null,
    };
    updatedLedger = [...ledger, savedRecord];
  }

  await db
    .update(atlasLiveMeetingsTable)
    .set({ answeredQuestions: updatedLedger })
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));

  const targetTriggerId = params.triggerId || savedRecord.triggerId;
  if (targetTriggerId) {
    await db
      .update(atlasMeetingTriggersTable)
      .set({ humanAlertStatus: finalStatus === "deferred" ? "notified" : "answered" })
      .where(eq(atlasMeetingTriggersTable.id, targetTriggerId))
      .catch(() => {});
  }

  return { ok: true, record: savedRecord };
}

export async function markMeetingBotIntroduced(
  workspaceId: string,
  liveMeetingId: string,
  params: {
    introText: string;
    deliveryChannel: "voice" | "chat" | "voice_and_chat";
  },
): Promise<{ ok: boolean; botIntroducedAt: string }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!meeting) return { ok: false, botIntroducedAt: nowIso };
  if (meeting.botIntroducedAt) {
    return { ok: true, botIntroducedAt: meeting.botIntroducedAt.toISOString() };
  }

  const [prefRow] = await db
    .select({ signature: atlasTwinPreferencesTable.signature, ownerEmail: atlasTwinPreferencesTable.ownerEmail })
    .from(atlasTwinPreferencesTable)
    .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
    .limit(1);
  const introFirst = extractFirstNameFromOwner(
    prefRow?.signature,
    prefRow?.ownerEmail || meeting.botDisplayName,
  );
  const existingLog: TranscriptLogEntry[] = Array.isArray(meeting.transcriptLog)
    ? (meeting.transcriptLog as TranscriptLogEntry[])
    : [];
  const introEntry: TranscriptLogEntry = {
    timestamp: nowIso,
    speaker: `${introFirst}'s AI Representative`,
    text: params.introText,
    channel: params.deliveryChannel === "chat" ? "chat" : "voice",
    noteTag: null,
  };

  await db
    .update(atlasLiveMeetingsTable)
    .set({
      botIntroducedAt: now,
      transcriptLog: [...existingLog, introEntry].slice(-500),
    })
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));

  return { ok: true, botIntroducedAt: nowIso };
}

export async function getMeetingCompanionSessionState(workspaceId: string, liveMeetingId: string) {
  const [prefRows, meetingRows] = await Promise.all([
    db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
      .limit(1),
    db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)))
      .limit(1),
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

  const answeredQuestions = normalizeQuestionLedger(meeting?.answeredQuestions);
  const sessOwnerEmail =
    prefRows[0]?.ownerEmail ||
    (meeting?.botDisplayName && meeting.botDisplayName.includes("@") ? meeting.botDisplayName : null) ||
    "deepak.paranjape@kentplc.com";
  const sessFirst = extractFirstNameFromOwner(prefRows[0]?.signature, sessOwnerEmail);
  const userPolicy = normalizeMeetingPolicy(prefRows[0]?.meetingInteractionPolicy, {
    ownerName: prefRows[0]?.signature,
    ownerEmail: sessOwnerEmail,
  });
  const introSpokenText = `Hello everyone. This is ${sessFirst}'s AI Representative attending on ${sessFirst}'s behalf to capture meeting notes and assist with any questions directed to ${sessFirst}.`;
  const introChatText = `Hello everyone — ${sessFirst}'s AI Representative is attending on ${sessFirst}'s behalf to capture meeting notes, action items, and assist with any questions directed to ${sessFirst}.`;

  return {
    found: Boolean(meeting),
    meetingTitle: meeting?.meetingTitle || "Live Meeting",
    ownerFirstName: sessFirst,
    ownerEmail: sessOwnerEmail,
    effectiveMode,
    postDisclosure: meeting ? meeting.postDisclosure !== false : true,
    botIntroducedAt: meeting?.botIntroducedAt ? meeting.botIntroducedAt.toISOString() : null,
    introSpokenText,
    introChatText,
    answeredQuestions,
    policy: userPolicy,
  };
}

function escapeHtml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatMomMarkdown(meetingTitle: string, scheduledAt: Date | null, mom: MeetingMomSummary): string {
  const dateLabel = scheduledAt ? new Date(scheduledAt).toLocaleString() : new Date(mom.generatedAt).toLocaleString();
  const lines: string[] = [
    `# Minutes of Meeting & Preliminary Analysis — ${meetingTitle}`,
    `Date: ${dateLabel}`,
    mom.participantsDetected.length > 0 ? `Participants Observed: ${mom.participantsDetected.join(", ")}` : "",
    "",
    "## Preliminary Analysis for Deepak",
    mom.preliminaryAnalysis,
    "",
    "## Executive Summary",
    mom.executiveSummary,
    "",
    "## Key Discussion Points",
    ...(mom.keyDiscussionPoints.length > 0
      ? mom.keyDiscussionPoints.map((p) => `- ${p}`)
      : ["- No major technical discussion points captured."]),
    "",
    "## Decisions Confirmed",
    ...(mom.decisionsMade.length > 0
      ? mom.decisionsMade.map((d) => `- ${d}`)
      : ["- No formal decisions recorded in this session."]),
    "",
    "## Action Items",
    ...(mom.actionItems.length > 0
      ? mom.actionItems.map((a) => `- [${a.owner}] ${a.title}${a.dueHint ? ` (Target: ${a.dueHint})` : ""}`)
      : ["- No explicit action items detected."]),
    "",
    "## Risks, Open Questions & Follow-Ups",
    ...(mom.risksAndFollowUps.length > 0
      ? mom.risksAndFollowUps.map((r) => `- ${r}`)
      : ["- No critical risks or escalations flagged."]),
  ];
  if (mom.botResponsesSummary.length > 0) {
    lines.push("", "## AI Representative Replies & Delivered Points", ...mom.botResponsesSummary.map((b) => `- ${b}`));
  }
  return lines.filter((l) => l !== undefined).join("\n");
}

function formatMomHtmlEmail(
  meetingTitle: string,
  scheduledAt: Date | null,
  mom: MeetingMomSummary,
  transcript: TranscriptLogEntry[],
): string {
  const dateLabel = scheduledAt ? new Date(scheduledAt).toLocaleString() : new Date(mom.generatedAt).toLocaleString();
  const renderList = (items: string[], emptyMsg: string) =>
    items.length > 0
      ? `<ul style="margin:6px 0 0 18px;padding:0;color:#1f2937;line-height:1.55;">${items
          .map((i) => `<li style="margin-bottom:5px;">${escapeHtml(i)}</li>`)
          .join("")}</ul>`
      : `<p style="margin:6px 0 0;color:#6b7280;font-style:italic;font-size:13px;">${escapeHtml(emptyMsg)}</p>`;

  const actionsHtml =
    mom.actionItems.length > 0
      ? `<table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:13px;">
          <thead>
            <tr style="background:#f3efe8;text-align:left;">
              <th style="padding:8px 10px;border:1px solid #e5ddd0;">Action Item</th>
              <th style="padding:8px 10px;border:1px solid #e5ddd0;width:150px;">Owner</th>
              <th style="padding:8px 10px;border:1px solid #e5ddd0;width:120px;">Target / Due</th>
            </tr>
          </thead>
          <tbody>
            ${mom.actionItems
              .map(
                (a) => `<tr>
                  <td style="padding:8px 10px;border:1px solid #e5ddd0;color:#111827;">${escapeHtml(a.title)}</td>
                  <td style="padding:8px 10px;border:1px solid #e5ddd0;color:#374151;font-weight:600;">${escapeHtml(a.owner)}</td>
                  <td style="padding:8px 10px;border:1px solid #e5ddd0;color:#6b7280;">${escapeHtml(a.dueHint || "TBD")}</td>
                </tr>`,
              )
              .join("")}
          </tbody>
        </table>`
      : `<p style="margin:6px 0 0;color:#6b7280;font-style:italic;font-size:13px;">No explicit action items detected.</p>`;

  const transcriptExcerpt = transcript.slice(-15);
  const transcriptHtml =
    transcriptExcerpt.length > 0
      ? `<div style="margin-top:20px;padding-top:14px;border-top:1px solid #e5ddd0;">
          <h3 style="margin:0 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:0.06em;color:#6b7280;">Captured Transcript Excerpt (${transcript.length} total line${transcript.length === 1 ? "" : "s"})</h3>
          <div style="background:#faf8f5;border:1px solid #ece5da;border-radius:6px;padding:10px 12px;font-size:12px;color:#374151;line-height:1.5;">
            ${transcriptExcerpt
              .map(
                (t) =>
                  `<div style="margin-bottom:5px;"><strong>${escapeHtml(t.speaker)}</strong> <span style="color:#9ca3af;">[${escapeHtml(t.channel)}]</span>: ${escapeHtml(t.text)}</div>`,
              )
              .join("")}
          </div>
        </div>`
      : "";

  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:20px;background:#f5f1e9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1f2937;">
  <div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #e5ddd0;border-radius:10px;overflow:hidden;">
    <div style="background:#292538;color:#ffffff;padding:20px 24px;">
      <div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#e4af7d;font-weight:700;">Project Atlas · Post-Meeting Executive Briefing</div>
      <h1 style="margin:6px 0 4px;font-size:20px;font-weight:700;color:#ffffff;">${escapeHtml(meetingTitle)}</h1>
      <div style="font-size:12px;color:#d1d5db;">${escapeHtml(dateLabel)}${mom.participantsDetected.length > 0 ? ` &nbsp;•&nbsp; Participants: ${escapeHtml(mom.participantsDetected.join(", "))}` : ""}</div>
    </div>

    <div style="padding:22px 24px;">
      <div style="background:#fff7ed;border-left:4px solid #c65131;border-radius:6px;padding:14px 16px;margin-bottom:20px;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#9a3412;margin-bottom:6px;">Preliminary Engineering &amp; Executive Analysis for Deepak</div>
        <div style="font-size:14px;line-height:1.6;color:#431407;white-space:pre-line;">${escapeHtml(mom.preliminaryAnalysis)}</div>
      </div>

      <h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">Executive Summary</h2>
      <p style="margin:6px 0 18px;font-size:14px;line-height:1.6;color:#374151;">${escapeHtml(mom.executiveSummary)}</p>

      <h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">Key Discussion Points</h2>
      <div style="margin-bottom:18px;font-size:14px;">${renderList(mom.keyDiscussionPoints, "No key technical points recorded.")}</div>

      <h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">Decisions Confirmed</h2>
      <div style="margin-bottom:18px;font-size:14px;">${renderList(mom.decisionsMade, "No formal decisions confirmed during this call.")}</div>

      <h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">Action Items</h2>
      <div style="margin-bottom:18px;">${actionsHtml}</div>

      <h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">Risks, Open Questions &amp; Escalations</h2>
      <div style="margin-bottom:18px;font-size:14px;">${renderList(mom.risksAndFollowUps, "No critical risks or escalations flagged.")}</div>

      ${
        mom.botResponsesSummary.length > 0
          ? `<h2 style="margin:0 0 6px;font-size:15px;color:#111827;border-bottom:1px solid #eee7dc;padding-bottom:4px;">What Your AI Representative Replied / Covered</h2>
             <div style="margin-bottom:18px;font-size:13px;">${renderList(mom.botResponsesSummary, "")}</div>`
          : ""
      }

      ${transcriptHtml}
    </div>

    <div style="background:#faf8f5;border-top:1px solid #ece5da;padding:12px 24px;font-size:11px;color:#6b7280;">
      Generated automatically by <strong>Project Atlas AI Representative</strong> • Saved to Meetings (Layer 7) &amp; Change Control / MOM Register (Layer 10).
    </div>
  </div>
</body>
</html>`;
}

export async function generateAndEmailMeetingBriefing(
  workspaceId: string,
  liveMeetingId: string,
  options: {
    recipientEmail?: string;
    sendEmail?: boolean;
    forceRegenerate?: boolean;
  } = {},
): Promise<{
  success: boolean;
  mom?: MeetingMomSummary;
  emailed?: boolean;
  emailDeliveryMethod?: string;
  emailError?: string;
  error?: string;
}> {
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!meeting) {
    return { success: false, error: "Live meeting session not found." };
  }

  const [prefRows, triggers] = await Promise.all([
    db
      .select({ ownerEmail: atlasTwinPreferencesTable.ownerEmail })
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
      .limit(1),
    db
      .select()
      .from(atlasMeetingTriggersTable)
      .where(
        and(
          eq(atlasMeetingTriggersTable.liveMeetingId, liveMeetingId),
          eq(atlasMeetingTriggersTable.workspaceId, workspaceId),
        ),
      )
      .orderBy(desc(atlasMeetingTriggersTable.createdAt)),
  ]);

  const ownerEmail =
    options.recipientEmail?.trim() ||
    (meeting.botDisplayName && meeting.botDisplayName.includes("@") ? meeting.botDisplayName : "") ||
    prefRows[0]?.ownerEmail ||
    "deepak.paranjape@kentplc.com";

  const transcript: TranscriptLogEntry[] = Array.isArray(meeting.transcriptLog)
    ? (meeting.transcriptLog as TranscriptLogEntry[])
    : [];
  const talkingPoints = normalizeTalkingPoints(meeting.meetingTalkingPoints);

  // Merge speakers from both rolling transcript & triggers
  const participantSet = new Set<string>();
  for (const t of transcript) {
    if (t.speaker && t.speaker.trim()) participantSet.add(t.speaker.trim());
  }
  for (const tr of triggers) {
    if (tr.speakerName && tr.speakerName.trim()) participantSet.add(tr.speakerName.trim());
  }
  const participantsDetected = Array.from(participantSet).slice(0, 25);

  const botResponsesSummary = triggers.map(
    (tr) =>
      `[${tr.outputMode.toUpperCase()} · ${tr.humanAlertStatus === "auto_delivered" ? "Delivered" : "Escalated"}] Q (${tr.speakerName || "Speaker"}): "${tr.questionAsked.slice(0, 120)}" → "${tr.twinProposedResponse.slice(0, 180)}"`,
  );

  // Build deterministic baseline MOM so we always have reliable output even without LLM
  const actionEntries = transcript.filter((t) => t.noteTag === "action");
  const decisionEntries = transcript.filter((t) => t.noteTag === "decision");
  const riskEntries = transcript.filter((t) => t.noteTag === "risk");
  const technicalEntries = transcript.filter((t) => t.noteTag === "technical");

  let executiveSummary =
    transcript.length > 0 || triggers.length > 0
      ? `Attended "${meeting.meetingTitle}" (${transcript.length} transcript line(s) captured, ${triggers.length} direct trigger(s) processed). ${
          technicalEntries.length > 0
            ? `Discussion focused on engineering topics including: ${technicalEntries[0].text.slice(0, 160)}.`
            : transcript[0]
              ? `Key discussion opened with ${transcript[0].speaker}: "${transcript[0].text.slice(0, 160)}".`
              : ""
        }`
      : `Session "${meeting.meetingTitle}" was monitored by Atlas AI Representative with no spoken transcript or chat prompts recorded.`;

  let preliminaryAnalysis =
    transcript.length > 0 || triggers.length > 0
      ? [
          `1. Immediate Takeaways: ${triggers.length} direct question(s) addressed to Deepak (${triggers.filter((t) => t.humanAlertStatus !== "auto_delivered").length} escalated to your Executive Inbox for human sign-off).`,
          riskEntries.length > 0
            ? `2. Watch-Outs & Risks: ${riskEntries.length} risk/change-control flag(s) surfaced — verify design basis, code compliance, and commercial/schedule impact before formal commitment.`
            : `2. Technical Alignment: No unmitigated blockers or unauthorized commercial commitments were made during the call.`,
          actionEntries.length > 0
            ? `3. Recommended Next Step: Review the ${actionEntries.length} captured action item(s) below and confirm target dates with the responsible leads.`
            : `3. Recommended Next Step: Review the discussion notes and confirm if any follow-up email or technical clarification is needed.`,
        ].join("\n")
      : `No spoken captions or chat prompts were detected in this session. Verify that Live Captions are enabled in Teams if the meeting had active voice discussion.`;

  let keyDiscussionPoints: string[] = [
    ...technicalEntries.map((t) => `${t.speaker}: ${t.text}`),
    ...transcript
      .filter((t) => !t.noteTag && t.text.length >= 25)
      .slice(0, 5)
      .map((t) => `${t.speaker}: ${t.text}`),
  ].slice(0, 8);

  let decisionsMade: string[] = decisionEntries.map((d) => `${d.speaker}: ${d.text}`).slice(0, 6);

  let actionItems: Array<{ title: string; owner: string; dueHint?: string | null }> = actionEntries.map((a) => {
    const assignedMatch = a.text.match(/\bassigned to\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
    const dueMatch = a.text.match(/\bby\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|end of week|eow|next week|\d{1,2}\s+[a-z]+)/i);
    return {
      title: a.text.slice(0, 220),
      owner: assignedMatch?.[1]?.trim() || a.speaker || "Deepak Paranjape",
      dueHint: dueMatch?.[1] ? dueMatch[1] : null,
    };
  });

  let risksAndFollowUps: string[] = [
    ...riskEntries.map((r) => `${r.speaker}: ${r.text}`),
    ...triggers
      .filter((tr) => tr.humanAlertStatus !== "auto_delivered")
      .map((tr) => `Escalated for Deepak's review (${tr.speakerName || "Speaker"}): "${tr.questionAsked.slice(0, 150)}"`),
  ].slice(0, 8);

  // Use configured LLM (DeepSeek / OpenAI / Gemini / Ollama) for rich executive MOM + Preliminary Engineering Analysis
  const llm = getLLMConfig();
  if (llm.isConfigured && llm.client && (transcript.length > 0 || triggers.length > 0)) {
    try {
      const transcriptBlock = transcript
        .slice(-120)
        .map((t) => `[${t.channel}] ${t.speaker}: ${t.text}`)
        .join("\n");
      const triggersBlock = triggers
        .slice(0, 20)
        .map(
          (tr) =>
            `- Speaker: ${tr.speakerName || "Unknown"} | Asked: "${tr.questionAsked}" | Bot (${tr.outputMode}, ${tr.humanAlertStatus}): "${tr.twinProposedResponse}"`,
        )
        .join("\n");
      const talkingPtsBlock =
        talkingPoints.length > 0
          ? talkingPoints.map((p, i) => `${i + 1}. [${p.status.toUpperCase()}] ${p.text}`).join("\n")
          : "";

      const llmRes = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 1200,
        temperature: 0.25,
        messages: [
          {
            role: "system",
            content: `You are Project Atlas, Senior Piping Engineering SME Digital Twin briefing Deepak Paranjape right after a Microsoft Teams meeting.
Analyze the captured meeting transcript and bot interactions and return ONLY valid JSON with this exact shape:
{
  "executiveSummary": "2-4 concise sentences summarizing what was discussed and achieved.",
  "preliminaryAnalysis": "3-5 sharp sentences of preliminary engineering & project analysis written directly to Deepak: highlight technical implications (piping/materials/stress/codes/revisions), commercial or schedule risks, any open gaps, and concrete next steps Deepak should take.",
  "keyDiscussionPoints": ["Concise bullet 1", "..."],
  "decisionsMade": ["Confirmed decision 1", "..."],
  "actionItems": [{"title": "Clear action description", "owner": "Person responsible", "dueHint": "Day/date or null"}],
  "risksAndFollowUps": ["Risk, escalation, or unresolved question 1", "..."]
}
Rules:
- Stay strictly grounded in what was actually said in the transcript/triggers. Do NOT invent facts, costs, or specs.
- Keep bullets crisp, technical, and executive-ready. Return raw JSON only (no markdown code fences).`,
          },
          {
            role: "user",
            content: [
              `Meeting Title: ${meeting.meetingTitle}`,
              meeting.meetingScriptNotes ? `Deepak's Pre-Meeting Brief: ${meeting.meetingScriptNotes}` : "",
              talkingPtsBlock ? `Prepared Talking Points:\n${talkingPtsBlock}` : "",
              transcriptBlock ? `Captured Meeting Transcript:\n${transcriptBlock}` : "",
              triggersBlock ? `Bot Triggers & Replies:\n${triggersBlock}` : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
      });

      const rawJson = (llmRes.choices[0]?.message?.content || "")
        .trim()
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```$/i, "")
        .trim();
      const parsed = JSON.parse(rawJson);
      if (typeof parsed.executiveSummary === "string" && parsed.executiveSummary.trim()) {
        executiveSummary = parsed.executiveSummary.trim();
      }
      if (typeof parsed.preliminaryAnalysis === "string" && parsed.preliminaryAnalysis.trim()) {
        preliminaryAnalysis = parsed.preliminaryAnalysis.trim();
      }
      if (Array.isArray(parsed.keyDiscussionPoints) && parsed.keyDiscussionPoints.length > 0) {
        keyDiscussionPoints = parsed.keyDiscussionPoints.map(String).filter(Boolean).slice(0, 10);
      }
      if (Array.isArray(parsed.decisionsMade)) {
        decisionsMade = parsed.decisionsMade.map(String).filter(Boolean).slice(0, 8);
      }
      if (Array.isArray(parsed.actionItems)) {
        actionItems = parsed.actionItems
          .filter((a: any) => a && typeof a.title === "string" && a.title.trim())
          .map((a: any) => ({
            title: String(a.title).trim().slice(0, 240),
            owner: String(a.owner || "Deepak Paranjape").trim(),
            dueHint: a.dueHint ? String(a.dueHint).trim() : null,
          }))
          .slice(0, 12);
      }
      if (Array.isArray(parsed.risksAndFollowUps)) {
        risksAndFollowUps = parsed.risksAndFollowUps.map(String).filter(Boolean).slice(0, 8);
      }
    } catch {
      // Fallback deterministic MOM already prepared above
    }
  }

  const nowIso = new Date().toISOString();
  const mom: MeetingMomSummary = {
    executiveSummary,
    preliminaryAnalysis,
    keyDiscussionPoints,
    decisionsMade,
    actionItems,
    risksAndFollowUps,
    participantsDetected,
    botResponsesSummary,
    linkedMeetingId: null,
    generatedAt: nowIso,
    emailedTo: null,
    emailedAt: null,
    emailDeliveryMethod: "not_sent",
    emailDeliveryError: null,
  };

  // Persist into atlas_meetings (Layer 7 — Meetings page) + atlas_actions
  try {
    const linkedMeetingId = await ensureLinkedAtlasMeeting(workspaceId, meeting, participantsDetected);
    mom.linkedMeetingId = linkedMeetingId;
    const formattedNotes = formatMomMarkdown(meeting.meetingTitle, meeting.scheduledAt, mom);
    await db
      .update(atlasMeetingsTable)
      .set({
        notes: formattedNotes,
        participants: Array.from(new Set(["Deepak Paranjape", ...participantsDetected])).slice(0, 30),
      })
      .where(eq(atlasMeetingsTable.id, linkedMeetingId));

    const existingActions = await db
      .select({ title: atlasActionsTable.title })
      .from(atlasActionsTable)
      .where(and(eq(atlasActionsTable.workspaceId, workspaceId), eq(atlasActionsTable.meetingId, linkedMeetingId)));
    const existingActionSet = new Set(existingActions.map((a) => a.title.trim().toLowerCase()));

    for (const act of actionItems) {
      const norm = act.title.trim().toLowerCase();
      if (!norm || existingActionSet.has(norm)) continue;
      existingActionSet.add(norm);
      await db.insert(atlasActionsTable).values({
        workspaceId,
        meetingId: linkedMeetingId,
        title: act.title,
        owner: act.owner || "Deepak Paranjape",
        status: "open",
      });
    }
  } catch {
    // Non-fatal
  }

  // Also index as a Layer 10 MOM record in atlas_change_control when discussion occurred
  if (transcript.length > 0 || triggers.length > 0) {
    try {
      const refNumber = `MOM-LIVE-${meeting.id.slice(0, 8).toUpperCase()}`;
      const existingCc = await db
        .select({ id: atlasChangeControlTable.id })
        .from(atlasChangeControlTable)
        .where(
          and(
            eq(atlasChangeControlTable.workspaceId, workspaceId),
            eq(atlasChangeControlTable.refNumber, refNumber),
          ),
        )
        .limit(1);

      const momSummaryText = `${executiveSummary}\n\nPreliminary Analysis: ${preliminaryAnalysis}`.slice(0, 2000);
      if (existingCc[0]) {
        await db
          .update(atlasChangeControlTable)
          .set({
            summary: momSummaryText,
            impactScope: risksAndFollowUps.join(" | ").slice(0, 600) || null,
            updatedAt: new Date(),
          })
          .where(eq(atlasChangeControlTable.id, existingCc[0].id));
      } else {
        await db.insert(atlasChangeControlTable).values({
          workspaceId,
          recordType: "MOM",
          refNumber,
          title: `Live MOM: ${meeting.meetingTitle}`.slice(0, 180),
          revision: "Rev 0",
          status: "open",
          discipline: "Piping Engineering",
          summary: momSummaryText,
          impactScope: risksAndFollowUps.join(" | ").slice(0, 600) || null,
          costScheduleImpact: risksAndFollowUps.some((r) => /cost|vo|variation|delay|schedule/i.test(r))
            ? "both"
            : "none",
          actionOwner: actionItems[0]?.owner || "Deepak Paranjape",
          autoExtracted: true,
        });
      }
    } catch {
      // Non-fatal
    }
  }

  // Optionally send the MOM + Preliminary Analysis email directly to Deepak
  let emailed = false;
  if (options.sendEmail !== false) {
    const dateTag = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const emailSubject = `[Atlas MOM & Preliminary Analysis] ${meeting.meetingTitle} (${dateTag})`;
    const bodyText = formatMomMarkdown(meeting.meetingTitle, meeting.scheduledAt, mom);
    const bodyHtml = formatMomHtmlEmail(meeting.meetingTitle, meeting.scheduledAt, mom, transcript);

    let sendRes: { success: boolean; error?: string } = { success: false, error: "No email provider available." };
    let method: MeetingMomSummary["emailDeliveryMethod"] = "failed";

    if (process.platform === "win32") {
      sendRes = await sendOutlookDesktopEmail({
        toEmail: ownerEmail,
        subject: emailSubject,
        bodyText,
        bodyHtml,
        accountEmail: ownerEmail,
      });
      if (sendRes.success) {
        method = "outlook_desktop";
      }
    }

    if (!sendRes.success) {
      const graphRes = await sendOutlookEmailViaGraph({
        workspaceId,
        toEmail: ownerEmail,
        subject: emailSubject,
        bodyText,
        bodyHtml,
      });
      if (graphRes.success) {
        sendRes = graphRes;
        method = "ms_graph";
      } else if (!sendRes.error) {
        sendRes = graphRes;
      }
    }

    if (sendRes.success) {
      emailed = true;
      mom.emailedTo = ownerEmail;
      mom.emailedAt = new Date().toISOString();
      mom.emailDeliveryMethod = method;
      mom.emailDeliveryError = null;
    } else {
      mom.emailDeliveryMethod = "failed";
      mom.emailDeliveryError = sendRes.error || "Could not send email via Outlook or MS Graph.";
    }
  }

  await db
    .update(atlasLiveMeetingsTable)
    .set({
      meetingMomSummary: mom,
      ...(emailed ? { momEmailedAt: new Date() } : {}),
    })
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)));

  return {
    success: true,
    mom,
    emailed,
    emailDeliveryMethod: mom.emailDeliveryMethod || undefined,
    emailError: mom.emailDeliveryError || undefined,
  };
}

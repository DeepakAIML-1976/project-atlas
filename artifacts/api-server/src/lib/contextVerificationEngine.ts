import { eq, or, and, desc, inArray, sql } from "drizzle-orm";
import {
  db,
  atlasKnowledgeUnitsTable,
  atlasEmailDraftsTable,
  atlasSentEmailsTable,
  atlasChatDraftsTable,
  atlasMeetingTriggersTable,
  atlasMeetingsTable,
  atlasMeetingContributionsTable,
  atlasLiveMeetingsTable,
  atlasSourcesTable,
  atlasActionsTable,
  atlasDecisionsTable,
  atlasDelegationRulesTable,
  atlasTwinPreferencesTable,
  atlasChangeControlTable,
} from "@workspace/db";
import { getLLMConfig } from "./atlasLLM.js";
import { logger } from "./logger.js";
import { dispatchCalendarMeetingInvite } from "./integrations/msGraph.js";
import { scoreKnowledgeUnitSearch } from "./knowledgeHubEngine.js";

/**
 * Increments usage_count and updates last_used_at / last_used_channel for heuristics
 * actually matched and injected into a twin response.
 */
export async function recordKnowledgeUnitsUsage(unitIds: string[], channel: string): Promise<void> {
  const uniqueIds = Array.from(new Set(unitIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;
  try {
    await db
      .update(atlasKnowledgeUnitsTable)
      .set({
        usageCount: sql`COALESCE(${atlasKnowledgeUnitsTable.usageCount}, 0) + 1`,
        lastUsedAt: new Date(),
        lastUsedChannel: channel,
      })
      .where(inArray(atlasKnowledgeUnitsTable.id, uniqueIds));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Failed to record knowledge unit usage analytics");
  }
}

export interface VerificationQuery {
  workspaceId: string;
  senderName: string;
  senderEmail?: string;
  ownerEmail?: string;
  subject?: string;
  messageText: string;
  channel: "teams_dm" | "teams_chat" | "teams_call" | "meeting" | "email";
  chatId?: string;
  excludeDraftId?: string;
  referenceDate?: Date | null;
  threadHistory?: Array<{ sender: string; text: string }>;
}

export interface VerificationResult {
  replyText: string;
  category: "personal" | "project_clarification_needed" | "project_status" | "technical_engineering" | "meeting_scheduling";
  projectIdentified?: string;
  isLLMFallback?: boolean;
  evidencePillars: {
    emailsChecked: number;
    chatsChecked: number;
    knowledgeBankChecked: number;
    heuristicsChecked: number;
  };
  hierarchyEvidence?: HierarchyEvidence;
  matchedContextSummary: string;
}

export interface HierarchyQueryOptions {
  subject?: string;
  excludeDraftId?: string;
  referenceDate?: Date | string | null;
  chatId?: string;
}

export interface HierarchyEvidence {
  tier1Emails: Array<{
    id: string;
    subject: string;
    sender: string;
    body: string;
    createdAt?: Date | null;
    isSameThread?: boolean;
    temporalRelation?: "subsequent_reply" | "earlier_or_concurrent";
    approvedReply?: string | null;
  }>;
  tier2SentEmails: Array<{
    id: string;
    subject: string;
    recipient: string;
    body: string;
    sentAt?: Date | null;
    isSameThread?: boolean;
    temporalRelation?: "subsequent_reply" | "earlier_or_concurrent";
  }>;
  tier2Teams: Array<{
    id: string;
    sender: string;
    message: string;
    date: Date;
    chatId?: string;
    temporalRelation?: "subsequent_reply" | "earlier_or_concurrent";
  }>;
  tier3Zoom: Array<{
    id: string;
    sender: string;
    message: string;
    date: Date;
    temporalRelation?: "subsequent_reply" | "earlier_or_concurrent";
  }>;
  tier4Heuristics: Array<{
    id: string;
    domain?: string;
    topic: string;
    heuristic: string;
    priority?: string;
    exception?: string | null;
  }>;
  matchedHeuristicsCount?: number;
  tier5Sources: Array<{
    id: string;
    title: string;
    kind: string;
    snippet: string;
    sourceDate?: Date | null;
  }>;
  tier6Meetings: Array<{
    id: string;
    title: string;
    scheduledAt: Date | null;
    location: string | null;
    details?: string;
  }>;
  tier7Decisions: Array<{
    id: string;
    title: string;
    domain?: string;
    context?: string;
    recommendation: string;
    tradeOffs?: string | null;
    status: string;
    createdAt?: Date | null;
  }>;
  tier8DelegationRules: Array<{
    id: string;
    domain: string;
    category: string;
    maxRiskLevel: string;
    requiresApproval: boolean;
  }>;
  tier9ChangeControl?: Array<{
    id: string;
    recordType: string;
    refNumber: string;
    title: string;
    revision: string;
    status: string;
    projectCode?: string | null;
    linkedTags: string[];
    summary: string;
    costScheduleImpact: string;
    actionOwner?: string | null;
    attachmentName?: string | null;
  }>;
  totalContentMatches?: number;
}

const STOP_WORDS = new Set([
  // Common English stop words
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one",
  "our", "out", "day", "get", "has", "him", "his", "how", "its", "may", "new", "now", "old",
  "see", "two", "way", "who", "did", "let", "put", "say", "she", "too", "use", "with", "that",
  "this", "from", "have", "will", "your", "they", "been", "were", "said", "each", "which",
  "their", "time", "about", "would", "there", "could", "other", "into", "more", "some", "what",
  "when", "make", "like", "just", "over", "such", "take", "than", "them", "well", "only",
  "come", "made", "after", "back", "also", "many", "where", "most", "should", "through",
  "before", "between", "under", "while", "during", "without", "again", "further", "then",
  "once", "here", "both", "very", "same", "being", "does", "doing", "until", "because",
  "against", "those", "these", "shall", "must", "need", "needs", "needed", "want", "know",
  "think", "look", "looking", "going", "give", "given", "keep", "kept", "part", "used",
  "using", "within", "along", "across", "around", "whether", "however", "therefore", "thus",
  // Email / chat boilerplate & signature noise
  "dear", "hello", "hey", "hi", "good", "morning", "afternoon", "evening", "regards", "best",
  "kind", "warm", "sincerely", "thanks", "thank", "please", "kindly", "find", "attached",
  "attachment", "attachments", "below", "above", "email", "emails", "mail", "message",
  "messages", "sent", "from", "subject", "date", "mailto", "http", "https", "www", "com",
  "org", "net", "kent", "kentplc", "kentech", "deepak", "paranjape", "sunil", "hiremath",
  "engineer", "engineering", "senior", "specialist", "lead", "group", "dmcc", "plc",
  "confidential", "confidentiality", "disclaimer", "intended", "recipient", "recipients",
  "notify", "sender", "delete", "immediately", "virus", "outlook", "teams", "microsoft",
  "zoom", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "june", "july", "august", "september", "october",
  "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept",
  "oct", "nov", "dec", "yesterday", "today", "tomorrow", "week", "month", "year", "team",
  "colleague", "replied", "reply", "forward", "forwarded", "external", "caution", "note",
  "update", "shared", "share", "sharing", "discuss", "discussion", "following", "per", "via",
]);

const DOMAIN_TWO_CHAR_CODES = new Set([
  "rx", "ab", "cv", "hv", "fv", "pv", "tv", "lv", "psv", "prv", "bdv", "sdv", "esd",
  "ga", "mr", "po", "wo", "tq", "nc", "ss", "cs", "lt", "hp", "lp", "mp",
]);

/**
 * Strips RE:, FW:, Fwd:, [EXTERNAL], [EXT], etc. repeatedly to isolate the canonical thread subject.
 */
export function normalizeEmailSubject(subject?: string | null): string {
  if (!subject) return "";
  let s = subject.trim();
  const prefixPattern =
    /^(?:\s*(?:re|fw|fwd|aw|wg|sv|vs)\s*(?:\[\d+\])?\s*:\s*|\s*\[(?:external|ext|caution|warning|important|urgent|spam)[^\]]*\]\s*)+/i;
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(prefixPattern, "").trim();
  }
  return s.replace(/\s+/g, " ").toLowerCase();
}

function tokenizeSubjectMeaningful(normSubject: string): string[] {
  if (!normSubject) return [];
  return normSubject
    .split(/[^a-z0-9.#%-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((t) => {
      if (!t) return false;
      if (STOP_WORDS.has(t)) return false;
      if (DOMAIN_TWO_CHAR_CODES.has(t)) return true;
      return t.length >= 3;
    });
}

/**
 * Determines whether two subjects belong to the exact same email thread or topic chain,
 * irrespective of RE:/FW: prefixes or minor subject suffix additions.
 */
export function isSameThreadSubject(subjectA?: string | null, subjectB?: string | null): boolean {
  const normA = normalizeEmailSubject(subjectA);
  const normB = normalizeEmailSubject(subjectB);
  if (!normA || !normB || normA.length < 4 || normB.length < 4) return false;

  if (normA === normB) return true;

  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  if (shorter.length >= 10 && longer.includes(shorter)) {
    return true;
  }

  const tokensA = Array.from(new Set(tokenizeSubjectMeaningful(normA)));
  const tokensB = Array.from(new Set(tokenizeSubjectMeaningful(normB)));
  if (tokensA.length >= 2 && tokensB.length >= 2) {
    const setB = new Set(tokensB);
    const shared = tokensA.filter((t) => setB.has(t)).length;
    const minLen = Math.min(tokensA.length, tokensB.length);
    if (minLen >= 3 && shared / minLen >= 0.75) return true;
    if (minLen === 2 && shared === 2 && tokensA.length <= 3 && tokensB.length <= 3) return true;
  }

  return false;
}

export interface TopicSignals {
  rawSubject: string;
  normalizedSubject: string;
  identifiers: string[];
  subjectKeywords: string[];
  subjectPhrases: string[];
  bodyKeywords: string[];
  allSearchTerms: string[];
}

function isCalendarYearOrNoiseNumber(token: string): boolean {
  if (/^202\d$/.test(token) || /^19\d\d$/.test(token)) return true;
  if (/^\d{1,2}:\d{2}$/.test(token)) return true;
  if (/^0+$/.test(token)) return true;
  return false;
}

/**
 * Extracts rich, stop-word-free topic & engineering signals from subject + body.
 */
export function extractTopicSignals(subject: string, bodyText: string): TopicSignals {
  const normalizedSubject = normalizeEmailSubject(subject);
  const combinedRaw = `${subject || ""} ${bodyText || ""}`;
  const lowerCombined = combinedRaw.toLowerCase();

  // 1. High-value engineering identifiers: project numbers (4-6 digits), equipment/line/valve tags, code standards (B31.3, B16.5, MR0175, BOP-2X, 30%MR, RFI-04, etc.)
  const identifierSet = new Set<string>();
  const codeMatches = lowerCombined.match(/\b(?:[a-z]{1,6}[-_]\d{1,6}[a-z0-9\-_]*|\d{1,4}%\s*mr|b31\.\d+|b16\.\d+|api\s*\d{3,4}|mr0175|s\d{4,5}|\d{4,6})\b/gi) || [];
  for (const m of codeMatches) {
    const cleaned = m.toLowerCase().replace(/\s+/g, " ").trim();
    if (cleaned.length >= 3 && !isCalendarYearOrNoiseNumber(cleaned)) {
      identifierSet.add(cleaned);
    }
  }

  // 2. Subject keywords & 2-word technical bigrams
  const subjectTokens = tokenizeSubjectMeaningful(normalizedSubject);
  const subjectKeywords = Array.from(new Set(subjectTokens));

  const subjectPhrases: string[] = [];
  for (let i = 0; i < subjectTokens.length - 1; i++) {
    const phrase = `${subjectTokens[i]} ${subjectTokens[i + 1]}`;
    if (phrase.length >= 7) {
      subjectPhrases.push(phrase);
    }
  }

  // 3. Body topic keywords (strip quoted header lines & signatures noise, deduplicate)
  const lowerBody = (bodyText || "").toLowerCase();
  const rawBodyTokens = lowerBody
    .split(/[^a-z0-9.#%-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((t) => {
      if (!t) return false;
      if (STOP_WORDS.has(t)) return false;
      if (isCalendarYearOrNoiseNumber(t)) return false;
      if (/^\d{1,2}$/.test(t)) return false;
      if (DOMAIN_TWO_CHAR_CODES.has(t)) return true;
      return t.length >= 3;
    });

  const subjectKwSet = new Set(subjectKeywords);
  const bodyKeywords: string[] = [];
  const seenBody = new Set<string>();
  for (const tok of rawBodyTokens) {
    if (seenBody.has(tok) || subjectKwSet.has(tok) || identifierSet.has(tok)) continue;
    seenBody.add(tok);
    bodyKeywords.push(tok);
    if (bodyKeywords.length >= 60) break;
  }

  const identifiers = Array.from(identifierSet);
  const allSearchTerms = Array.from(new Set([...identifiers, ...subjectPhrases, ...subjectKeywords, ...bodyKeywords]));

  return {
    rawSubject: subject || "",
    normalizedSubject,
    identifiers,
    subjectKeywords,
    subjectPhrases: Array.from(new Set(subjectPhrases)),
    bodyKeywords,
    allSearchTerms,
  };
}

function containsTokenOrPhrase(haystack: string, term: string): boolean {
  if (!haystack || !term) return false;
  if (term.includes(" ") || /[^a-z0-9]/.test(term)) {
    return haystack.includes(term);
  }
  // Word-boundary or prefix match (so "valve" matches "valves", "isolate" matches "isolation" via stem or exact word)
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (term.length <= 3) {
    return new RegExp(`\\b${escaped}\\b`, "i").test(haystack);
  }
  return new RegExp(`\\b${escaped}`, "i").test(haystack);
}

export interface RelevanceScore {
  score: number;
  isSameThread: boolean;
  isRelevant: boolean;
}

/**
 * Scores any workspace record (email, sent item, chat, heuristic, source, meeting, decision)
 * against the extracted topic/subject signals, completely independent of date or time.
 */
export function scoreRecordRelevance(
  titleOrSubject: string,
  contentText: string,
  signals: TopicSignals,
): RelevanceScore {
  const lowerTitle = (titleOrSubject || "").toLowerCase();
  const lowerContent = (contentText || "").toLowerCase();

  const isSameThread =
    signals.normalizedSubject.length >= 4 &&
    titleOrSubject.trim().length >= 4 &&
    isSameThreadSubject(titleOrSubject, signals.rawSubject || signals.normalizedSubject);

  let score = isSameThread ? 200 : 0;
  let idHits = 0;
  let phraseHits = 0;
  let subjHitsInTitle = 0;
  let subjHitsInBody = 0;
  let bodyHitsInTitle = 0;
  let bodyHitsInBody = 0;

  for (const idTerm of signals.identifiers) {
    if (containsTokenOrPhrase(lowerTitle, idTerm)) {
      score += 15;
      idHits++;
    } else if (containsTokenOrPhrase(lowerContent, idTerm)) {
      score += 10;
      idHits++;
    }
  }

  for (const phrase of signals.subjectPhrases) {
    if (lowerTitle.includes(phrase)) {
      score += 14;
      phraseHits++;
    } else if (lowerContent.includes(phrase)) {
      score += 9;
      phraseHits++;
    }
  }

  for (const kw of signals.subjectKeywords) {
    if (containsTokenOrPhrase(lowerTitle, kw)) {
      score += 6;
      subjHitsInTitle++;
    } else if (containsTokenOrPhrase(lowerContent, kw)) {
      score += 3;
      subjHitsInBody++;
    }
  }

  for (const kw of signals.bodyKeywords) {
    if (containsTokenOrPhrase(lowerTitle, kw)) {
      score += 3;
      bodyHitsInTitle++;
    } else if (containsTokenOrPhrase(lowerContent, kw)) {
      score += 1;
      bodyHitsInBody++;
    }
  }

  const isRelevant =
    isSameThread ||
    idHits >= 1 ||
    phraseHits >= 1 ||
    subjHitsInTitle >= 1 ||
    subjHitsInBody >= 2 ||
    bodyHitsInTitle >= 1 ||
    bodyHitsInBody >= 2 ||
    score >= 5;

  return { score, isSameThread, isRelevant };
}

/**
 * Extracts high-signal passages from a document or email body so matched sections deep inside
 * a long document or email chain are preserved rather than blindly truncated at 300 chars.
 */
export function extractContextualExcerpt(fullText: string, signals: TopicSignals, maxLen = 1200): string {
  const cleaned = (fullText || "").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;

  const lower = cleaned.toLowerCase();
  const priorityTerms = [...signals.identifiers, ...signals.subjectPhrases, ...signals.subjectKeywords, ...signals.bodyKeywords.slice(0, 15)];

  // Always preserve the top of the message (where the newest email reply text lives!)
  const headBudget = Math.min(Math.floor(maxLen * 0.55), 750);
  const head = cleaned.slice(0, headBudget);

  // Search for best match beyond headBudget
  let bestIdx = -1;
  for (const term of priorityTerms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase(), headBudget - 50);
    if (idx !== -1) {
      bestIdx = idx;
      break;
    }
  }

  if (bestIdx === -1) {
    return cleaned.slice(0, maxLen) + (cleaned.length > maxLen ? " ..." : "");
  }

  const tailBudget = maxLen - headBudget - 10;
  const winStart = Math.max(headBudget, bestIdx - Math.floor(tailBudget * 0.3));
  const winEnd = Math.min(cleaned.length, winStart + tailBudget);
  return `${head} ... ${cleaned.slice(winStart, winEnd)}${winEnd < cleaned.length ? " ..." : ""}`;
}

function resolveTemporalRelation(
  itemDate?: Date | string | null,
  referenceDate?: Date | string | null,
): "subsequent_reply" | "earlier_or_concurrent" | undefined {
  if (!itemDate || !referenceDate) return undefined;
  const tItem = new Date(itemDate).getTime();
  const tRef = new Date(referenceDate).getTime();
  if (Number.isNaN(tItem) || Number.isNaN(tRef)) return undefined;
  return tItem > tRef + 1000 ? "subsequent_reply" : "earlier_or_concurrent";
}

function formatIsoTimestamp(d?: Date | string | null): string {
  if (!d) return "Date Unspecified";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return "Date Unspecified";
  return dt.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/**
 * Gathers complete, date-independent context across all 9 layers in strict precedence order:
 * 1) Outlook Received Emails (including colleague replies & full thread history before OR after the email!)
 * 2) Outlook Sent Items (outgoing replies, clarifications & commitments across all dates)
 * 3) Microsoft Teams (all relevant chats & conversation turns across all dates)
 * 4) Zoom (all meeting chat transcripts & live Q&A triggers across all dates)
 * 5) Knowledge and Heuristics (workspace + Pillar 4 global SME rules)
 * 6) Sources & Project Documents (full-document contextual excerpts irrespective of date)
 * 7) Meetings Data (live meetings, documented briefings, notes, contributions & action items)
 * 8) Decisions (all engineering decisions, trade-offs & recommendations)
 * 9) Delegation Rules (governance & risk boundaries)
 */
export async function gather8TierHierarchyContext(
  workspaceId: string,
  messageText: string,
  senderName: string,
  senderEmail?: string,
  options?: HierarchyQueryOptions,
): Promise<HierarchyEvidence> {
  const subjectHint = options?.subject || "";
  const excludeDraftId = options?.excludeDraftId;
  const referenceDate = options?.referenceDate ?? null;
  const signals = extractTopicSignals(subjectHint, messageText);

  const senderFirstToken = (senderName || "")
    .replace(/[<>"']/g, " ")
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase() || "";

  // Execute queries across all 9 layers in parallel without arbitrary date/row cutoffs
  const [
    allEmails,
    allSent,
    allChatDrafts,
    allMeetingTriggers,
    allHeuristics,
    allSources,
    liveMeetings,
    generalMeetings,
    meetingContribs,
    meetingActions,
    decisions,
    delegationRules,
    changeControlRecords,
  ] = await Promise.all([
    db
      .select({
        id: atlasEmailDraftsTable.id,
        sender: atlasEmailDraftsTable.sender,
        subject: atlasEmailDraftsTable.subject,
        incomingBody: atlasEmailDraftsTable.incomingBody,
        twinDraftResponse: atlasEmailDraftsTable.twinDraftResponse,
        status: atlasEmailDraftsTable.status,
        createdAt: atlasEmailDraftsTable.createdAt,
      })
      .from(atlasEmailDraftsTable)
      .where(eq(atlasEmailDraftsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasEmailDraftsTable.createdAt)),

    db
      .select({
        id: atlasSentEmailsTable.id,
        recipient: atlasSentEmailsTable.recipient,
        subject: atlasSentEmailsTable.subject,
        sentBody: atlasSentEmailsTable.sentBody,
        sentAt: atlasSentEmailsTable.sentAt,
        createdAt: atlasSentEmailsTable.createdAt,
      })
      .from(atlasSentEmailsTable)
      .where(eq(atlasSentEmailsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasSentEmailsTable.sentAt)),

    db
      .select({
        id: atlasChatDraftsTable.id,
        platform: atlasChatDraftsTable.platform,
        chatId: atlasChatDraftsTable.chatId,
        senderName: atlasChatDraftsTable.senderName,
        incomingMessage: atlasChatDraftsTable.incomingMessage,
        twinDraftResponse: atlasChatDraftsTable.twinDraftResponse,
        status: atlasChatDraftsTable.status,
        createdAt: atlasChatDraftsTable.createdAt,
      })
      .from(atlasChatDraftsTable)
      .where(eq(atlasChatDraftsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasChatDraftsTable.createdAt)),

    db
      .select({
        id: atlasMeetingTriggersTable.id,
        speakerName: atlasMeetingTriggersTable.speakerName,
        questionAsked: atlasMeetingTriggersTable.questionAsked,
        twinProposedResponse: atlasMeetingTriggersTable.twinProposedResponse,
        createdAt: atlasMeetingTriggersTable.createdAt,
      })
      .from(atlasMeetingTriggersTable)
      .where(eq(atlasMeetingTriggersTable.workspaceId, workspaceId))
      .orderBy(desc(atlasMeetingTriggersTable.createdAt)),

    db
      .select({
        id: atlasKnowledgeUnitsTable.id,
        domain: atlasKnowledgeUnitsTable.domain,
        topic: atlasKnowledgeUnitsTable.topic,
        problem: atlasKnowledgeUnitsTable.problem,
        context: atlasKnowledgeUnitsTable.context,
        heuristic: atlasKnowledgeUnitsTable.heuristic,
        reasoning: atlasKnowledgeUnitsTable.reasoning,
        decision: atlasKnowledgeUnitsTable.decision,
        lesson: atlasKnowledgeUnitsTable.lesson,
        exception: atlasKnowledgeUnitsTable.exception,
        isActive: atlasKnowledgeUnitsTable.isActive,
        priority: atlasKnowledgeUnitsTable.priority,
        validationStatus: atlasKnowledgeUnitsTable.validationStatus,
      })
      .from(atlasKnowledgeUnitsTable)
      .where(or(eq(atlasKnowledgeUnitsTable.workspaceId, workspaceId), eq(atlasKnowledgeUnitsTable.isGlobal, true))),

    db
      .select({
        id: atlasSourcesTable.id,
        title: atlasSourcesTable.title,
        kind: atlasSourcesTable.kind,
        content: atlasSourcesTable.content,
        sourceDate: atlasSourcesTable.sourceDate,
        analysisSuggestions: atlasSourcesTable.analysisSuggestions,
        createdAt: atlasSourcesTable.createdAt,
      })
      .from(atlasSourcesTable)
      .where(eq(atlasSourcesTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasLiveMeetingsTable.id,
        meetingTitle: atlasLiveMeetingsTable.meetingTitle,
        scheduledAt: atlasLiveMeetingsTable.scheduledAt,
        location: atlasLiveMeetingsTable.location,
        platform: atlasLiveMeetingsTable.platform,
      })
      .from(atlasLiveMeetingsTable)
      .where(eq(atlasLiveMeetingsTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasMeetingsTable.id,
        title: atlasMeetingsTable.title,
        scheduledAt: atlasMeetingsTable.scheduledAt,
        agenda: atlasMeetingsTable.agenda,
        notes: atlasMeetingsTable.notes,
        participants: atlasMeetingsTable.participants,
      })
      .from(atlasMeetingsTable)
      .where(eq(atlasMeetingsTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasMeetingContributionsTable.id,
        meetingId: atlasMeetingContributionsTable.meetingId,
        topic: atlasMeetingContributionsTable.topic,
        twinProposedStatement: atlasMeetingContributionsTable.twinProposedStatement,
        engineeringBasis: atlasMeetingContributionsTable.engineeringBasis,
        status: atlasMeetingContributionsTable.status,
        createdAt: atlasMeetingContributionsTable.createdAt,
      })
      .from(atlasMeetingContributionsTable)
      .where(eq(atlasMeetingContributionsTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasActionsTable.id,
        meetingId: atlasActionsTable.meetingId,
        title: atlasActionsTable.title,
        owner: atlasActionsTable.owner,
        status: atlasActionsTable.status,
        dueAt: atlasActionsTable.dueAt,
      })
      .from(atlasActionsTable)
      .where(eq(atlasActionsTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasDecisionsTable.id,
        title: atlasDecisionsTable.title,
        domain: atlasDecisionsTable.domain,
        context: atlasDecisionsTable.context,
        recommendation: atlasDecisionsTable.recommendation,
        tradeOffs: atlasDecisionsTable.tradeOffs,
        reviewNote: atlasDecisionsTable.reviewNote,
        lessonsLearned: atlasDecisionsTable.lessonsLearned,
        status: atlasDecisionsTable.status,
        createdAt: atlasDecisionsTable.createdAt,
      })
      .from(atlasDecisionsTable)
      .where(eq(atlasDecisionsTable.workspaceId, workspaceId)),

    db
      .select({
        id: atlasDelegationRulesTable.id,
        domain: atlasDelegationRulesTable.domain,
        category: atlasDelegationRulesTable.category,
        maxRiskLevel: atlasDelegationRulesTable.maxRiskLevel,
        requiresHumanApproval: atlasDelegationRulesTable.requiresHumanApproval,
      })
      .from(atlasDelegationRulesTable)
      .where(eq(atlasDelegationRulesTable.workspaceId, workspaceId)),

    db
      .select()
      .from(atlasChangeControlTable)
      .where(eq(atlasChangeControlTable.workspaceId, workspaceId))
      .orderBy(desc(atlasChangeControlTable.updatedAt))
      .catch(() => [] as Array<typeof atlasChangeControlTable.$inferSelect>),
  ]);

  // =========================================================================
  // LAYER 1: OUTLOOK RECEIVED EMAILS (Full Thread + Colleague Replies + Topic)
  // =========================================================================
  const scoredEmails = allEmails
    .filter((e) => e.id !== excludeDraftId)
    .map((e) => {
      const rel = scoreRecordRelevance(e.subject, `${e.incomingBody} ${e.sender}`, signals);
      const senderAffinity =
        senderFirstToken.length >= 3 && !STOP_WORDS.has(senderFirstToken) && e.sender.toLowerCase().includes(senderFirstToken)
          ? 2
          : 0;
      return {
        email: e,
        score: rel.score + senderAffinity,
        isSameThread: rel.isSameThread,
        isRelevant: rel.isRelevant,
      };
    })
    .filter((item) => item.isRelevant);

  // Include ALL same-thread emails (irrespective of date/time, ordered chronologically so thread reads cleanly from start to latest colleague reply!)
  const sameThreadEmails = scoredEmails
    .filter((x) => x.isSameThread)
    .sort((a, b) => new Date(a.email.createdAt).getTime() - new Date(b.email.createdAt).getTime());

  // Plus top topic-related emails from any thread/colleague/date
  const relatedOtherEmails = scoredEmails
    .filter((x) => !x.isSameThread)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(6, 14 - sameThreadEmails.length));

  const tier1Emails = [...sameThreadEmails, ...relatedOtherEmails].map(({ email, isSameThread }) => ({
    id: email.id,
    subject: email.subject,
    sender: email.sender,
    body: extractContextualExcerpt(email.incomingBody, signals, isSameThread ? 2000 : 900),
    createdAt: email.createdAt,
    isSameThread,
    temporalRelation: resolveTemporalRelation(email.createdAt, referenceDate),
    approvedReply:
      email.status === "authorized" && email.twinDraftResponse
        ? email.twinDraftResponse.slice(0, 800)
        : null,
  }));

  // =========================================================================
  // LAYER 2: OUTLOOK SENT ITEMS (Past & Subsequent Outgoing Replies & Voice)
  // =========================================================================
  const scoredSent = allSent
    .map((e) => {
      const rel = scoreRecordRelevance(e.subject, `${e.sentBody} ${e.recipient}`, signals);
      const recipientAffinity =
        senderFirstToken.length >= 3 && !STOP_WORDS.has(senderFirstToken) && e.recipient.toLowerCase().includes(senderFirstToken)
          ? 2
          : 0;
      return {
        sent: e,
        score: rel.score + recipientAffinity,
        isSameThread: rel.isSameThread,
        isRelevant: rel.isRelevant,
      };
    })
    .filter((item) => item.isRelevant);

  const sameThreadSent = scoredSent
    .filter((x) => x.isSameThread)
    .sort((a, b) => new Date(a.sent.sentAt || a.sent.createdAt).getTime() - new Date(b.sent.sentAt || b.sent.createdAt).getTime());

  const relatedOtherSent = scoredSent
    .filter((x) => !x.isSameThread)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(5, 12 - sameThreadSent.length));

  const tier2SentEmails = [...sameThreadSent, ...relatedOtherSent].map(({ sent, isSameThread }) => ({
    id: sent.id,
    subject: sent.subject,
    recipient: sent.recipient,
    body: extractContextualExcerpt(sent.sentBody, signals, isSameThread ? 1600 : 800),
    sentAt: sent.sentAt || sent.createdAt,
    isSameThread,
    temporalRelation: resolveTemporalRelation(sent.sentAt || sent.createdAt, referenceDate),
  }));

  // =========================================================================
  // LAYER 3: MICROSOFT TEAMS (Topic Matches + Same-Chat Thread Continuity)
  // =========================================================================
  const teamsRaw = allChatDrafts.filter((c) => c.platform === "teams");
  const matchedTeamsChatIds = new Set<string>();
  if (options?.chatId) matchedTeamsChatIds.add(options.chatId);

  const scoredTeams = teamsRaw.map((t) => {
    const rel = scoreRecordRelevance("", `${t.senderName} ${t.incomingMessage} ${t.status === "approved" || t.status === "sent" ? t.twinDraftResponse : ""}`, signals);
    if (rel.score >= 8 && t.chatId) {
      matchedTeamsChatIds.add(t.chatId);
    }
    return { chat: t, score: rel.score, isRelevant: rel.isRelevant };
  });

  const tier2Teams = scoredTeams
    .filter((item) => item.isRelevant || (item.chat.chatId && matchedTeamsChatIds.has(item.chat.chatId)))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return new Date(a.chat.createdAt).getTime() - new Date(b.chat.createdAt).getTime();
    })
    .slice(0, 12)
    .sort((a, b) => new Date(a.chat.createdAt).getTime() - new Date(b.chat.createdAt).getTime())
    .map(({ chat }) => ({
      id: chat.id,
      sender: chat.senderName,
      message: extractContextualExcerpt(
        chat.status === "approved" && chat.twinDraftResponse
          ? `${chat.incomingMessage} [Approved Reply: ${chat.twinDraftResponse}]`
          : chat.incomingMessage,
        signals,
        800,
      ),
      date: chat.createdAt,
      chatId: chat.chatId,
      temporalRelation: resolveTemporalRelation(chat.createdAt, referenceDate),
    }));

  // =========================================================================
  // LAYER 4: ZOOM CHATS & LIVE MEETING TRANSCRIPTS / Q&A TRIGGERS
  // =========================================================================
  const zoomChatsRaw = allChatDrafts.filter((c) => c.platform === "zoom");
  const combinedZoomCandidates = [
    ...zoomChatsRaw.map((z) => ({
      id: z.id,
      sender: z.senderName,
      title: z.chatId || "",
      rawText: z.incomingMessage,
      date: z.createdAt,
    })),
    ...allMeetingTriggers.map((t) => ({
      id: t.id,
      sender: t.speakerName || "Meeting Speaker",
      title: "",
      rawText: `Question: ${t.questionAsked} -> Response: ${t.twinProposedResponse}`,
      date: t.createdAt,
    })),
  ];

  const tier3Zoom = combinedZoomCandidates
    .map((z) => {
      const rel = scoreRecordRelevance(z.title, `${z.sender} ${z.rawText}`, signals);
      return { z, score: rel.score, isRelevant: rel.isRelevant };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .sort((a, b) => new Date(a.z.date).getTime() - new Date(b.z.date).getTime())
    .map(({ z }) => ({
      id: z.id,
      sender: z.sender,
      message: extractContextualExcerpt(z.rawText, signals, 800),
      date: z.date,
      temporalRelation: resolveTemporalRelation(z.date, referenceDate),
    }));

  // =========================================================================
  // LAYER 5: KNOWLEDGE & GOLDEN ENGINEERING HEURISTICS (Active & Validated Only, Precision Topic + Priority Weighted)
  // =========================================================================
  // Strip quoted thread history & email signatures before semantic heuristic lookup so boilerplate words never pull off-topic rules
  const latestMessageOnly = (messageText || "")
    .split(/\bFrom:\s|-----Original Message-----|________________________________/i)[0]
    .replace(/best regards[\s\S]*$/i, "")
    .replace(/kind regards[\s\S]*$/i, "")
    .trim()
    .slice(0, 400);
  const combinedQueryForSemantic = `${normalizeEmailSubject(options?.subject || "")} ${signals.identifiers.slice(0, 6).join(" ")} ${latestMessageOnly}`
    .replace(/\b(deepak|paranjape|kent|kentplc|subject|email|reply|regards|thanks|thank|please|attached|fyi|urgent)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const activeValidatedHeuristics = allHeuristics.filter(
    (ku) =>
      ku.isActive !== false &&
      ku.validationStatus === "validated" &&
      !/^correction on meeting trigger:/i.test(ku.topic || "") &&
      !/^context building for email replies/i.test(ku.topic || "") &&
      !/^subject:\s*cryogenic liquid nitrogen/i.test(ku.topic || ""),
  );

  const scoredHeuristics = activeValidatedHeuristics
    .map((ku) => {
      const fullKuText = [ku.problem, ku.context, ku.heuristic, ku.reasoning, ku.decision, ku.lesson, ku.exception]
        .filter(Boolean)
        .join(" | ");
      const rel = scoreRecordRelevance(`${ku.domain} ${ku.topic}`, fullKuText, signals);
      const sem =
        combinedQueryForSemantic.length >= 6
          ? scoreKnowledgeUnitSearch(ku, combinedQueryForSemantic, true)
          : { matched: false, score: 0, matchedViaSemantic: false };
      // Require strong topical match (avoid matching unrelated rules on a single generic word like "line" or "subject")
      const strongRel = rel.isRelevant && rel.score >= 12;
      const strongSem = sem.matched && sem.score >= 38;
      const isRelevant = strongRel || strongSem;
      let combinedScore = rel.score + (sem.matched ? Math.round(sem.score * 0.45) : 0);
      if (isRelevant) {
        if (ku.priority === "safety_critical") combinedScore += 30;
        else if (ku.priority === "high") combinedScore += 12;
      }
      return { ku, score: combinedScore, isRelevant };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score);

  const matchedHeuristicsCount = scoredHeuristics.length;

  const tier4Heuristics = scoredHeuristics.slice(0, 8).map(({ ku }) => {
    const details = [
      ku.heuristic || ku.decision,
      ku.reasoning && ku.reasoning !== ku.heuristic ? `Reasoning: ${ku.reasoning}` : null,
      ku.exception ? `Exception / Boundary Condition: ${ku.exception}` : null,
      ku.lesson ? `Lesson: ${ku.lesson}` : null,
    ]
      .filter(Boolean)
      .join(" — ");
    return {
      id: ku.id,
      domain: ku.domain,
      topic: ku.topic,
      priority: ku.priority || "standard",
      exception: ku.exception ?? null,
      heuristic: details.slice(0, 950),
    };
  });

  // =========================================================================
  // LAYER 6: SOURCES & PROJECT DOCUMENTS (Contextual Excerpts Across All Dates)
  // =========================================================================
  const tier5Sources = allSources
    .map((s) => {
      const suggestionsText = Array.isArray(s.analysisSuggestions)
        ? s.analysisSuggestions.map((a) => `${a.key}: ${a.suggestedValue} (${a.evidence})`).join(" ")
        : "";
      const fullSourceText = `${s.content || ""} ${suggestionsText}`.trim();
      const rel = scoreRecordRelevance(s.title, fullSourceText, signals);
      return { s, fullSourceText, score: rel.score, isRelevant: rel.isRelevant };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ s, fullSourceText }) => ({
      id: s.id,
      title: s.title,
      kind: s.kind,
      snippet: extractContextualExcerpt(fullSourceText, signals, 1200),
      sourceDate: s.sourceDate || s.createdAt,
    }));

  // =========================================================================
  // LAYER 7: MEETINGS DATA (Live Meetings, Briefings, Notes, Contributions & Actions)
  // =========================================================================
  const contribsByMeeting = new Map<string, string[]>();
  for (const c of meetingContribs) {
    const arr = contribsByMeeting.get(c.meetingId) || [];
    arr.push(`[${c.topic} (${c.status})]: ${c.twinProposedStatement}${c.engineeringBasis ? ` (Basis: ${c.engineeringBasis})` : ""}`);
    contribsByMeeting.set(c.meetingId, arr);
  }

  const actionsByMeeting = new Map<string, string[]>();
  for (const a of meetingActions) {
    const arr = actionsByMeeting.get(a.meetingId) || [];
    arr.push(`Action [${a.status}] (${a.owner || "Unassigned"}): ${a.title}`);
    actionsByMeeting.set(a.meetingId, arr);
  }

  const allMeetingCandidates: Array<{
    id: string;
    title: string;
    scheduledAt: Date | null;
    location: string | null;
    details: string;
  }> = [
    ...liveMeetings.map((m) => ({
      id: m.id,
      title: m.meetingTitle,
      scheduledAt: m.scheduledAt,
      location: m.location || m.platform || "Teams/Zoom",
      details: "",
    })),
    ...generalMeetings.map((m) => {
      const parts = [
        Array.isArray(m.participants) && m.participants.length > 0 ? `Participants: ${m.participants.join(", ")}` : null,
        m.agenda ? `Agenda: ${m.agenda}` : null,
        m.notes ? `Notes: ${m.notes}` : null,
        ...(contribsByMeeting.get(m.id) || []),
        ...(actionsByMeeting.get(m.id) || []),
      ].filter(Boolean);
      return {
        id: m.id,
        title: m.title,
        scheduledAt: m.scheduledAt,
        location: "Documented Briefing / Calendar",
        details: parts.join(" | "),
      };
    }),
  ];

  // Also check standalone actions if their parent meeting title didn't match directly
  for (const a of meetingActions) {
    allMeetingCandidates.push({
      id: a.id,
      title: `Meeting Action Item: ${a.title}`,
      scheduledAt: a.dueAt,
      location: `Owner: ${a.owner || "Team"} (${a.status})`,
      details: a.title,
    });
  }

  const tier6Meetings = allMeetingCandidates
    .map((m) => {
      const rel = scoreRecordRelevance(m.title, `${m.details} ${m.location || ""}`, signals);
      return { m, score: rel.score, isRelevant: rel.isRelevant };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map(({ m }) => ({
      id: m.id,
      title: m.title,
      scheduledAt: m.scheduledAt,
      location: m.location,
      details: m.details ? extractContextualExcerpt(m.details, signals, 800) : undefined,
    }));

  // =========================================================================
  // LAYER 8: ENGINEERING DECISIONS LOG (All Dates)
  // =========================================================================
  const tier7Decisions = decisions
    .map((d) => {
      const fullDecisionText = [d.domain, d.context, d.recommendation, d.tradeOffs, d.reviewNote, d.lessonsLearned]
        .filter(Boolean)
        .join(" | ");
      const rel = scoreRecordRelevance(d.title, fullDecisionText, signals);
      return { d, score: rel.score, isRelevant: rel.isRelevant };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map(({ d }) => ({
      id: d.id,
      title: d.title,
      domain: d.domain,
      context: d.context ? extractContextualExcerpt(d.context, signals, 500) : undefined,
      recommendation: d.recommendation,
      tradeOffs: [d.tradeOffs, d.reviewNote, d.lessonsLearned].filter(Boolean).join(" | ").slice(0, 500) || null,
      status: d.status,
      createdAt: d.createdAt,
    }));

  // =========================================================================
  // LAYER 9: DELEGATION RULES & GOVERNANCE BOUNDARIES
  // =========================================================================
  const tier8DelegationRules = delegationRules
    .map((r) => {
      const rel = scoreRecordRelevance(`${r.domain} ${r.category}`, r.maxRiskLevel, signals);
      return { r, score: rel.score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({ r }) => ({
      id: r.id,
      domain: r.domain,
      category: r.category,
      maxRiskLevel: r.maxRiskLevel,
      requiresApproval: r.requiresHumanApproval,
    }));

  // =========================================================================
  // LAYER 10: CHANGE ORDERS, VOs, MOCs, TQs, RFIs, DEVIATIONS & STRUCTURED MOMs
  // =========================================================================
  const tier9ChangeControl = (changeControlRecords || [])
    .map((cc) => {
      const fullCcText = [
        cc.refNumber,
        cc.recordType,
        cc.projectCode,
        (cc.linkedTags || []).join(" "),
        cc.summary,
        cc.impactScope,
        cc.actionOwner,
        cc.attachmentName,
      ]
        .filter(Boolean)
        .join(" | ");
      const rel = scoreRecordRelevance(`${cc.refNumber} ${cc.title}`, fullCcText, signals);
      // Boost exact refNumber or linkedTag hits
      const refHit =
        cc.refNumber &&
        `${options?.subject || ""} ${messageText}`.toLowerCase().includes(cc.refNumber.toLowerCase())
          ? 25
          : 0;
      return { cc, score: rel.score + refHit, isRelevant: rel.isRelevant || refHit > 0 };
    })
    .filter((x) => x.isRelevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(({ cc }) => ({
      id: cc.id,
      recordType: cc.recordType,
      refNumber: cc.refNumber,
      title: cc.title,
      revision: cc.revision,
      status: cc.status,
      projectCode: cc.projectCode,
      linkedTags: cc.linkedTags || [],
      summary: extractContextualExcerpt(cc.summary || cc.impactScope || "", signals, 700),
      costScheduleImpact: cc.costScheduleImpact,
      actionOwner: cc.actionOwner,
      attachmentName: cc.attachmentName,
    }));

  const totalContentMatches =
    tier1Emails.length +
    tier2SentEmails.length +
    tier2Teams.length +
    tier3Zoom.length +
    matchedHeuristicsCount +
    tier5Sources.length +
    tier6Meetings.length +
    tier7Decisions.length +
    tier9ChangeControl.length;

  return {
    tier1Emails,
    tier2SentEmails,
    tier2Teams,
    tier3Zoom,
    tier4Heuristics,
    matchedHeuristicsCount,
    tier5Sources,
    tier6Meetings,
    tier7Decisions,
    tier8DelegationRules,
    tier9ChangeControl,
    totalContentMatches,
  };
}

export function format8TierHierarchyPrompt(evidence: HierarchyEvidence): string {
  const t1 =
    evidence.tier1Emails.length > 0
      ? evidence.tier1Emails
          .map((e) => {
            const threadBadge = e.isSameThread
              ? e.temporalRelation === "subsequent_reply"
                ? "⚡ [SAME THREAD — SUBSEQUENT REPLY / COLLEAGUE UPDATE SENT AFTER TARGET EMAIL]"
                : "[SAME EMAIL THREAD — EARLIER / CONCURRENT MESSAGE]"
              : e.temporalRelation === "subsequent_reply"
                ? "[RELATED TOPIC — SUBSEQUENT EMAIL]"
                : "[RELATED TOPIC EMAIL]";
            const approvedNote = e.approvedReply ? `\n      [Approved Twin Reply on Record]: ${e.approvedReply}` : "";
            return `  - ${threadBadge} [${formatIsoTimestamp(e.createdAt)}] From: ${e.sender} | Subject: "${e.subject}"\n      Body: ${e.body}${approvedNote}`;
          })
          .join("\n")
      : "  - (No matching emails found in Outlook Received Emails database)";

  const t2Sent =
    evidence.tier2SentEmails && evidence.tier2SentEmails.length > 0
      ? evidence.tier2SentEmails
          .map((e) => {
            const threadBadge = e.isSameThread
              ? e.temporalRelation === "subsequent_reply"
                ? "⚡ [SAME THREAD — ALREADY REPLIED IN SENT ITEMS AFTER TARGET EMAIL]"
                : "[SAME THREAD — SENT ITEM]"
              : "[RELATED SENT ITEM]";
            return `  - ${threadBadge} [${formatIsoTimestamp(e.sentAt)}] Sent To: ${e.recipient} | Subject: "${e.subject}"\n      Sent Body: ${e.body}`;
          })
          .join("\n")
      : "  - (No matching outgoing emails found in Outlook Sent Items database)";

  const t3Teams =
    evidence.tier2Teams.length > 0
      ? evidence.tier2Teams
          .map((t) => {
            const relBadge = t.temporalRelation === "subsequent_reply" ? "⚡ [SUBSEQUENT TEAMS MESSAGE] " : "";
            return `  - ${relBadge}[${formatIsoTimestamp(t.date)}] Teams from ${t.sender}: ${t.message}`;
          })
          .join("\n")
      : "  - (No matching Microsoft Teams messages found)";

  const t4Zoom =
    evidence.tier3Zoom.length > 0
      ? evidence.tier3Zoom
          .map((z) => {
            const relBadge = z.temporalRelation === "subsequent_reply" ? "⚡ [SUBSEQUENT ZOOM DISCUSSION] " : "";
            return `  - ${relBadge}[${formatIsoTimestamp(z.date)}] Zoom (${z.sender}): ${z.message}`;
          })
          .join("\n")
      : "  - (No matching Zoom meeting chat transcripts or Q&A triggers found)";

  const t5Heuristics =
    evidence.tier4Heuristics.length > 0
      ? evidence.tier4Heuristics
          .map((h) => {
            const pTag =
              h.priority === "safety_critical"
                ? "[SAFETY-CRITICAL MANDATORY RULE] "
                : h.priority === "high"
                  ? "[HIGH PRIORITY] "
                  : "";
            return `  - ${pTag}[${h.domain ? `${h.domain} — ` : ""}${h.topic}]: ${h.heuristic}`;
          })
          .join("\n")
      : "  - (No specific heuristic rule matched; apply standard ASME B31.3 / B16.5 / API 570 piping SME principles where relevant)";

  const t6Sources =
    evidence.tier5Sources.length > 0
      ? evidence.tier5Sources
          .map((s) => `  - [Source: "${s.title}" (${s.kind}, ${formatIsoTimestamp(s.sourceDate)})]: ${s.snippet}`)
          .join("\n")
      : "  - (No specific project source document snippets matched)";

  const t7Meetings =
    evidence.tier6Meetings.length > 0
      ? evidence.tier6Meetings
          .map(
            (m) =>
              `  - [Meeting: "${m.title}"] Scheduled: ${m.scheduledAt ? formatIsoTimestamp(m.scheduledAt) : "Unspecified"} (${m.location || "Teams/Zoom"})${m.details ? `\n      Notes/Actions: ${m.details}` : ""}`,
          )
          .join("\n")
      : "  - (No matching calendar meetings, briefing notes, or action items found)";

  const t8Decisions =
    evidence.tier7Decisions.length > 0
      ? evidence.tier7Decisions
          .map(
            (d) =>
              `  - [Decision: "${d.title}" (${d.status}, ${formatIsoTimestamp(d.createdAt)})]${d.context ? `\n      Context: ${d.context}` : ""}\n      Recommendation: ${d.recommendation}${d.tradeOffs ? `\n      Trade-offs/Notes: ${d.tradeOffs}` : ""}`,
          )
          .join("\n")
      : "  - (No matching engineering decisions recorded)";

  const t9Delegation =
    evidence.tier8DelegationRules.length > 0
      ? evidence.tier8DelegationRules
          .map(
            (r) =>
              `  - [Delegation: ${r.domain} / ${r.category}] Max Risk: ${r.maxRiskLevel}, Requires Human Approval: ${r.requiresApproval}`,
          )
          .join("\n")
      : "  - (Standard engineering authority: all formal commitments require owner human approval)";

  const t10ChangeControl =
    evidence.tier9ChangeControl && evidence.tier9ChangeControl.length > 0
      ? evidence.tier9ChangeControl
          .map(
            (cc) =>
              `  - [${cc.recordType.toUpperCase()} | ${cc.refNumber} (${cc.revision}) | Status: ${cc.status.toUpperCase()} | Cost/Schedule Impact: ${cc.costScheduleImpact.toUpperCase()}] "${cc.title}"${cc.linkedTags.length ? ` | Tags: ${cc.linkedTags.join(", ")}` : ""}${cc.actionOwner ? ` | Owner: ${cc.actionOwner}` : ""}${cc.attachmentName ? ` | Attachment: ${cc.attachmentName}` : ""}\n      Summary: ${cc.summary}`,
          )
          .join("\n")
      : "  - (No matching Change Orders, Variation Orders, MOCs, TQs, RFIs, Deviations, or parsed MOMs found)";

  return `======================================================================
MANDATORY 10-LAYER CONTEXTUAL INFORMATION HIERARCHY (Complete Cross-Timeline Scan — Irrespective of Date & Time):
======================================================================
LAYER 1) OUTLOOK RECEIVED EMAILS & COLLEAGUE THREAD REPLIES:
${t1}

LAYER 2) OUTLOOK SENT ITEMS (Owner's Outgoing Responses, Clarifications & Commitments):
${t2Sent}

LAYER 3) MICROSOFT TEAMS CHATS & DIRECT MESSAGES:
${t3Teams}

LAYER 4) ZOOM MEETING CHATS & LIVE CALL TRANSCRIPTS:
${t4Zoom}

LAYER 5) KNOWLEDGE & GOLDEN ENGINEERING HEURISTICS:
${t5Heuristics}

LAYER 6) SOURCES & PROJECT SPECIFICATIONS / DOCUMENTS:
${t6Sources}

LAYER 7) MEETINGS DATA, BRIEFING NOTES & ACTION ITEMS:
${t7Meetings}

LAYER 8) FORMAL ENGINEERING DECISIONS LOG:
${t8Decisions}

LAYER 9) DELEGATION RULES & GOVERNANCE BOUNDARIES:
${t9Delegation}

LAYER 10) CHANGE CONTROL REGISTER (Change Orders, Variation Orders/VOs, MOCs, TQs, RFIs, Deviations & Auto-Parsed MOMs):
${t10ChangeControl}
======================================================================`;
}

/**
 * 9-Layer Context Verification & Resolution Engine
 * Cross-references Outlook Received Emails (including colleague replies), Outlook Sent Items,
 * Microsoft Teams, Zoom, Knowledge & Heuristics, Sources, Meetings, Decisions, and Delegation Rules
 * across ALL dates and times to synthesize a fully informed AI draft response.
 */
export async function verifyContextAndResolve(query: VerificationQuery): Promise<VerificationResult> {
  const {
    workspaceId,
    senderName,
    senderEmail,
    subject,
    messageText,
    channel,
    chatId,
    excludeDraftId,
    referenceDate,
    threadHistory = [],
  } = query;
  const lowerMsg = messageText.toLowerCase();

  let twinSignature = "Deepak's AI Representative";
  try {
    const prefs = await db
      .select({ signature: atlasTwinPreferencesTable.signature })
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
      .limit(1);
    if (prefs.length > 0 && prefs[0].signature) {
      twinSignature = prefs[0].signature.trim();
    }
  } catch (_) {}

  const fullConversationContext = threadHistory.map((t) => `${t.sender}: ${t.text}`).join("\n");
  const combinedSearchBody = fullConversationContext ? `${messageText}\n${fullConversationContext}` : messageText;

  // Gather complete 9-layer context across the entire workspace timeline (irrespective of date & time)
  const hierarchy = await gather8TierHierarchyContext(workspaceId, combinedSearchBody, senderName, senderEmail, {
    subject,
    excludeDraftId,
    referenceDate,
    chatId,
  });

  // Record runtime usage analytics for matched active heuristics
  if (hierarchy.tier4Heuristics.length > 0) {
    void recordKnowledgeUnitsUsage(
      hierarchy.tier4Heuristics.map((h) => h.id),
      channel,
    );
  }

  const combinedText = `${subject || ""}\n${fullConversationContext}\n${senderName}: ${messageText}`;

  // Detect project numbers / project tags from message OR from matched thread context!
  let detectedProject: string | undefined = undefined;
  const explicitProjectMatch = combinedText.match(
    /(?:project\s*(?:number|id|#)?\s*(?:is|:|=)?\s*|job\s*#?\s*(?:is|:|=)?\s*|wo\s*#?\s*(?:is|:|=)?\s*|work\s*order\s*#?\s*(?:is|:|=)?\s*)\s*([a-zA-Z0-9\-_]+)/i,
  );
  if (
    explicitProjectMatch &&
    !["the", "a", "an", "is", "number", "id", "for", "with"].includes(explicitProjectMatch[1].toLowerCase())
  ) {
    detectedProject = explicitProjectMatch[1];
  } else {
    const digitMatch = combinedText.match(/\b(\d{4,6})\b/);
    if (digitMatch && !/^202\d$/.test(digitMatch[1])) {
      detectedProject = digitMatch[1];
    } else {
      const entityMatch = combinedText.match(/(alky\s*reactor|hris\s*flare|saudi\s*aramco|crude\s*line|bop-2x)/i);
      if (entityMatch) {
        detectedProject = entityMatch[1];
      } else if (hierarchy.tier1Emails.length > 0 || hierarchy.tier2SentEmails.length > 0) {
        const matchedSubjects = [
          ...hierarchy.tier1Emails.map((e) => e.subject),
          ...hierarchy.tier2SentEmails.map((e) => e.subject),
        ].join(" ");
        const fromHistoryMatch = matchedSubjects.match(/\b(\d{4,6})\b/);
        if (fromHistoryMatch && !/^202\d$/.test(fromHistoryMatch[1])) {
          detectedProject = fromHistoryMatch[1];
        }
      }
    }
  }

  // Strict personal keywords (social, non-work)
  const personalKeywords = ["lunch", "dinner", "coffee", "drinks", "weekend", "birthday", "party", "family", "vacation"];
  const isStrictlyPersonal =
    personalKeywords.some((w) => lowerMsg.includes(w)) &&
    !lowerMsg.includes("meeting") &&
    !lowerMsg.includes("project") &&
    !lowerMsg.includes("rfi") &&
    !lowerMsg.includes("drawing") &&
    !lowerMsg.includes("issue");

  if (isStrictlyPersonal) {
    return {
      replyText: "i am an AI representative and not authorised to reply personal messsages.",
      category: "personal",
      evidencePillars: {
        emailsChecked: hierarchy.tier1Emails.length + hierarchy.tier2SentEmails.length,
        chatsChecked: hierarchy.tier2Teams.length + hierarchy.tier3Zoom.length,
        knowledgeBankChecked: hierarchy.tier5Sources.length + hierarchy.tier7Decisions.length,
        heuristicsChecked: hierarchy.tier4Heuristics.length,
      },
      hierarchyEvidence: hierarchy,
      matchedContextSummary: "Personal social inquiry with no project or engineering keywords.",
    };
  }

  // Meeting / Discussion Scheduling Request
  const isExplicitMeetingRequest =
    lowerMsg.includes("setup a meeting") ||
    lowerMsg.includes("set up a meeting") ||
    lowerMsg.includes("schedule a meeting") ||
    lowerMsg.includes("arrange a meeting") ||
    lowerMsg.includes("call to discuss") ||
    lowerMsg.includes("meeting for today") ||
    lowerMsg.includes("meeting to discuss") ||
    lowerMsg.includes("schedule it") ||
    (lowerMsg.includes("schedule") &&
      (lowerMsg.includes("pm") || lowerMsg.includes("am") || lowerMsg.includes("today") || lowerMsg.includes("tomorrow")));

  const isFollowUpToMeetingPrompt =
    (combinedText.toLowerCase().includes("coordinate the meeting") ||
      combinedText.toLowerCase().includes("setup a meeting") ||
      combinedText.toLowerCase().includes("set up a meeting") ||
      combinedText.toLowerCase().includes("schedule a meeting") ||
      combinedText.toLowerCase().includes("meeting to discuss")) &&
    (Boolean(detectedProject) ||
      lowerMsg.includes("schedule") ||
      lowerMsg.includes("meeting") ||
      lowerMsg.includes("pm") ||
      lowerMsg.includes("am"));

  const isMeetingRequest = isExplicitMeetingRequest || isFollowUpToMeetingPrompt;

  if (isMeetingRequest) {
    const timeMatches =
      messageText.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|AM|PM)|\btoday\b|\btomorrow\b)/gi) ||
      combinedText.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|AM|PM)|\btoday\b|\btomorrow\b)/gi);
    const timeMentioned = timeMatches ? timeMatches.join(" ") : "the requested time";

    if (!detectedProject) {
      const replyText = `${twinSignature}: I will coordinate the meeting for ${timeMentioned} to discuss this issue. Could you please specify the Project Number or Work Order ID so I can link the agenda to our project drawings, open RFIs, and email records and send out the Microsoft Teams invitation?`;
      return {
        replyText,
        category: "project_clarification_needed",
        evidencePillars: {
          emailsChecked: hierarchy.tier1Emails.length + hierarchy.tier2SentEmails.length,
          chatsChecked: hierarchy.tier2Teams.length + hierarchy.tier3Zoom.length,
          knowledgeBankChecked: hierarchy.tier5Sources.length + hierarchy.tier7Decisions.length,
          heuristicsChecked: hierarchy.tier4Heuristics.length,
        },
        hierarchyEvidence: hierarchy,
        matchedContextSummary: `Meeting scheduling requested for ${timeMentioned}. Prompting user for Project ID.`,
      };
    } else {
      const emailMatches =
        messageText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ||
        combinedText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ||
        [];

      const attendeeList = Array.from(
        new Set([...emailMatches, ...(senderEmail ? [senderEmail] : []), "deepak.paranjape@kentplc.com"]),
      );

      const calendarResult = await dispatchCalendarMeetingInvite({
        projectNumber: detectedProject,
        timeText: timeMentioned,
        attendees: attendeeList,
        topic: "Technical Review & Construction Drawings / RFI Closures",
        workspaceId,
      });

      try {
        await db
          .insert(atlasActionsTable)
          .values({
            workspaceId,
            meetingId:
              (await db.select({ id: atlasMeetingsTable.id }).from(atlasMeetingsTable).limit(1))[0]?.id ||
              `teams_mtg_${detectedProject}`,
            title: `Project ${detectedProject}: Teams Meeting Scheduled for ${timeMentioned}`,
            owner: senderName,
            status: "open",
          })
          .catch(() => {});
      } catch (err: any) {
        logger.warn({ err: err?.message }, "Failed to persist meeting action item");
      }

      const attendeeText = attendeeList.length > 0 ? attendeeList.join(", ") : "Project Engineering Team";
      const replyText = `${twinSignature}: Meeting confirmed and scheduled for ${timeMentioned} regarding Project ${detectedProject}.

Topic: Technical Review & Construction Drawing / RFI Closures
Participants: ${twinSignature.replace(/'s AI Representative.*$/i, "")}, ${attendeeText}
Platform: Microsoft Teams
Meeting Link: ${calendarResult.meetingLink}

Calendar Status: The calendar invitation has been generated and dispatched directly to your Outlook and Microsoft Teams calendar.`;

      return {
        replyText,
        category: "meeting_scheduling",
        projectIdentified: detectedProject,
        evidencePillars: {
          emailsChecked: hierarchy.tier1Emails.length + hierarchy.tier2SentEmails.length,
          chatsChecked: hierarchy.tier2Teams.length + hierarchy.tier3Zoom.length,
          knowledgeBankChecked: hierarchy.tier5Sources.length + hierarchy.tier7Decisions.length,
          heuristicsChecked: hierarchy.tier4Heuristics.length,
        },
        hierarchyEvidence: hierarchy,
        matchedContextSummary: `Meeting confirmed and dispatched to calendar for ${timeMentioned} for Project ${detectedProject}.`,
      };
    }
  }

  // Only prompt for Project ID if NO 9-layer context matched AND no project number was detected
  const totalRelevantMatches = hierarchy.totalContentMatches ?? 0;

  const isProjectStatusInquiry =
    lowerMsg.includes("drawing") ||
    lowerMsg.includes("drawings") ||
    lowerMsg.includes("rfi") ||
    lowerMsg.includes("rfis") ||
    lowerMsg.includes("construction") ||
    lowerMsg.includes("closure") ||
    lowerMsg.includes("closures") ||
    lowerMsg.includes("deliverable") ||
    lowerMsg.includes("package") ||
    lowerMsg.includes("submittal") ||
    lowerMsg.includes("punch") ||
    lowerMsg.includes("last month");

  if (isProjectStatusInquiry && !detectedProject && totalRelevantMatches === 0) {
    const replyText =
      lowerMsg.includes("rfi") || lowerMsg.includes("construction") || lowerMsg.includes("closure") || lowerMsg.includes("drawing")
        ? `${twinSignature}: I noted your update regarding the construction closures, drawings, and open RFIs. Could you please specify the Project Number or Work Order ID so I can verify the latest drawing revisions, RFI tracking logs, and email correspondences across our project records?`
        : `${twinSignature}: To verify the latest status across our email database, drawing logs, and open deliverables, could you please provide the Project Number or Work Order reference?`;

    return {
      replyText,
      category: "project_clarification_needed",
      evidencePillars: {
        emailsChecked: hierarchy.tier1Emails.length + hierarchy.tier2SentEmails.length,
        chatsChecked: hierarchy.tier2Teams.length + hierarchy.tier3Zoom.length,
        knowledgeBankChecked: hierarchy.tier5Sources.length + hierarchy.tier7Decisions.length,
        heuristicsChecked: hierarchy.tier4Heuristics.length,
      },
      hierarchyEvidence: hierarchy,
      matchedContextSummary: "Project deliverable query detected without specified Project Number or matched 9-layer records.",
    };
  }

  const isLLMFallback = totalRelevantMatches === 0;
  const llm = getLLMConfig();
  let replyText = "";

  if (llm.isConfigured && llm.client) {
    try {
      const ownerName = twinSignature.replace(/'s AI Representative.*$/i, "").trim() || "Deepak Paranjape";
      const systemContent = isLLMFallback
        ? `You are ${twinSignature} operating inside Microsoft Teams, live meetings, and email.
The owner (${ownerName}) is a Senior Oil & Gas Piping Engineering Subject Matter Expert (SME) at Kent PLC.

ZERO-CONTEXT LLM API FALLBACK PROTOCOL:
No direct matching records or heuristics were found across the 9-layer hierarchy (Received Emails, Sent Items, Teams, Zoom, Heuristics, Sources, Meetings, Decisions, Delegation Rules).
Use first-principles engineering reasoning and professional ASME B31.3 / API 570 practices to generate an authoritative draft reply.

MANDATORY FORMAT:
Start your response exactly with:
${twinSignature}: [Draft generated via LLM First-Principles Reasoning - No direct internal mailbox or project records found]

Provide a detailed, practical technical draft for the owner's review.`
        : `You are ${twinSignature} operating inside Microsoft Teams, live meetings, and email.
The owner (${ownerName}) is a 35-year Senior Oil & Gas Piping Engineering Subject Matter Expert (SME) at Kent PLC.

${format8TierHierarchyPrompt(hierarchy)}

DETECTED PROJECT: ${detectedProject || "Inferred from matched 9-layer records"}

MANDATORY 9-LAYER CROSS-TIMELINE REASONING INSTRUCTIONS:
1. READ ALL 9 LAYERS COMPLETELY IRRESPECTIVE OF DATE & TIME:
   - Examine every matched record across all 9 layers (whether dated BEFORE, ON, or AFTER the incoming message):
     * Layer 1) Outlook Received Emails & Colleague Thread Replies
     * Layer 2) Outlook Sent Items (${ownerName}'s outgoing replies, commitments & voice)
     * Layer 3) Microsoft Teams Chats & DMs
     * Layer 4) Zoom Meeting Chats & Live Call Transcripts
     * Layer 5) Knowledge & Golden Piping Engineering Heuristics
     * Layer 6) Sources & Project Specifications / Documents
     * Layer 7) Meetings Data, Briefing Notes & Action Items
     * Layer 8) Formal Engineering Decisions Log
     * Layer 9) Delegation Rules & Governance Boundaries
2. COLLEAGUE & SUBSEQUENT THREAD REPLIES (CRITICAL):
   - Check Layer 1, Layer 2, Layer 3, and Layer 4 for any replies or updates that occurred AFTER or around this message (especially items marked ⚡ [SUBSEQUENT REPLY / COLLEAGUE UPDATE]).
   - If a colleague or ${ownerName} has ALREADY replied or provided partial/complete information on this topic, DO NOT ignore or contradict it! Explicitly incorporate, confirm, and build upon what was already answered on the thread, add any senior SME technical oversight needed, and address any remaining open items.
3. Ground your reply directly in all verified facts, tags, specifications, decisions, meetings, and heuristics matched across the 9 layers.
4. Prepend your reply with "${twinSignature}: ".
5. If the message is strictly personal/social (lunch, dinner, weekend, non-work social chit-chat), reply EXACTLY with:
"i am an AI representative and not authorised to reply personal messsages."`;

      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 1200,
        messages: [
          {
            role: "system",
            content: systemContent,
          },
          {
            role: "user",
            content: `Recent Conversation Turns:\n${fullConversationContext || "None"}\n\nIncoming Message from ${senderName} (${channel}): "${messageText}"`,
          },
        ],
      });

      replyText = res.choices[0]?.message?.content?.trim() || "";
    } catch (err: any) {
      logger.warn({ err: err?.message }, "LLM Context Verification response generation fallback");
    }
  }

  if (!replyText) {
    if (hierarchy.tier1Emails.length > 0 && hierarchy.tier1Emails[0].isSameThread) {
      const latestThread = hierarchy.tier1Emails[hierarchy.tier1Emails.length - 1];
      replyText = `${twinSignature}: Following up on the thread "${latestThread.subject}" (including update from ${latestThread.sender}): ${latestThread.body.slice(0, 260)}...`;
    } else if (hierarchy.tier4Heuristics.length > 0) {
      const topRule = hierarchy.tier4Heuristics[0];
      replyText = `${twinSignature}: Based on established engineering heuristics for ${topRule.topic}: ${topRule.heuristic}`;
    } else if (hierarchy.tier5Sources.length > 0) {
      const topSource = hierarchy.tier5Sources[0];
      replyText = `${twinSignature}: Based on ${topSource.title}: ${topSource.snippet.slice(0, 200)}...`;
    } else if (hierarchy.tier7Decisions.length > 0) {
      const topDecision = hierarchy.tier7Decisions[0];
      replyText = `${twinSignature}: Regarding ${topDecision.title}, the approved engineering recommendation is: ${topDecision.recommendation}`;
    } else if (isLLMFallback) {
      replyText = `${twinSignature}: [Draft generated via LLM First-Principles Reasoning - No direct internal mailbox or project records found] Based on general ASME B31.3 piping engineering principles, further design review is recommended.`;
    } else {
      replyText = `${twinSignature}: I have received your message and cross-checked all 9 layers of our project records and engineering knowledge base. I will follow up with the owner to confirm the latest update.`;
    }
  }

  if (
    detectedProject &&
    (replyText.toLowerCase().includes("calendar invite") ||
      replyText.toLowerCase().includes("meeting coordination confirmed") ||
      replyText.toLowerCase().includes("meeting confirmed") ||
      replyText.toLowerCase().includes("scheduled for"))
  ) {
    const timeMatches =
      messageText.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|AM|PM)|\btoday\b|\btomorrow\b)/gi) ||
      combinedText.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|AM|PM)|\btoday\b|\btomorrow\b)/gi);
    const timeMentioned = timeMatches ? timeMatches.join(" ") : "today";
    const emailMatches =
      messageText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ||
      combinedText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ||
      [];
    const attendeeList = Array.from(
      new Set([...emailMatches, ...(senderEmail ? [senderEmail] : []), "deepak.paranjape@kentplc.com"]),
    );

    await dispatchCalendarMeetingInvite({
      projectNumber: detectedProject,
      timeText: timeMentioned,
      attendees: attendeeList,
      topic: "Technical Review & Construction Drawings / RFI Closures",
      workspaceId,
    }).catch((err) => {
      logger.warn({ err: err?.message }, "Background calendar invite dispatch error");
    });
  }

  const matchedContextSummary = isLLMFallback
    ? "No direct 9-layer hierarchy records found. Triggered LLM API First-Principles Fallback."
    : `9-Layer Hierarchy Verified (All Dates): Layer1-Inbox(${hierarchy.tier1Emails.length}), Layer2-Sent(${hierarchy.tier2SentEmails.length}), Layer3-Teams(${hierarchy.tier2Teams.length}), Layer4-Zoom(${hierarchy.tier3Zoom.length}), Layer5-Heuristics(${hierarchy.matchedHeuristicsCount ?? hierarchy.tier4Heuristics.length}), Layer6-Sources(${hierarchy.tier5Sources.length}), Layer7-Meetings(${hierarchy.tier6Meetings.length}), Layer8-Decisions(${hierarchy.tier7Decisions.length}), Layer9-Delegation(${hierarchy.tier8DelegationRules.length})`;

  return {
    replyText,
    category: detectedProject ? "project_status" : "technical_engineering",
    projectIdentified: detectedProject,
    isLLMFallback,
    evidencePillars: {
      emailsChecked: hierarchy.tier1Emails.length + hierarchy.tier2SentEmails.length,
      chatsChecked: hierarchy.tier2Teams.length + hierarchy.tier3Zoom.length,
      knowledgeBankChecked: hierarchy.tier5Sources.length + hierarchy.tier7Decisions.length,
      heuristicsChecked: hierarchy.tier4Heuristics.length,
    },
    hierarchyEvidence: hierarchy,
    matchedContextSummary,
  };
}

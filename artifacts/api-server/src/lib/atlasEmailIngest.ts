import { and, desc, eq } from "drizzle-orm";
import {
  atlasActivityTable,
  atlasEmailDraftsTable,
  atlasSentEmailsTable,
  atlasTwinPreferencesTable,
  db,
} from "@workspace/db";
import { getLLMConfig } from "./atlasLLM.js";
import { gather8TierHierarchyContext, format8TierHierarchyPrompt } from "./contextVerificationEngine.js";

interface DraftGenerationResult {
  twinDraftResponse: string;
  reasoning: string;
  confidence: number;
  isLLMFallback?: boolean;
}

export interface GenerateDraftOptions {
  excludeDraftId?: string;
  referenceDate?: Date | string | null;
}

function extractFirstName(sender: string): string {
  const clean = sender.split("<")[0].replace(/["']/g, "").trim();
  const first = clean.split(" ")[0];
  return first || clean || "Colleague";
}

export async function generateDraftReply(
  workspaceId: string,
  sender: string,
  subject: string,
  incomingBody: string,
  styleExamples: string[] = [],
  options?: GenerateDraftOptions,
): Promise<DraftGenerationResult> {
  // Load active twin preferences / signature for this workspace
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

  // Gather complete 9-layer hierarchy context across ALL dates and times (including colleague replies & subsequent thread updates!)
  const hierarchy = await gather8TierHierarchyContext(workspaceId, incomingBody, sender, undefined, {
    subject,
    excludeDraftId: options?.excludeDraftId,
    referenceDate: options?.referenceDate ?? null,
  });

  // If no style examples were supplied by desktop COM, automatically use Sent Items from Layer 2 / DB so voice is preserved everywhere (including cloud)
  let effectiveStyleExamples = styleExamples.filter((s) => s && s.trim().length > 30);
  if (effectiveStyleExamples.length === 0) {
    if (hierarchy.tier2SentEmails.length > 0) {
      effectiveStyleExamples = hierarchy.tier2SentEmails
        .map((s) => s.body)
        .filter((b) => b.length > 40)
        .slice(0, 4)
        .map((b) => b.slice(0, 600));
    } else {
      try {
        const recentSent = await db
          .select({ sentBody: atlasSentEmailsTable.sentBody })
          .from(atlasSentEmailsTable)
          .where(eq(atlasSentEmailsTable.workspaceId, workspaceId))
          .orderBy(desc(atlasSentEmailsTable.sentAt))
          .limit(4);
        effectiveStyleExamples = recentSent
          .map((s) => s.sentBody)
          .filter((b) => b && b.length > 40)
          .map((b) => b.slice(0, 600));
      } catch (_) {}
    }
  }

  // Only treat as zero-context fallback when NONE of the 8 content layers matched any record
  const totalContentMatches = hierarchy.totalContentMatches ?? 0;
  const isLLMFallback = totalContentMatches === 0;

  let twinDraftResponse = "";
  let reasoning = "";
  let confidence = 0.88;

  const llm = getLLMConfig();
  const firstName = extractFirstName(sender);
  const ownerName = twinSignature.replace(/'s AI Representative.*$/i, "").trim() || "Deepak Paranjape";
  const targetEmailTimestamp = options?.referenceDate
    ? new Date(options.referenceDate).toISOString().replace("T", " ").slice(0, 16) + " UTC"
    : "Unspecified";

  if (llm.isConfigured && llm.client) {
    try {
      const fallbackNotice = isLLMFallback
        ? `\nZERO-CONTEXT LLM API FALLBACK NOTICE:
No direct matching records or heuristics were found across any of the 9 workspace layers.
Use first-principles engineering reasoning and professional oil & gas piping SME practices (ASME B31.3 / API 570) to formulate the response.
Prepend the draft response body with:
${twinSignature}: [Draft generated via LLM First-Principles Reasoning - No direct internal mailbox or project records found]\n`
        : "";

      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 2400,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are ${twinSignature}. The owner (${ownerName}) is a 35-year Senior Oil & Gas Piping Engineering Subject Matter Expert (SME) and Lead Engineer at Kent PLC.
${fallbackNotice}

${format8TierHierarchyPrompt(hierarchy)}

Your mission is to read the target corporate email AND ALL RELATED DATA ACROSS ALL 9 LAYERS (irrespective of date and time—past, concurrent, AND subsequent replies/updates!) to draft a THOROUGHLY INFORMED, CONTEXTUALLY ACCURATE, and COHESIVE response.

MANDATORY 9-LAYER CROSS-TIMELINE VERIFICATION & SYNTHESIS INSTRUCTIONS:
Check and synthesize all 9 layers in strict precedence order across the entire timeline (irrespective of date & time):
1) LAYER 1 — Outlook Received Emails & Colleague Thread Replies:
   - Inspect ALL emails in the same thread or on the same topic/subject, whether received BEFORE, ON, or AFTER the target email's date (${targetEmailTimestamp}).
   - CRITICAL COLLEAGUE REPLY CHECK: Pay special attention to emails marked ⚡ [SAME THREAD — SUBSEQUENT REPLY / COLLEAGUE UPDATE SENT AFTER TARGET EMAIL] or [RELATED TOPIC — SUBSEQUENT EMAIL].
   - If a colleague or project team member has ALREADY replied to this email (for example, an email arrived earlier and a colleague replied yesterday or today with data, clarifications, drawings, or confirmation), you MUST read and incorporate their reply!
   - Do NOT write a blind reply that ignores what your colleague already answered! Instead:
     * Explicitly acknowledge / align with your colleague's response where appropriate (e.g., "Further to [Colleague Name]'s reply..." or "Building on the details shared by [Colleague Name]...").
     * Confirm technical concurrence, add senior Piping SME engineering review/qualifiers or missing details from the other layers, and address any open questions or sign-off still needed from ${ownerName}.
2) LAYER 2 — Outlook Sent Items:
   - Check ${ownerName}'s own sent emails on this subject/topic (both prior AND subsequent sent replies). Ensure 100% consistency with any commitments, clarifications, or positions ${ownerName} has already communicated, and match ${ownerName}'s authentic tone.
3) LAYER 3 — Microsoft Teams Chats & DMs:
   - Incorporate any relevant context, clarifications, or agreements from Teams messages on this topic across any date/time.
4) LAYER 4 — Zoom Meeting Chats & Live Call Transcripts:
   - Incorporate any relevant Zoom discussion points or live meeting Q&A transcripts on this topic.
5) LAYER 5 — Knowledge & Golden Engineering Heuristics:
   - Ground technical piping assessments strictly in ${ownerName}'s matched golden piping heuristics (ASME B31.3, B16.5, API 570, NACE MR0175, stress/nozzle loads, isolation, constructability). Never force unrelated heuristics onto non-technical emails.
6) LAYER 6 — Sources & Project Specifications / Documents:
   - Cross-reference matched project documents, specifications, tag lists, and engineering notes regardless of document date.
7) LAYER 7 — Meetings Data, Briefing Notes & Action Items:
   - Reference relevant scheduled/past meetings, recorded meeting notes, contributions, and open/completed action items.
8) LAYER 8 — Formal Engineering Decisions Log:
   - Adhere strictly to approved engineering decisions, recommendations, and trade-offs recorded for this topic/project.
9) LAYER 9 — Delegation Rules & Governance Boundaries:
   - Respect discipline scope boundaries, risk levels, and human approval governance.

RULES FOR DRAFTING:
1. Address the sender naturally (e.g. "Dear ${firstName}," or "Hi ${firstName},") while staying mindful of the full thread audience if colleagues have participated.
2. Integrate ALL relevant facts discovered across the 9 layers (project/job numbers, line/valve/equipment tags, colleague replies, prior sent emails, Teams/Zoom updates, specs, meetings, decisions, and SME rules) into a clear, logical, executive-grade response.
3. Keep the tone professional, senior, calm, pragmatic, and courteous, signing off naturally:
   Best regards,
   ${ownerName}
   Senior Piping Engineering Specialist | Kent

${effectiveStyleExamples.length ? `${ownerName}'s actual writing style examples from Sent Items:\n${effectiveStyleExamples.map((s, i) => `--- Style Example ${i + 1} ---\n${s}`).join("\n")}\n` : ""}

Respond with valid JSON:
{
  "draftResponse": "Complete, polished, well-informed response email ready for executive review",
  "reasoning": "Detailed 9-layer verification summary explicitly citing all matched emails/colleague replies (with dates & senders), Sent Items, Teams/Zoom chats, Heuristics, Sources, Meetings, and Decisions synthesized into this reply",
  "confidence": 0.95
}`,
          },
          {
            role: "user",
            content: `Target Email Received At: ${targetEmailTimestamp}
From: ${sender}
Subject: ${subject}
Message Body:
${incomingBody}`,
          },
        ],
      });

      const raw = res.choices[0]?.message?.content;
      if (raw) {
        const parsed = JSON.parse(raw);
        twinDraftResponse = parsed.draftResponse || "";
        reasoning = parsed.reasoning || "";
        confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0.92;
      }
    } catch (err: any) {
      console.warn("AI Email draft generation error:", err?.message || err);
    }
  }

  // Contextual fallback if LLM API is temporarily unreachable
  if (!twinDraftResponse) {
    const subsequentThreadReplies = hierarchy.tier1Emails.filter(
      (e) => e.isSameThread && e.temporalRelation === "subsequent_reply",
    );
    const allThreadNotes =
      subsequentThreadReplies.length > 0
        ? `\n\nFurther to the follow-up reply on this thread from ${subsequentThreadReplies[subsequentThreadReplies.length - 1].sender}, I have cross-checked the details against our project records and concur with proceeding accordingly.`
        : "";

    const lowerSub = subject.toLowerCase();
    const lowerBody = incomingBody.toLowerCase();

    if (lowerSub.includes("license") || lowerBody.includes("autocad")) {
      twinDraftResponse = `Dear ${firstName},\n\nThank you for your email regarding the AutoCAD license request for the project.${allThreadNotes}\n\nI have noted the license requirements and will coordinate with our CAD/IT support lead to ensure the necessary license allocation is processed for the team.\n\nBest regards,\n${ownerName}\nSenior Piping Engineering Specialist | Kent`;
      reasoning = "Contextual fallback with 9-layer thread check: Identified software/AutoCAD license allocation request.";
      confidence = 0.85;
    } else if (lowerSub.includes("roster") || lowerSub.includes("aramco") || lowerBody.includes("forms")) {
      twinDraftResponse = `Dear ${firstName},\n\nThank you for the notification regarding the Saudi Aramco PMC LTA roster requirements.${allThreadNotes}\n\nI have received the instructions and will prepare the required documentation and updated CV template ahead of the deadline.\n\nBest regards,\n${ownerName}\nSenior Piping Engineering Specialist | Kent`;
      reasoning = "Contextual fallback with 9-layer thread check: Identified corporate/Aramco roster document submission requirement.";
      confidence = 0.85;
    } else if (lowerSub.includes("celebrating") || lowerSub.includes("win") || lowerBody.includes("start-up")) {
      twinDraftResponse = `Dear ${firstName},\n\nMany congratulations to you and the entire project execution team on the successful start-up and safe commissioning of this milestone.\n\nExcellent work by everyone involved.\n\nBest regards,\n${ownerName}\nSenior Piping Engineering Specialist | Kent`;
      reasoning = "Contextual fallback: Identified project milestone / celebration announcement.";
      confidence = 0.90;
    } else {
      twinDraftResponse = `Dear ${firstName},\n\nThank you for your email regarding "${subject}".${allThreadNotes}\n\nI have reviewed your inquiry alongside our project communications and technical records, and will share any additional engineering comments shortly.\n\nBest regards,\n${ownerName}\nSenior Piping Engineering Specialist | Kent`;
      reasoning = `Contextual fallback with 9-layer scan: Checked ${hierarchy.tier1Emails.length} related inbox email(s), ${hierarchy.tier2SentEmails.length} sent item(s), ${hierarchy.tier2Teams.length} Teams message(s), and ${hierarchy.tier4Heuristics.length} heuristic(s).`;
      confidence = 0.80;
    }
  }

  return { twinDraftResponse, reasoning, confidence, isLLMFallback };
}

export function cleanHtml(text: string): string {
  if (!text) return "";
  if (/<[a-z][\s\S]*>/i.test(text)) {
    return text
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<head[\s\S]*?<\/head>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join("\n")
      .trim();
  }
  return text.trim();
}

export function normalizeEmailDedupText(val: string | null | undefined, maxLen = 200): string {
  return cleanHtml(val || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Generates stable deduplication keys for an incoming email so the same message
 * is NEVER ingested twice across Desktop Outlook COM, MS Graph Cloud Sync, or manual API calls,
 * while still preserving distinct replies in the same email thread.
 */
export function buildEmailDedupKeys(
  sender: string,
  subject: string,
  body: string,
  receivedAt?: Date | string | null,
): string[] {
  const normSender = (sender || "").toLowerCase().replace(/\s+/g, " ").trim();
  const normSubject = (subject || "no subject").toLowerCase().replace(/\s+/g, " ").trim();
  const normBodyPrefix = normalizeEmailDedupText(body, 180);

  const keys: string[] = [
    `body:::${normSender}:::${normSubject}:::${normBodyPrefix}`,
  ];

  if (receivedAt) {
    const parsed = new Date(receivedAt);
    if (!Number.isNaN(parsed.getTime())) {
      // Round to the nearest minute so millisecond/timezone formatting differences never cause duplicates
      const minuteBucket = Math.floor(parsed.getTime() / 60_000);
      keys.push(`time:::${normSender}:::${normSubject}:::${minuteBucket}`);
    }
  }

  return keys;
}

export async function loadWorkspaceEmailDedupKeys(workspaceId: string): Promise<Set<string>> {
  const existing = await db
    .select({
      sender: atlasEmailDraftsTable.sender,
      subject: atlasEmailDraftsTable.subject,
      incomingBody: atlasEmailDraftsTable.incomingBody,
      createdAt: atlasEmailDraftsTable.createdAt,
    })
    .from(atlasEmailDraftsTable)
    .where(eq(atlasEmailDraftsTable.workspaceId, workspaceId));

  const keySet = new Set<string>();
  for (const row of existing) {
    for (const k of buildEmailDedupKeys(row.sender, row.subject, row.incomingBody, row.createdAt)) {
      keySet.add(k);
    }
  }
  return keySet;
}

export async function processIncomingEmail(
  workspaceId: string,
  userId: string,
  sender: string,
  subject: string,
  incomingBody: string,
  styleExamples: string[] = [],
  generateDraft: boolean = false,
  receivedAt?: Date | string | null,
  knownDedupKeys?: Set<string>,
): Promise<typeof atlasEmailDraftsTable.$inferSelect & { skippedDuplicate?: boolean }> {
  const cleanedBody = cleanHtml(incomingBody);
  const effectiveDate = receivedAt && !Number.isNaN(new Date(receivedAt).getTime()) ? new Date(receivedAt) : new Date();
  const candidateKeys = buildEmailDedupKeys(sender, subject, cleanedBody, effectiveDate);

  // Fast in-memory dedup check when caller passes workspace key set, or DB-backed check when called directly
  if (knownDedupKeys) {
    if (candidateKeys.some((k) => knownDedupKeys.has(k))) {
      const [existingRow] = await db
        .select()
        .from(atlasEmailDraftsTable)
        .where(
          and(
            eq(atlasEmailDraftsTable.workspaceId, workspaceId),
            eq(atlasEmailDraftsTable.sender, sender),
            eq(atlasEmailDraftsTable.subject, subject),
          ),
        )
        .orderBy(desc(atlasEmailDraftsTable.createdAt))
        .limit(1);
      if (existingRow) {
        return { ...existingRow, skippedDuplicate: true };
      }
    }
  } else {
    const existingForSubject = await db
      .select()
      .from(atlasEmailDraftsTable)
      .where(
        and(
          eq(atlasEmailDraftsTable.workspaceId, workspaceId),
          eq(atlasEmailDraftsTable.subject, subject),
        ),
      );
    for (const row of existingForSubject) {
      const rowKeys = buildEmailDedupKeys(row.sender, row.subject, row.incomingBody, row.createdAt);
      if (candidateKeys.some((k) => rowKeys.includes(k))) {
        return { ...row, skippedDuplicate: true };
      }
    }
  }

  let twinDraftResponse = "";
  let reasoning: string | null = null;
  let confidence: number | null = null;
  let isLLMFallback = false;
  let initialStatus = "ingested";

  if (generateDraft) {
    const draftRes = await generateDraftReply(
      workspaceId,
      sender,
      subject,
      cleanedBody,
      styleExamples,
      { referenceDate: effectiveDate },
    );
    twinDraftResponse = draftRes.twinDraftResponse;
    reasoning = draftRes.reasoning;
    confidence = draftRes.confidence;
    isLLMFallback = Boolean(draftRes.isLLMFallback);
    initialStatus = "pending_authorization";
  }

  const [draft] = await db
    .insert(atlasEmailDraftsTable)
    .values({
      workspaceId,
      sender,
      subject,
      incomingBody: cleanedBody,
      twinDraftResponse,
      reasoning,
      confidence,
      isLLMFallback,
      status: initialStatus,
      authorizedAt: null,
      createdAt: effectiveDate,
    })
    .returning();

  if (knownDedupKeys) {
    for (const k of candidateKeys) knownDedupKeys.add(k);
  }

  await db.insert(atlasActivityTable).values({
    workspaceId,
    userId,
    action: generateDraft ? "ingested_email_draft" : "ingested_email",
    recordType: "email_draft",
    recordId: draft.id,
  });

  return draft;
}

export async function regenerateEmailDraft(
  workspaceId: string,
  draftId: string,
  styleExamples: string[] = [],
): Promise<typeof atlasEmailDraftsTable.$inferSelect | null> {
  const [draft] = await db
    .select()
    .from(atlasEmailDraftsTable)
    .where(and(eq(atlasEmailDraftsTable.id, draftId), eq(atlasEmailDraftsTable.workspaceId, workspaceId)));

  if (!draft) return null;

  const { twinDraftResponse, reasoning, confidence, isLLMFallback } = await generateDraftReply(
    workspaceId,
    draft.sender,
    draft.subject,
    draft.incomingBody,
    styleExamples,
    {
      excludeDraftId: draft.id,
      referenceDate: draft.createdAt,
    },
  );

  const [updated] = await db
    .update(atlasEmailDraftsTable)
    .set({
      twinDraftResponse,
      reasoning,
      confidence,
      isLLMFallback: Boolean(isLLMFallback),
      status: "pending_authorization",
    })
    .where(and(eq(atlasEmailDraftsTable.id, draftId), eq(atlasEmailDraftsTable.workspaceId, workspaceId)))
    .returning();

  return updated;
}

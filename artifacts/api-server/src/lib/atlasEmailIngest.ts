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
import { extractAndRecordChangeControlFromEmail } from "./changeControlExtractor.js";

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
10) LAYER 10 — Change Control Register (Change Orders, VOs, MOCs, TQs, RFIs, Deviations & Auto-Parsed MOMs):
   - Cite exact Ref Numbers (e.g. RFI-000104, VO-014, MOC-007, MOM references), Revision, Status, and Cost/Schedule Impact.
   - CRITICAL COMMERCIAL & SCOPE GUARDRAIL: If an incoming request impacts baseline scope, engineering manhours, fabrication/material, or matches an open/pending Variation Order or MOC, explicitly flag that formal Change Order / VO / MOC approval is required before execution!

RULES FOR DRAFTING:
1. Address the sender naturally (e.g. "Dear ${firstName}," or "Hi ${firstName},") while staying mindful of the full thread audience if colleagues have participated.
2. Write an ELABORATIVE, THOROUGH, EXECUTIVE-GRADE response—never a generic 2-line acknowledgment! Explicitly weave in ALL concrete facts discovered across the 9 layers (project/job numbers, line/valve/equipment tags, colleague replies with sender names & dates, prior sent commitments, Teams/Zoom discussions, matched ASME B31.3 / piping SME heuristics, project specifications, meeting notes/action items, formal engineering decisions, and delegation/governance limits).
3. Structure longer technical replies cleanly with clear paragraphs or bullet points (e.g., Technical Assessment, Thread/Action Alignment, Recommended Next Steps / Clarifications Needed).
4. Keep the tone professional, senior, calm, pragmatic, and courteous, signing off naturally:
   Best regards,
   ${ownerName}
   Senior Piping Engineering Specialist

${effectiveStyleExamples.length ? `${ownerName}'s actual writing style examples from Sent Items:\n${effectiveStyleExamples.map((s, i) => `--- Style Example ${i + 1} ---\n${s}`).join("\n")}\n` : ""}

Respond with valid JSON:
{
  "draftResponse": "Complete, elaborative, thoroughly grounded email reply ready for executive review (NO meta commentary inside draftResponse—put all rationale in the separate reasoning field)",
  "reasoning": "Structured 9-Layer Intelligence Rationale (displayed separately from the email). Break down clearly: (a) Context Extracted Per Active Layer (citing exact emails/colleague replies with dates & senders, Sent Items, Teams/Zoom chats, matched SME Heuristics by topic, Sources, Meetings, Decisions, and Delegation Rules), (b) Engineering Justification for each key point in the draft, and (c) Any missing information or governance sign-offs required.",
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

  // Rich 9-layer deterministic synthesis fallback when LLM API key is not configured or temporarily unreachable
  if (!twinDraftResponse) {
    const subsequentThreadReplies = hierarchy.tier1Emails.filter(
      (e) => e.isSameThread && e.temporalRelation === "subsequent_reply",
    );
    const priorThreadEmails = hierarchy.tier1Emails.filter((e) => !subsequentThreadReplies.includes(e));

    const bodySections: string[] = [];
    bodySections.push(`Dear ${firstName},`);
    bodySections.push(`Thank you for your email regarding "${subject}".`);

    if (subsequentThreadReplies.length > 0) {
      const latest = subsequentThreadReplies[subsequentThreadReplies.length - 1];
      const latestDate = latest.createdAt ? new Date(latest.createdAt).toLocaleDateString() : "recent";
      bodySections.push(
        `Further to the subsequent thread update from ${latest.sender} (${latestDate}), I have cross-checked the latest details against our project records and align with progressing accordingly.`,
      );
    } else if (priorThreadEmails.length > 0) {
      bodySections.push(
        `I have cross-referenced this with ${priorThreadEmails.length} related inbox correspondence record(s) (most recently "${priorThreadEmails[0].subject}" from ${priorThreadEmails[0].sender}).`,
      );
    }

    if (hierarchy.tier2SentEmails.length > 0) {
      const topSent = hierarchy.tier2SentEmails[0];
      bodySections.push(
        `In line with my prior outgoing correspondence ("${topSent.subject}"), please ensure all engineering deliverables remain consistent with our previously communicated position.`,
      );
    }

    if (hierarchy.tier4Heuristics.length > 0) {
      const topRules = hierarchy.tier4Heuristics
        .slice(0, 3)
        .map((h) => `• ${h.topic} (${h.domain || "Piping Engineering"}): ${h.heuristic || ""}`.trim())
        .filter((line) => line.length > 5);
      if (topRules.length > 0) {
        bodySections.push(`Key Piping Engineering Points to Observe:\n${topRules.join("\n")}`);
      }
    }

    if (hierarchy.tier2Teams.length > 0 || hierarchy.tier3Zoom.length > 0) {
      bodySections.push(
        `I have also noted the related discussion context from our ${hierarchy.tier2Teams.length > 0 ? "Microsoft Teams" : "live meeting"} threads and will confirm any remaining action items once reviewed.`,
      );
    }

    if (hierarchy.tier9ChangeControl && hierarchy.tier9ChangeControl.length > 0) {
      const ccBullets = hierarchy.tier9ChangeControl
        .slice(0, 3)
        .map(
          (cc) =>
            `• [${cc.recordType.toUpperCase()} ${cc.refNumber} — ${cc.status.toUpperCase()}${cc.costScheduleImpact === "commercial_vo_required" ? " | COMMERCIAL VO/CHANGE APPROVAL REQUIRED" : ""}]: ${cc.title}`,
        );
      bodySections.push(`Change Control, RFI & MOM References Checked:\n${ccBullets.join("\n")}`);
    }

    if (hierarchy.tier7Decisions.length > 0) {
      bodySections.push(
        `Reference Engineering Decision: "${hierarchy.tier7Decisions[0].title}" — ${hierarchy.tier7Decisions[0].recommendation || ""}`.trim(),
      );
    }

    bodySections.push(
      `Please let me know if any additional drawings, specifications, or clarifications are needed before finalizing.\n\nBest regards,\n${ownerName}\nSenior Piping Engineering Specialist`,
    );

    twinDraftResponse = bodySections.join("\n\n");

    const llmNotice = !llm.isConfigured
      ? `⚠️ AI Generative Model Not Configured on This Workstation: Open "Platform & Migration → AI Intelligence Engine" to enter your DeepSeek / OpenAI / Gemini API key (or Local Ollama URL) for full LLM-authored elaborative drafting.\n\n`
      : `⚠️ AI LLM API was temporarily unreachable (${llm.provider}/${llm.model}); synthesized directly from matched 9-layer workspace records.\n\n`;

    const rationaleLines: string[] = [
      `${llmNotice}10-Layer Context Verification Breakdown:`,
      `• Layer 1 (Received Inbox Threads): ${hierarchy.tier1Emails.length} matched email(s)${hierarchy.tier1Emails.length ? ` — e.g. "${hierarchy.tier1Emails[0].subject}" (${hierarchy.tier1Emails[0].sender})` : ""}`,
      `• Layer 2 (Sent Items & Commitments): ${hierarchy.tier2SentEmails.length} matched sent email(s)${hierarchy.tier2SentEmails.length ? ` — e.g. "${hierarchy.tier2SentEmails[0].subject}"` : ""}`,
      `• Layer 3 (Microsoft Teams Chats): ${hierarchy.tier2Teams.length} matched message(s)`,
      `• Layer 4 (Zoom / Live Call Transcripts): ${hierarchy.tier3Zoom.length} matched record(s)`,
      `• Layer 5 (SME Knowledge & Heuristics): ${hierarchy.tier4Heuristics.length} matched rule(s)${hierarchy.tier4Heuristics.length ? ` — ${hierarchy.tier4Heuristics.slice(0, 3).map((h) => h.topic).join("; ")}` : ""}`,
      `• Layer 6 (Sources & Specifications): ${hierarchy.tier5Sources.length} matched document(s)`,
      `• Layer 7 (Meetings & Action Items): ${hierarchy.tier6Meetings.length} matched meeting(s)`,
      `• Layer 8 (Engineering Decisions Log): ${hierarchy.tier7Decisions.length} matched decision(s)`,
      `• Layer 9 (Delegation Rules & Governance): ${hierarchy.tier8DelegationRules.length} applicable boundary rule(s) — Executive Safety Ceiling active (human approval required).`,
      `• Layer 10 (Change Orders, VOs, MOCs, TQs, RFIs & MOMs): ${(hierarchy.tier9ChangeControl || []).length} matched control record(s)${(hierarchy.tier9ChangeControl || []).length ? ` — ${(hierarchy.tier9ChangeControl || []).slice(0, 3).map((c) => `${c.refNumber} (${c.recordType.toUpperCase()}, ${c.status})`).join("; ")}` : ""}`,
    ];

    reasoning = rationaleLines.join("\n");
    confidence = totalContentMatches > 0 ? 0.84 : 0.72;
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

  // Automatically extract Layer 10 Change Orders, VOs, MOCs, TQs, RFIs, Deviations & MOMs on every ingested email (Web & Desktop)
  try {
    await extractAndRecordChangeControlFromEmail(workspaceId, {
      id: draft.id,
      sender,
      subject,
      body: cleanedBody,
      receivedAt: effectiveDate,
    });
  } catch {}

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

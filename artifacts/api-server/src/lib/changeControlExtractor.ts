import { and, eq } from "drizzle-orm";
import {
  atlasChangeControlTable,
  atlasEmailDraftsTable,
  db,
} from "@workspace/db";
import {
  extractTextFromDocxBase64,
  extractTextFromPdfBase64,
} from "./knowledgeHubEngine.js";

export type ChangeControlRecordType =
  | "change_order"
  | "variation_order"
  | "moc"
  | "tq"
  | "rfi"
  | "deviation"
  | "mom";

export interface ExtractedChangeControlCandidate {
  recordType: ChangeControlRecordType;
  refNumber: string;
  title: string;
  revision: string;
  status: "open" | "under_review" | "approved" | "rejected" | "closed";
  discipline: string;
  projectCode: string | null;
  linkedTags: string[];
  summary: string;
  impactScope: string | null;
  costScheduleImpact: "none" | "low" | "medium" | "high" | "commercial_vo_required";
  actionOwner: string | null;
  attachmentName?: string | null;
}

export interface EmailAttachmentText {
  filename: string;
  text: string;
}

function cleanSnippet(text: string, maxLen = 650): string {
  return (text || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function extractTagsFromText(text: string): string[] {
  const tags = new Set<string>();
  const patterns = [
    /\bWL#?\s*\d{4,7}\b/gi,
    /\b\d{1,2}["']?-[A-Z]{1,4}-\d{3,6}(?:-[A-Z0-9]+)?\b/g,
    /\b(?:PSV|PRV|SDV|BDV|MOV|XV|PCV|FCV|LCV|TCV|P|V|E|K|C|R|T|F)-\d{3,5}[A-Z]?\b/g,
    /\b(?:BPO-W-BTAP(?:-[A-Z0-9 ]{2,10})?|5884|5333|5533)\b/gi,
  ];
  for (const pat of patterns) {
    const matches = text.match(pat) || [];
    for (const m of matches) {
      const cleaned = m.trim().replace(/\s+/g, " ");
      if (cleaned.length >= 3 && tags.size < 12) tags.add(cleaned);
    }
  }
  return Array.from(tags);
}

function detectProjectCode(text: string): string | null {
  const m =
    text.match(/\b(BPO-W-BTAP-BOP\s*2X|BPO-W-BTAP|XOM-BOP2|Project\s*\d{4,5}|5884|5333|5533)\b/i);
  return m ? m[1].trim() : null;
}

function detectRevision(text: string): string {
  const m = text.match(/\bRev(?:ision)?[\s.:_-]*([A-Z0-9]{1,3})\b/i);
  return m ? `Rev ${m[1].toUpperCase()}` : "Rev 0";
}

function detectStatus(text: string): "open" | "under_review" | "approved" | "rejected" | "closed" {
  const lower = text.toLowerCase();
  if (/\b(closed|completed|resolved|superseded)\b/.test(lower)) return "closed";
  if (/\b(rejected|declined|not approved)\b/.test(lower)) return "rejected";
  if (/\b(approved|endorsed|accepted|signed off)\b/.test(lower)) return "approved";
  if (/\b(under review|for review|reviewing|awaiting|pending approval|submitted)\b/.test(lower)) return "under_review";
  return "open";
}

function detectCostScheduleImpact(
  recordType: ChangeControlRecordType,
  text: string,
): "none" | "low" | "medium" | "high" | "commercial_vo_required" {
  const lower = text.toLowerCase();
  if (
    recordType === "variation_order" ||
    recordType === "change_order" ||
    /\b(variation order|change order|out of scope|additional scope|extra work|commercial impact|cost impact|man-?hour impact)\b/.test(
      lower,
    )
  ) {
    return "commercial_vo_required";
  }
  if (/\b(critical path|schedule delay|hold|material re-?order|fabrication impact|rework)\b/.test(lower)) {
    return "high";
  }
  if (/\b(revision|re-?issue|stress re-?check|support modification|elevation issue)\b/.test(lower)) {
    return "medium";
  }
  if (recordType === "mom") return "none";
  return "low";
}

function detectActionOwner(sender: string, text: string): string | null {
  const m = text.match(/\b(?:Action(?:\s*By|\s*Owner)?|Assigned\s*To|Responsible)\s*[:\-]\s*([A-Z][a-zA-Z .]{2,40})/);
  if (m && m[1]) return m[1].trim();
  const cleanSender = (sender || "").split("<")[0].replace(/["']/g, "").trim();
  return cleanSender || null;
}

/**
 * Inspects an email (subject, body, and any extracted text from MOM/RFI/CO attachments)
 * and returns a structured Change Control / RFI / TQ / MOC / VO / Deviation / MOM candidate
 * when engineering control signals are present.
 */
export function detectChangeControlFromEmail(input: {
  sender: string;
  subject: string;
  body: string;
  receivedAt?: Date | string | null;
  attachmentName?: string | null;
  attachmentText?: string | null;
}): ExtractedChangeControlCandidate | null {
  const subject = (input.subject || "").trim();
  const attachmentName = (input.attachmentName || "").trim();
  const combinedHeader = `${subject} ${attachmentName}`;
  const fullText = `${subject}\n${attachmentName}\n${input.body || ""}\n${input.attachmentText || ""}`;

  // 1. Check explicit structured reference numbers first (highest precision)
  const patterns: Array<{ type: ChangeControlRecordType; refRegex: RegExp; keywordRegex: RegExp; prefix: string }> = [
    {
      type: "rfi",
      refRegex: /\b([A-Z0-9]{2,8}-[A-Z0-9]{2,8}-RFI-\d{2,7}|RFI[-_#\s]*\d{2,7})\b/i,
      keywordRegex: /\b(rfi|request for information)\b/i,
      prefix: "RFI",
    },
    {
      type: "tq",
      refRegex: /\b([A-Z0-9]{2,8}-[A-Z0-9]{2,8}-TQ-\d{2,7}|TQ[-_#\s]*\d{2,7})\b/i,
      keywordRegex: /\b(technical query|tq[-_#\s]*\d+)\b/i,
      prefix: "TQ",
    },
    {
      type: "variation_order",
      refRegex: /\b([A-Z0-9]{2,8}-VO-\d{1,6}|VO[-_#\s]*\d{1,6})\b/i,
      keywordRegex: /\b(variation order|variation request|vo[-_#\s]*\d+)\b/i,
      prefix: "VO",
    },
    {
      type: "change_order",
      refRegex: /\b([A-Z0-9]{2,8}-CO-\d{1,6}|CO[-_#\s]*\d{1,6}|PCR[-_#\s]*\d{1,6}|CCN[-_#\s]*\d{1,6})\b/i,
      keywordRegex: /\b(change order|project change request|contract change notice|scope change)\b/i,
      prefix: "CO",
    },
    {
      type: "moc",
      refRegex: /\b([A-Z0-9]{2,8}-MOC-\d{1,6}|MOC[-_#\s]*\d{1,6})\b/i,
      keywordRegex: /\b(management of change|moc[-_#\s]*\d+)\b/i,
      prefix: "MOC",
    },
    {
      type: "deviation",
      refRegex: /\b([A-Z0-9]{2,8}-(?:DEV|CON|WVR)-\d{1,6}|(?:DEV|CON|WVR)[-_#\s]*\d{1,6})\b/i,
      keywordRegex: /\b(deviation request|technical deviation|concession request|spec(?:ification)? waiver)\b/i,
      prefix: "DEV",
    },
    {
      type: "mom",
      refRegex: /\b(MOM[-_#\s]*[A-Z0-9-]{3,18})\b/i,
      keywordRegex: /\b(minutes of meeting|meeting minutes|meeting notes|\bmom\b)\b/i,
      prefix: "MOM",
    },
  ];

  let matchedType: ChangeControlRecordType | null = null;
  let refNumber = "";

  for (const p of patterns) {
    const headerRef = combinedHeader.match(p.refRegex);
    if (headerRef && headerRef[1]) {
      matchedType = p.type;
      refNumber = headerRef[1].trim().toUpperCase().replace(/\s+/g, "-");
      break;
    }
  }

  if (!matchedType) {
    for (const p of patterns) {
      if (p.keywordRegex.test(combinedHeader)) {
        matchedType = p.type;
        const bodyRef = fullText.match(p.refRegex);
        if (bodyRef && bodyRef[1]) {
          refNumber = bodyRef[1].trim().toUpperCase().replace(/\s+/g, "-");
        } else {
          const d = input.receivedAt ? new Date(input.receivedAt) : new Date();
          const dateTag = !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : "2026";
          const slug = subject
            .replace(/^(re|fw|fwd)\s*:\s*/gi, "")
            .replace(/[^a-zA-Z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .toUpperCase()
            .slice(0, 22);
          refNumber = `${p.prefix}-${dateTag}-${slug || "AUTO"}`;
        }
        break;
      }
    }
  }

  if (!matchedType) return null;

  const cleanTitle = (attachmentName ? `${subject} [${attachmentName}]` : subject)
    .replace(/^(re|fw|fwd)\s*:\s*/gi, "")
    .trim()
    .slice(0, 220) || refNumber;

  const contentSource = (input.attachmentText || "").trim() || (input.body || "").trim();
  return {
    recordType: matchedType,
    refNumber,
    title: cleanTitle,
    revision: detectRevision(fullText),
    status: detectStatus(fullText),
    discipline: "Piping Engineering",
    projectCode: detectProjectCode(fullText),
    linkedTags: extractTagsFromText(fullText),
    summary: cleanSnippet(contentSource || cleanTitle, 800),
    impactScope: input.attachmentText ? cleanSnippet(input.attachmentText, 1200) : null,
    costScheduleImpact: detectCostScheduleImpact(matchedType, fullText),
    actionOwner: detectActionOwner(input.sender, fullText),
    attachmentName: attachmentName || null,
  };
}

/**
 * Idempotently inserts or updates an extracted Change Control / RFI / TQ / VO / MOC / MOM record.
 * Deduplicates strictly by (workspaceId, recordType, refNumber) so re-syncing never creates duplicates.
 */
export async function upsertChangeControlRecord(
  workspaceId: string,
  candidate: ExtractedChangeControlCandidate,
  sourceEmailId?: string | null,
): Promise<{ inserted: boolean; record: typeof atlasChangeControlTable.$inferSelect }> {
  const existing = await db
    .select()
    .from(atlasChangeControlTable)
    .where(
      and(
        eq(atlasChangeControlTable.workspaceId, workspaceId),
        eq(atlasChangeControlTable.recordType, candidate.recordType),
        eq(atlasChangeControlTable.refNumber, candidate.refNumber),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    const current = existing[0];
    const mergedTags = Array.from(new Set([...(current.linkedTags || []), ...(candidate.linkedTags || [])])).slice(0, 16);
    const shouldEnrichSummary = candidate.summary.length > (current.summary || "").length;
    const [updated] = await db
      .update(atlasChangeControlTable)
      .set({
        linkedTags: mergedTags,
        ...(shouldEnrichSummary ? { summary: candidate.summary } : {}),
        ...(candidate.impactScope && !current.impactScope ? { impactScope: candidate.impactScope } : {}),
        ...(candidate.attachmentName && !current.attachmentName ? { attachmentName: candidate.attachmentName } : {}),
        updatedAt: new Date(),
      })
      .where(eq(atlasChangeControlTable.id, current.id))
      .returning();
    return { inserted: false, record: updated };
  }

  const [created] = await db
    .insert(atlasChangeControlTable)
    .values({
      workspaceId,
      recordType: candidate.recordType,
      refNumber: candidate.refNumber,
      title: candidate.title,
      revision: candidate.revision,
      status: candidate.status,
      discipline: candidate.discipline,
      projectCode: candidate.projectCode,
      linkedTags: candidate.linkedTags,
      summary: candidate.summary,
      impactScope: candidate.impactScope,
      costScheduleImpact: candidate.costScheduleImpact,
      actionOwner: candidate.actionOwner,
      sourceEmailId: sourceEmailId || null,
      attachmentName: candidate.attachmentName || null,
      autoExtracted: true,
    })
    .returning();

  return { inserted: true, record: created };
}

export async function extractAndRecordChangeControlFromEmail(
  workspaceId: string,
  email: {
    id?: string | null;
    sender: string;
    subject: string;
    body: string;
    receivedAt?: Date | string | null;
    attachments?: EmailAttachmentText[];
  },
): Promise<{ createdCount: number; updatedCount: number }> {
  let createdCount = 0;
  let updatedCount = 0;

  // 1. Check email subject/body itself
  const mainCandidate = detectChangeControlFromEmail({
    sender: email.sender,
    subject: email.subject,
    body: email.body,
    receivedAt: email.receivedAt,
  });
  if (mainCandidate) {
    const res = await upsertChangeControlRecord(workspaceId, mainCandidate, email.id);
    if (res.inserted) createdCount++;
    else updatedCount++;
  }

  // 2. Check any parsed MOM / RFI / CO / MOC attachments
  for (const att of email.attachments || []) {
    if (!att.filename) continue;
    const attCandidate = detectChangeControlFromEmail({
      sender: email.sender,
      subject: email.subject,
      body: email.body,
      receivedAt: email.receivedAt,
      attachmentName: att.filename,
      attachmentText: att.text,
    });
    if (attCandidate) {
      const res = await upsertChangeControlRecord(workspaceId, attCandidate, email.id);
      if (res.inserted) createdCount++;
      else updatedCount++;
    }
  }

  return { createdCount, updatedCount };
}

/**
 * Scans all already-ingested Inbox emails in the workspace and populates Layer 10
 * (Change Orders, VOs, MOCs, TQs, RFIs, Deviations, and MOMs) idempotently.
 */
export async function scanWorkspaceInboxForChangeControl(workspaceId: string): Promise<{
  scannedEmails: number;
  created: number;
  updated: number;
}> {
  const emails = await db
    .select({
      id: atlasEmailDraftsTable.id,
      sender: atlasEmailDraftsTable.sender,
      subject: atlasEmailDraftsTable.subject,
      incomingBody: atlasEmailDraftsTable.incomingBody,
      createdAt: atlasEmailDraftsTable.createdAt,
    })
    .from(atlasEmailDraftsTable)
    .where(eq(atlasEmailDraftsTable.workspaceId, workspaceId));

  let created = 0;
  let updated = 0;
  for (const e of emails) {
    const res = await extractAndRecordChangeControlFromEmail(workspaceId, {
      id: e.id,
      sender: e.sender,
      subject: e.subject,
      body: e.incomingBody,
      receivedAt: e.createdAt,
    });
    created += res.createdCount;
    updated += res.updatedCount;
  }

  return { scannedEmails: emails.length, created, updated };
}

/**
 * Extracts readable text from an uploaded DOCX, PDF, TXT, or CSV file (base64)
 * and parses it into a structured Layer 10 Change Control / MOM record.
 */
export function extractTextFromChangeControlUpload(filename: string, base64Content: string): string {
  const lower = (filename || "").toLowerCase();
  if (lower.endsWith(".docx")) {
    return extractTextFromDocxBase64(base64Content);
  }
  if (lower.endsWith(".pdf")) {
    return extractTextFromPdfBase64(base64Content);
  }
  return Buffer.from(base64Content, "base64").toString("utf8").trim();
}

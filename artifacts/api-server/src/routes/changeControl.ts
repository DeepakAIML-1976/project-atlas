import { Router, type IRouter } from "express";
import { and, desc, eq } from "drizzle-orm";
import { atlasChangeControlTable, db } from "@workspace/db";
import { workspaceContext } from "../lib/atlas.js";
import {
  detectChangeControlFromEmail,
  extractTextFromChangeControlUpload,
  scanWorkspaceInboxForChangeControl,
  upsertChangeControlRecord,
  type ChangeControlRecordType,
} from "../lib/changeControlExtractor.js";

const router: IRouter = Router();

const VALID_TYPES: ChangeControlRecordType[] = [
  "change_order",
  "variation_order",
  "moc",
  "tq",
  "rfi",
  "deviation",
  "mom",
];

// GET /api/atlas/change-control
router.get("/atlas/change-control", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const typeFilter = typeof req.query.type === "string" ? req.query.type.trim().toLowerCase() : "";
  const statusFilter = typeof req.query.status === "string" ? req.query.status.trim().toLowerCase() : "";
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";

  const allRows = await db
    .select()
    .from(atlasChangeControlTable)
    .where(eq(atlasChangeControlTable.workspaceId, ctx.workspaceId))
    .orderBy(desc(atlasChangeControlTable.updatedAt), desc(atlasChangeControlTable.createdAt));

  const counts = {
    total: allRows.length,
    changeOrders: allRows.filter((r) => r.recordType === "change_order" || r.recordType === "variation_order").length,
    mocs: allRows.filter((r) => r.recordType === "moc").length,
    tqsAndRfis: allRows.filter((r) => r.recordType === "tq" || r.recordType === "rfi").length,
    deviations: allRows.filter((r) => r.recordType === "deviation").length,
    moms: allRows.filter((r) => r.recordType === "mom").length,
    commercialVoFlagged: allRows.filter((r) => r.costScheduleImpact === "commercial_vo_required").length,
  };

  let filtered = allRows;
  if (typeFilter && typeFilter !== "all") {
    if (typeFilter === "co_vo") {
      filtered = filtered.filter((r) => r.recordType === "change_order" || r.recordType === "variation_order");
    } else if (typeFilter === "tq_rfi") {
      filtered = filtered.filter((r) => r.recordType === "tq" || r.recordType === "rfi");
    } else {
      filtered = filtered.filter((r) => r.recordType === typeFilter);
    }
  }
  if (statusFilter && statusFilter !== "all") {
    filtered = filtered.filter((r) => r.status === statusFilter);
  }
  if (q) {
    filtered = filtered.filter((r) => {
      const hay = `${r.refNumber} ${r.title} ${r.summary} ${r.projectCode || ""} ${(r.linkedTags || []).join(" ")} ${r.actionOwner || ""} ${r.attachmentName || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  res.json({ records: filtered, counts });
});

// POST /api/atlas/change-control
router.post("/atlas/change-control", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const body = req.body || {};
  const recordType = VALID_TYPES.includes(body.recordType) ? (body.recordType as ChangeControlRecordType) : "change_order";
  const refNumber = String(body.refNumber || "").trim().toUpperCase();
  const title = String(body.title || "").trim();
  const summary = String(body.summary || "").trim();

  if (!refNumber || !title || !summary) {
    res.status(400).json({ error: "refNumber, title, and summary are required." });
    return;
  }

  const linkedTags = Array.isArray(body.linkedTags)
    ? body.linkedTags.map((t: unknown) => String(t).trim()).filter(Boolean)
    : typeof body.linkedTags === "string"
      ? body.linkedTags.split(",").map((t: string) => t.trim()).filter(Boolean)
      : [];

  const [created] = await db
    .insert(atlasChangeControlTable)
    .values({
      workspaceId: ctx.workspaceId,
      recordType,
      refNumber,
      title,
      revision: String(body.revision || "Rev 0").trim(),
      status: String(body.status || "open").trim(),
      discipline: String(body.discipline || "Piping Engineering").trim(),
      projectCode: body.projectCode ? String(body.projectCode).trim() : null,
      linkedTags,
      summary,
      impactScope: body.impactScope ? String(body.impactScope).trim() : null,
      costScheduleImpact: String(body.costScheduleImpact || "none").trim(),
      actionOwner: body.actionOwner ? String(body.actionOwner).trim() : null,
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      autoExtracted: false,
    })
    .returning();

  res.status(201).json(created);
});

// PATCH /api/atlas/change-control/:id
router.patch("/atlas/change-control/:id", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const id = String(req.params.id || "");
  const body = req.body || {};

  const updateFields: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof body.status === "string") updateFields.status = body.status.trim();
  if (typeof body.revision === "string") updateFields.revision = body.revision.trim();
  if (typeof body.title === "string") updateFields.title = body.title.trim();
  if (typeof body.summary === "string") updateFields.summary = body.summary.trim();
  if (typeof body.impactScope === "string") updateFields.impactScope = body.impactScope.trim();
  if (typeof body.costScheduleImpact === "string") updateFields.costScheduleImpact = body.costScheduleImpact.trim();
  if (typeof body.actionOwner === "string") updateFields.actionOwner = body.actionOwner.trim();
  if (Array.isArray(body.linkedTags)) {
    updateFields.linkedTags = body.linkedTags.map((t: unknown) => String(t).trim()).filter(Boolean);
  }

  const [updated] = await db
    .update(atlasChangeControlTable)
    .set(updateFields)
    .where(and(eq(atlasChangeControlTable.id, id), eq(atlasChangeControlTable.workspaceId, ctx.workspaceId)))
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Change control record not found." });
    return;
  }

  res.json(updated);
});

// DELETE /api/atlas/change-control/:id
router.delete("/atlas/change-control/:id", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const id = String(req.params.id || "");
  await db
    .delete(atlasChangeControlTable)
    .where(and(eq(atlasChangeControlTable.id, id), eq(atlasChangeControlTable.workspaceId, ctx.workspaceId)));

  res.status(204).send();
});

// POST /api/atlas/change-control/scan-inbox
router.post("/atlas/change-control/scan-inbox", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  try {
    const result = await scanWorkspaceInboxForChangeControl(ctx.workspaceId);
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to scan inbox for Change Control & MOMs." });
  }
});

// POST /api/atlas/change-control/upload (DOCX / PDF / TXT / CSV MOM or Change Order document)
router.post("/atlas/change-control/upload", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { filename, base64Content, recordType: requestedType, refNumber: requestedRef, projectCode } = req.body || {};
  if (!filename || !base64Content) {
    res.status(400).json({ error: "filename and base64Content are required." });
    return;
  }

  try {
    const extractedText = extractTextFromChangeControlUpload(String(filename), String(base64Content));
    const autoDetected = detectChangeControlFromEmail({
      sender: ctx.ownerName || ctx.ownerEmail,
      subject: String(filename).replace(/\.[^.]+$/, ""),
      body: extractedText,
      attachmentName: String(filename),
      attachmentText: extractedText,
    });

    const recordType: ChangeControlRecordType = VALID_TYPES.includes(requestedType)
      ? requestedType
      : autoDetected?.recordType || "mom";

    const refNumber = String(requestedRef || autoDetected?.refNumber || `${recordType.toUpperCase()}-${new Date().toISOString().slice(0, 10)}`)
      .trim()
      .toUpperCase();

    const result = await upsertChangeControlRecord(ctx.workspaceId, {
      recordType,
      refNumber,
      title: autoDetected?.title || String(filename),
      revision: autoDetected?.revision || "Rev 0",
      status: autoDetected?.status || "open",
      discipline: "Piping Engineering",
      projectCode: projectCode ? String(projectCode).trim() : autoDetected?.projectCode || null,
      linkedTags: autoDetected?.linkedTags || [],
      summary: extractedText.slice(0, 900),
      impactScope: extractedText.slice(0, 2000),
      costScheduleImpact: autoDetected?.costScheduleImpact || (recordType === "variation_order" || recordType === "change_order" ? "commercial_vo_required" : "none"),
      actionOwner: autoDetected?.actionOwner || ctx.ownerName || null,
      attachmentName: String(filename),
    });

    res.status(201).json({
      success: true,
      inserted: result.inserted,
      record: result.record,
      extractedChars: extractedText.length,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Could not parse uploaded document." });
  }
});

export default router;

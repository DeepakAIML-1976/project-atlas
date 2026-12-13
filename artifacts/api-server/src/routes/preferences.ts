import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, atlasTwinPreferencesTable, atlasTwinsTable, atlasTwinFieldsTable } from "@workspace/db";
import { workspaceContext, getTwinDisplayName } from "../lib/atlas";
import {
  DEFAULT_MEETING_INTERACTION_POLICY,
  normalizeMeetingPolicy,
} from "../lib/meetingGuidelines.js";

const router: IRouter = Router();

// GET /api/atlas/preferences/rules
router.get("/atlas/preferences/rules", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const existing = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.ownerEmail, context.ownerEmail))
      .limit(1);

    if (existing.length > 0) {
      res.json({
        ...existing[0],
        meetingInteractionPolicy: normalizeMeetingPolicy(existing[0].meetingInteractionPolicy),
      });
      return;
    }

    // Default initialization if none exists yet
    const twinName = getTwinDisplayName(context.ownerName);
    const [newPref] = await db
      .insert(atlasTwinPreferencesTable)
      .values({
        workspaceId: context.workspaceId,
        ownerEmail: context.ownerEmail,
        ingestionKeywords: ["Alky Reactor", "Alky Flare", "5884", "5333"],
        allowedSenderEmails: [],
        excludedDomains: [],
        offlineCourtesyMessage: `I am ${twinName}, my twin is currently offline, I will make sure your message is replied once he is online.`,
        offlineCourtesyMode: "dms_and_mentions",
        signature: twinName,
        meetingInteractionPolicy: DEFAULT_MEETING_INTERACTION_POLICY as unknown as Record<string, unknown>,
      })
      .returning();

    res.json({
      ...newPref,
      meetingInteractionPolicy: normalizeMeetingPolicy(newPref.meetingInteractionPolicy),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to fetch preferences" });
  }
});

// PUT /api/atlas/preferences/rules
router.put("/atlas/preferences/rules", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const {
      ingestionKeywords,
      allowedSenderEmails,
      excludedDomains,
      offlineCourtesyMessage,
      offlineCourtesyMode,
      signature,
      ownerIsOnline,
      meetingInteractionPolicy,
    } = req.body;

    const existing = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.ownerEmail, context.ownerEmail))
      .limit(1);

    const twinName = getTwinDisplayName(context.ownerName);
    const nextPolicy = meetingInteractionPolicy
      ? normalizeMeetingPolicy(meetingInteractionPolicy)
      : existing.length > 0
        ? normalizeMeetingPolicy(existing[0].meetingInteractionPolicy)
        : DEFAULT_MEETING_INTERACTION_POLICY;

    if (existing.length > 0) {
      const [updated] = await db
        .update(atlasTwinPreferencesTable)
        .set({
          ingestionKeywords: Array.isArray(ingestionKeywords) ? ingestionKeywords : existing[0].ingestionKeywords,
          allowedSenderEmails: Array.isArray(allowedSenderEmails) ? allowedSenderEmails : existing[0].allowedSenderEmails,
          excludedDomains: Array.isArray(excludedDomains) ? excludedDomains : existing[0].excludedDomains,
          offlineCourtesyMessage: typeof offlineCourtesyMessage === "string" && offlineCourtesyMessage.trim() ? offlineCourtesyMessage.trim() : existing[0].offlineCourtesyMessage,
          offlineCourtesyMode: offlineCourtesyMode || existing[0].offlineCourtesyMode,
          signature: typeof signature === "string" && signature.trim() ? signature.trim() : existing[0].signature,
          ownerIsOnline: typeof ownerIsOnline === "boolean" ? ownerIsOnline : existing[0].ownerIsOnline,
          meetingInteractionPolicy: nextPolicy as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(atlasTwinPreferencesTable.id, existing[0].id))
        .returning();

      res.json({ ...updated, meetingInteractionPolicy: nextPolicy });
    } else {
      const [created] = await db
        .insert(atlasTwinPreferencesTable)
        .values({
          workspaceId: context.workspaceId,
          ownerEmail: context.ownerEmail,
          ingestionKeywords: Array.isArray(ingestionKeywords) ? ingestionKeywords : ["Alky Reactor", "Alky Flare", "5884", "5333"],
          allowedSenderEmails: Array.isArray(allowedSenderEmails) ? allowedSenderEmails : [],
          excludedDomains: Array.isArray(excludedDomains) ? excludedDomains : [],
          offlineCourtesyMessage: typeof offlineCourtesyMessage === "string" && offlineCourtesyMessage.trim() ? offlineCourtesyMessage.trim() : `I am ${twinName}, my twin is currently offline, I will make sure your message is replied once he is online.`,
          offlineCourtesyMode: offlineCourtesyMode || "dms_and_mentions",
          signature: typeof signature === "string" && signature.trim() ? signature.trim() : twinName,
          ownerIsOnline: typeof ownerIsOnline === "boolean" ? ownerIsOnline : false,
          meetingInteractionPolicy: nextPolicy as unknown as Record<string, unknown>,
        })
        .returning();

      res.json({ ...created, meetingInteractionPolicy: nextPolicy });
    }
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to update preferences" });
  }
});

// GET /api/atlas/meetings/guidelines
router.get("/atlas/meetings/guidelines", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const [pref] = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);

    const policy = normalizeMeetingPolicy(pref?.meetingInteractionPolicy);
    res.json({ guidelines: policy });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to load meeting guidelines" });
  }
});

// PUT /api/atlas/meetings/guidelines
router.put("/atlas/meetings/guidelines", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const policy = normalizeMeetingPolicy(req.body?.guidelines ?? req.body);

    const [existing] = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);

    if (existing) {
      await db
        .update(atlasTwinPreferencesTable)
        .set({
          meetingInteractionPolicy: policy as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(atlasTwinPreferencesTable.id, existing.id));
    } else {
      const twinName = getTwinDisplayName(context.ownerName);
      await db.insert(atlasTwinPreferencesTable).values({
        workspaceId: context.workspaceId,
        ownerEmail: context.ownerEmail,
        signature: twinName,
        meetingInteractionPolicy: policy as unknown as Record<string, unknown>,
      });
    }

    // Sync customInstructions into My Twin -> meetingBehavior so the Twin profile stays aligned
    try {
      const [twin] = await db
        .select()
        .from(atlasTwinsTable)
        .where(eq(atlasTwinsTable.workspaceId, context.workspaceId))
        .limit(1);
      if (twin && policy.customInstructions) {
        const [field] = await db
          .select()
          .from(atlasTwinFieldsTable)
          .where(
            and(
              eq(atlasTwinFieldsTable.twinId, twin.id),
              eq(atlasTwinFieldsTable.key, "meetingBehavior"),
            ),
          )
          .limit(1);
        if (field) {
          await db
            .update(atlasTwinFieldsTable)
            .set({
              value: policy.customInstructions,
              evidenceStatus: "confirmed",
              updatedAt: new Date(),
            })
            .where(eq(atlasTwinFieldsTable.id, field.id));
        }
      }
    } catch {}

    res.json({ success: true, guidelines: policy });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to save meeting guidelines" });
  }
});

export default router;

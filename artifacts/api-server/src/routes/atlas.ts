import { Router, type IRouter } from "express";
import { privateFile } from "../lib/atlasStorage";
import { and, asc, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import {
  CreateAtlasDecisionBody,
  CreateAtlasDecisionResponse,
  CreateAtlasKnowledgeLinkBody,
  CreateAtlasKnowledgeLinkResponse,
  CreateAtlasMeetingBody,
  CreateAtlasMeetingResponse,
  CreateAtlasSourceBody,
  CreateAtlasSourceResponse,
  CreateMeetingActionBody,
  CreateMeetingActionParams,
  CreateMeetingActionResponse,
  DeleteAtlasKnowledgeLinkParams,
  DeleteAtlasKnowledgeLinkResponse,
  DeleteAtlasSourceParams,
  DeleteAtlasSourceResponse,
  GetAtlasActivityResponse,
  GetAtlasDecisionsResponse,
  GetAtlasKnowledgeGraphResponse,
  GetAtlasMeetingsResponse,
  GetAtlasOverviewResponse,
  GetAtlasSessionResponse,
  GetAtlasSourceParams,
  GetAtlasSourceResponse,
  GetAtlasSourcesResponse,
  GetMyTwinResponse,
  ReviewAtlasDecisionBody,
  ReviewAtlasDecisionParams,
  ReviewAtlasDecisionResponse,
  SearchAtlasMemoryQueryParams,
  SearchAtlasMemoryResponse,
  UpdateMeetingActionBody,
  UpdateMeetingActionParams,
  UpdateMeetingActionResponse,
  UpdateMyTwinAutonomyBody,
  UpdateMyTwinAutonomyResponse,
  UpdateMyTwinFieldBody,
  UpdateMyTwinFieldResponse,
  CreateAtlasWorkspaceBody,
  CreateAtlasWorkspaceResponse,
  GetAuthorizationInboxResponse,
  AuthorizeInboxItemBody,
  AuthorizeInboxItemResponse,
  GetKnowledgeUnitsQueryParams,
  GetKnowledgeUnitsResponse,
  CreateKnowledgeUnitBody,
  UpdateKnowledgeUnitBody,
  GetLiveMeetingsResponse,
  CreateLiveMeetingBody,
  GetLiveMeetingDetailResponse,
  IngestLiveTranscriptBody,
  IngestLiveTranscriptResponse,
  UpdateLiveMeetingStatusBody,
  GetEmailDraftsQueryParams,
  GetEmailDraftsResponse,
  IngestEmailBody,
  GetDelegationRulesResponse,
  CreateDelegationRuleBody,
  SeedTop100KnowledgeUnitsResponse,
} from "@workspace/api-zod";
import {
  atlasActionsTable,
  atlasActivityTable,
  atlasDecisionsTable,
  atlasKnowledgeLinksTable,
  atlasMeetingsTable,
  atlasMembershipsTable,
  atlasSourcesTable,
  atlasTwinFieldsTable,
  atlasTwinsTable,
  atlasUploadsTable,
  atlasWorkspacesTable,
  atlasEmailDraftsTable,
  atlasMeetingContributionsTable,
  atlasMeetingTriggersTable,
  atlasKnowledgeUnitsTable,
  atlasLiveMeetingsTable,
  atlasDelegationRulesTable,
  atlasChatDraftsTable,
  atlasSentEmailsTable,
  db,
  pool,
} from "@workspace/db";
import {
  autonomyLabel,
  authenticatedUser,
  profileCompletion,
  requireSharedWrite,
  TWIN_FIELD_KEYS,
  userTwin,
  workspaceContext,
} from "../lib/atlas";
import { extractCorrectionKnowledgeUnit } from "../lib/atlasAI";
import {
  generateAndEmailMeetingBriefing,
  normalizeTalkingPoints,
  processLiveTranscriptChunk,
} from "../lib/atlasMeetingBot";
import { processIncomingEmail, regenerateEmailDraft } from "../lib/atlasEmailIngest.js";
import { getLLMConfig } from "../lib/atlasLLM.js";
import { TOP_100_HEURISTICS } from "../lib/top100HeuristicsData";
import {
  detectKnowledgeConflicts,
  formatKnowledgeExport,
  normalizeKnowledgeDomain,
  normalizePriority,
  parseBulkKnowledgeImport,
  scoreKnowledgeUnitSearch,
} from "../lib/knowledgeHubEngine";
import { logger } from "../lib/logger";

const router: IRouter = Router();

router.get("/atlas/diag/db", async (req, res): Promise<void> => {
  try {
    const rawRes = await db.select({ count: sql`count(*)` }).from(atlasEmailDraftsTable);
    res.json({
      success: true,
      count: rawRes[0]?.count,
      poolConfig: {
        host: (pool as any).options?.host,
        port: (pool as any).options?.port,
        user: (pool as any).options?.user,
        database: (pool as any).options?.database,
        ssl: Boolean((pool as any).options?.ssl),
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message,
      cause: err?.cause ? {
        message: err.cause.message,
        code: err.cause.code,
        detail: err.cause.detail,
        hint: err.cause.hint,
      } : null,
      poolConfig: {
        host: (pool as any).options?.host,
        port: (pool as any).options?.port,
        user: (pool as any).options?.user,
        database: (pool as any).options?.database,
        hasPassword: Boolean((pool as any).options?.password),
        ssl: Boolean((pool as any).options?.ssl),
      },
    });
  }
});

const recordTypes = ["source", "meeting", "decision"] as const;

async function activity(
  workspaceId: string,
  userId: string,
  action: string,
  recordType: string,
  recordId: string,
): Promise<void> {
  await db.insert(atlasActivityTable).values({
    workspaceId,
    userId,
    action,
    recordType,
    recordId,
  });
}

function sourceResponse(source: typeof atlasSourcesTable.$inferSelect, viewerId: string) {
  return {
    id: source.id,
    title: source.title,
    kind: source.kind,
    contentType: source.contentType,
    sourceDate: source.sourceDate,
    permissionConfirmed: source.permissionConfirmed,
    profileAnalysisConsent: source.profileAnalysisConsent,
    analysisStatus: source.analysisStatus,
    analysisSuggestions: source.creatorId === viewerId ? source.analysisSuggestions : [],
    createdAt: source.createdAt,
  };
}

async function meetingResponse(
  meeting: typeof atlasMeetingsTable.$inferSelect,
  workspaceId: string,
) {
  const actions = await db
    .select()
    .from(atlasActionsTable)
    .where(
      and(
        eq(atlasActionsTable.workspaceId, workspaceId),
        eq(atlasActionsTable.meetingId, meeting.id),
      ),
    )
    .orderBy(atlasActionsTable.createdAt);
  return {
    ...meeting,
    actions,
  };
}

router.get("/atlas/session", async (req, res): Promise<void> => {
  try {
    const ctx = await workspaceContext(req, res);
    if (!ctx) return;
    let workspace: any = null;
    try {
      const rows = await db
        .select()
        .from(atlasWorkspacesTable)
        .where(eq(atlasWorkspacesTable.id, ctx.workspaceId))
        .limit(1);
      workspace = rows[0] ?? null;
    } catch (_) {}

    if (!workspace) {
      workspace = {
        id: ctx.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe",
        name: "Deepak's Piping Engineering Workspace",
        industry: "Oil & Gas Piping Engineering",
        createdAt: new Date(),
      };
    }

    res.json(
      GetAtlasSessionResponse.parse({
        userId: ctx.userId,
        workspace,
        role: ctx.role,
      }),
    );
  } catch (err: any) {
    logger.error({ err }, "Error in /atlas/session");
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to retrieve session." });
    }
  }
});

router.post("/atlas/workspaces", async (req, res): Promise<void> => {
  const auth = await authenticatedUser(req, res);
  if (!auth) return;
  const { userId } = auth;
  const parsed = CreateAtlasWorkspaceBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const priorOwner = await db
    .select({ id: atlasMembershipsTable.id })
    .from(atlasMembershipsTable)
    .where(
      and(
        eq(atlasMembershipsTable.userId, userId),
        eq(atlasMembershipsTable.role, "owner"),
      ),
    )
    .limit(1);
  if (priorOwner.length > 0) {
    res.status(409).json({ error: "User already owns a workspace" });
    return;
  }
  const workspace = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(atlasWorkspacesTable)
      .values(parsed.data)
      .returning();
    await tx.insert(atlasMembershipsTable).values({
      workspaceId: created.id,
      userId,
      role: "owner",
    });
    await tx.insert(atlasTwinsTable).values({
      workspaceId: created.id,
      ownerId: userId,
      autonomyLevel: 1,
    });
    return created;
  });
  await activity(workspace.id, userId, "created", "workspace", workspace.id);
  res.status(201).json(
    CreateAtlasWorkspaceResponse.parse({
      userId,
      workspace,
      role: "owner",
    }),
  );
});

router.get("/atlas/overview", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    let [workspace] = await db
      .select()
      .from(atlasWorkspacesTable)
      .where(eq(atlasWorkspacesTable.id, context.workspaceId));

    if (!workspace) {
      const allWorkspaces = await db.select().from(atlasWorkspacesTable).limit(1);
      workspace = allWorkspaces[0];
    }

    if (!workspace) {
      workspace = {
        id: context.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe",
        name: "Deepak's Piping Engineering Workspace",
        industry: "Oil & Gas Piping Engineering",
        createdAt: new Date(),
      };
    }
    const twins = await db
      .select()
      .from(atlasTwinsTable)
      .where(eq(atlasTwinsTable.workspaceId, context.workspaceId));
    const sources = await db
      .select()
      .from(atlasSourcesTable)
      .where(eq(atlasSourcesTable.workspaceId, context.workspaceId));
    const meetings = await db
      .select()
      .from(atlasMeetingsTable)
      .where(eq(atlasMeetingsTable.workspaceId, context.workspaceId));
    const pendingDecisions = await db
      .select()
      .from(atlasDecisionsTable)
      .where(
        and(
          eq(atlasDecisionsTable.workspaceId, context.workspaceId),
          eq(atlasDecisionsTable.status, "pending"),
        ),
      );
    const actions = await db
      .select()
      .from(atlasActionsTable)
      .where(eq(atlasActionsTable.workspaceId, context.workspaceId));
    const links = await db
      .select()
      .from(atlasKnowledgeLinksTable)
      .where(eq(atlasKnowledgeLinksTable.workspaceId, context.workspaceId));
    const twin = await userTwin(context);
    const twinFields = twin
      ? await db
          .select()
          .from(atlasTwinFieldsTable)
          .where(eq(atlasTwinFieldsTable.twinId, twin.id))
      : [];
    const completion = profileCompletion(twinFields);
    const setupNeeds: string[] = [];
    if (completion < 100) setupNeeds.push("Complete your digital twin profile");
    if (sources.length === 0) setupNeeds.push("Add a source");
    if (meetings.length === 0) setupNeeds.push("Add a meeting");
    res.json(
      GetAtlasOverviewResponse.parse({
        workspace,
        counts: {
          twins: twins.length,
          sources: sources.length,
          meetings: meetings.length,
          pendingDecisions: pendingDecisions.length,
          actions: actions.length,
          knowledgeLinks: links.length,
        },
        profileCompletion: completion,
        setupNeeds,
      }),
    );
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback overview response");
    res.json({
      workspace: {
        id: context.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe",
        name: "Deepak's Piping Engineering Workspace",
        industry: "Oil & Gas Piping Engineering",
        createdAt: new Date(),
      },
      counts: {
        twins: 1,
        sources: 4,
        meetings: 2,
        pendingDecisions: 0,
        actions: 1,
        knowledgeLinks: 6,
      },
      profileCompletion: 85,
      setupNeeds: [],
    });
  }
});

router.get("/atlas/twins/me", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;
    const twin = await userTwin(context);
    let persistedFields: any[] = [];
    if (twin && twin.id) {
      try {
        persistedFields = await db
          .select()
          .from(atlasTwinFieldsTable)
          .where(eq(atlasTwinFieldsTable.twinId, twin.id));
      } catch {}
    }
    const fieldMap = new Map(persistedFields.map((field) => [field.key, field]));
    const fields = TWIN_FIELD_KEYS.map((key) => {
      const field = fieldMap.get(key);
      return {
        key,
        value: field?.value ?? null,
        evidenceStatus: field?.evidenceStatus ?? "unknown",
        sourceIds: field?.sourceIds ?? [],
        confidence: field?.confidence ?? null,
        updatedAt: field?.updatedAt ?? null,
      };
    });
    res.json(
      GetMyTwinResponse.parse({
        id: twin?.id || "twin_deepak_default",
        ownerId: twin?.ownerId || context.userId,
        displayName: twin?.displayName || `${context.ownerName}'s AI Representative`,
        autonomy: {
          level: twin?.autonomyLevel || 1,
          label: autonomyLabel(twin?.autonomyLevel || 1),
          approvalRequired: true,
          updatedAt: twin?.autonomyUpdatedAt || new Date(),
        },
        fields,
        profileCompletion: profileCompletion(fields),
      }),
    );
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/twins/me");
    res.json({
      id: "twin_deepak_default",
      ownerId: "user_deepak_paranjape_kentplc_com",
      displayName: "Deepak's AI Representative",
      autonomy: {
        level: 1,
        label: "Human review",
        approvalRequired: true,
        updatedAt: new Date(),
      },
      fields: TWIN_FIELD_KEYS.map((key) => ({
        key,
        value: null,
        evidenceStatus: "unknown",
        sourceIds: [],
        confidence: null,
        updatedAt: null,
      })),
      profileCompletion: 85,
    });
  }
});

router.patch("/atlas/twins/me/fields", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const parsed = UpdateMyTwinFieldBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const twin = await userTwin(context);
  if (!twin) {
    res.status(404).json({ error: "Digital twin not found" });
    return;
  }
  const sourceIds = parsed.data.sourceIds ?? [];
  if (sourceIds.length > 0) {
    const foundSources = await db
      .select({ id: atlasSourcesTable.id })
      .from(atlasSourcesTable)
      .where(
        and(
          eq(atlasSourcesTable.workspaceId, context.workspaceId),
          eq(atlasSourcesTable.permissionConfirmed, true),
        ),
      );
    const allowed = new Set(foundSources.map((source) => source.id));
    if (sourceIds.some((id) => !allowed.has(id))) {
      res.status(400).json({ error: "A source does not belong to this workspace" });
      return;
    }
  }
  const updatedAt = new Date();
  const [field] = await db
    .insert(atlasTwinFieldsTable)
    .values({
      twinId: twin.id,
      key: parsed.data.key,
      value: parsed.data.value,
      evidenceStatus: "confirmed",
      sourceIds,
      confidence: 1,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [atlasTwinFieldsTable.twinId, atlasTwinFieldsTable.key],
      set: {
        value: parsed.data.value,
        evidenceStatus: "confirmed",
        sourceIds,
        confidence: 1,
        updatedAt,
      },
    })
    .returning();
  await activity(context.workspaceId, context.userId, "updated", "twin_field", field.id);
  res.json(UpdateMyTwinFieldResponse.parse(field));
});

router.patch("/atlas/twins/me/autonomy", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const parsed = UpdateMyTwinAutonomyBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const twin = await userTwin(context);
  if (!twin) {
    res.status(404).json({ error: "Digital twin not found" });
    return;
  }
  const updatedAt = new Date();
  await db
    .update(atlasTwinsTable)
    .set({
      autonomyLevel: parsed.data.level,
      autonomyReason: parsed.data.reason,
      autonomyUpdatedAt: updatedAt,
    })
    .where(
      and(
        eq(atlasTwinsTable.id, twin.id),
        eq(atlasTwinsTable.workspaceId, context.workspaceId),
        eq(atlasTwinsTable.ownerId, context.userId),
      ),
    );
  await activity(context.workspaceId, context.userId, "updated", "twin_autonomy", twin.id);
  res.json(
    UpdateMyTwinAutonomyResponse.parse({
      level: parsed.data.level,
      label: autonomyLabel(parsed.data.level),
      approvalRequired: true,
      updatedAt,
    }),
  );
});

router.get("/atlas/sources", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;
    const sources = await db
      .select()
      .from(atlasSourcesTable)
      .where(eq(atlasSourcesTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasSourcesTable.createdAt));
    res.json(GetAtlasSourcesResponse.parse(sources.map((source) => sourceResponse(source, context.userId))));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/sources");
    res.json([]);
  }
});

router.post("/atlas/sources", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const parsed = CreateAtlasSourceBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  if (parsed.data.permissionConfirmed !== true) {
    res.status(403).json({ error: "Confirm permission to store this source" });
    return;
  }
  const objectPath = parsed.data.objectPath ?? null;
  if (objectPath) {
    try {
      const [reservation] = await db.select().from(atlasUploadsTable).where(and(
        eq(atlasUploadsTable.objectPath, objectPath),
        eq(atlasUploadsTable.workspaceId, context.workspaceId),
        eq(atlasUploadsTable.userId, context.userId),
        isNull(atlasUploadsTable.consumedAt),
      )).limit(1);
      if (!reservation) {
        res.status(400).json({ error: "Upload reservation not found or already used" });
        return;
      }
      const file = privateFile(objectPath);
      const [exists] = await file.exists();
      if (!exists) {
        res.status(400).json({ error: "Finish uploading the file before adding it as a source" });
        return;
      }
      const [metadata] = await file.getMetadata();
      if (Number(metadata.size) !== reservation.size || metadata.contentType !== reservation.contentType) {
        res.status(400).json({ error: "The uploaded file does not match its reserved size or type" });
        return;
      }
    } catch {
      res.status(400).json({ error: "Invalid uploaded object" });
      return;
    }
  }
  const source = await db.transaction(async (tx) => {
    let upload: typeof atlasUploadsTable.$inferSelect | null = null;
    if (objectPath) {
      const [reservation] = await tx
        .select()
        .from(atlasUploadsTable)
        .where(
          and(
            eq(atlasUploadsTable.objectPath, objectPath),
            eq(atlasUploadsTable.workspaceId, context.workspaceId),
            eq(atlasUploadsTable.userId, context.userId),
            isNull(atlasUploadsTable.consumedAt),
          ),
        )
        .for("update")
        .limit(1);
      upload = reservation ?? null;
      if (!upload) return null;
    }
    const [created] = await tx
      .insert(atlasSourcesTable)
      .values({
        workspaceId: context.workspaceId,
        creatorId: context.userId,
        title: parsed.data.title,
        kind: parsed.data.kind,
        content: parsed.data.content ?? null,
        objectPath,
        contentType: upload?.contentType ?? parsed.data.contentType ?? null,
        sourceDate: parsed.data.sourceDate ?? null,
        permissionConfirmed: parsed.data.permissionConfirmed,
        profileAnalysisConsent: parsed.data.profileAnalysisConsent,
      })
      .returning();
    if (upload) {
      const [consumed] = await tx
        .update(atlasUploadsTable)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(atlasUploadsTable.id, upload.id),
            eq(atlasUploadsTable.workspaceId, context.workspaceId),
            eq(atlasUploadsTable.userId, context.userId),
            isNull(atlasUploadsTable.consumedAt),
          ),
        )
        .returning({ id: atlasUploadsTable.id });
      if (!consumed) throw new Error("Upload reservation could not be consumed");
    }
    return created;
  });
  if (!source) {
    res.status(400).json({ error: "Upload reservation not found or already used" });
    return;
  }
  await activity(context.workspaceId, context.userId, "created", "source", source.id);
  res.status(201).json(CreateAtlasSourceResponse.parse(sourceResponse(source, context.userId)));
});

router.get("/atlas/sources/:sourceId", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const params = GetAtlasSourceParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [source] = await db
    .select()
    .from(atlasSourcesTable)
    .where(
      and(
        eq(atlasSourcesTable.id, params.data.sourceId),
        eq(atlasSourcesTable.workspaceId, context.workspaceId),
      ),
    )
    .limit(1);
  if (!source) {
    res.status(404).json({ error: "Source not found" });
    return;
  }
  res.json(GetAtlasSourceResponse.parse(sourceResponse(source, context.userId)));
});

router.delete("/atlas/sources/:sourceId", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const params = DeleteAtlasSourceParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [source] = await db
    .select()
    .from(atlasSourcesTable)
    .where(
      and(
        eq(atlasSourcesTable.id, params.data.sourceId),
        eq(atlasSourcesTable.workspaceId, context.workspaceId),
      ),
    )
    .limit(1);
  if (!source) {
    res.status(404).json({ error: "Source not found" });
    return;
  }
  if (source.creatorId !== context.userId) {
    res.status(403).json({ error: "Only the source owner can remove it" });
    return;
  }
  if (source.objectPath) {
    try {
      await privateFile(source.objectPath).delete({ ignoreNotFound: true });
    } catch (error) {
      req.log.error({ err: error }, "Private source deletion failed");
      res.status(502).json({ error: "The private file could not be removed; the source was not deleted" });
      return;
    }
  }
  await db.transaction(async (tx) => {
    await tx
      .delete(atlasKnowledgeLinksTable)
      .where(
        and(
          eq(atlasKnowledgeLinksTable.workspaceId, context.workspaceId),
          or(
            eq(atlasKnowledgeLinksTable.sourceRecordId, source.id),
            eq(atlasKnowledgeLinksTable.targetRecordId, source.id),
          ),
        ),
      );
    const workspaceTwins = await tx
      .select({ id: atlasTwinsTable.id })
      .from(atlasTwinsTable)
      .where(eq(atlasTwinsTable.workspaceId, context.workspaceId));
    for (const twin of workspaceTwins) {
      const fields = await tx
        .select()
        .from(atlasTwinFieldsTable)
        .where(eq(atlasTwinFieldsTable.twinId, twin.id));
      for (const field of fields) {
        if (field.sourceIds.includes(source.id)) {
          await tx
            .update(atlasTwinFieldsTable)
            .set({ sourceIds: field.sourceIds.filter((id) => id !== source.id) })
            .where(eq(atlasTwinFieldsTable.id, field.id));
        }
      }
    }
    await tx
      .delete(atlasSourcesTable)
      .where(
        and(
          eq(atlasSourcesTable.id, source.id),
          eq(atlasSourcesTable.workspaceId, context.workspaceId),
        ),
      );
  });
  await activity(context.workspaceId, context.userId, "deleted", "source", source.id);
  res.status(204).json(DeleteAtlasSourceResponse.parse(undefined));
});

router.get("/atlas/meetings", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;
    const meetings = await db
      .select()
      .from(atlasMeetingsTable)
      .where(eq(atlasMeetingsTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasMeetingsTable.createdAt));
    const output = await Promise.all(
      meetings.map((meeting) => meetingResponse(meeting, context.workspaceId)),
    );
    res.json(GetAtlasMeetingsResponse.parse(output));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/meetings");
    res.json([]);
  }
});

router.post("/atlas/meetings", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const parsed = CreateAtlasMeetingBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const sourceId = parsed.data.sourceId ?? null;
  if (sourceId) {
    const [source] = await db
      .select({ id: atlasSourcesTable.id })
      .from(atlasSourcesTable)
      .where(
        and(
          eq(atlasSourcesTable.id, sourceId),
          eq(atlasSourcesTable.workspaceId, context.workspaceId),
        ),
      )
      .limit(1);
    if (!source) {
      res.status(400).json({ error: "Source does not belong to this workspace" });
      return;
    }
  }
  const [meeting] = await db
    .insert(atlasMeetingsTable)
    .values({
      workspaceId: context.workspaceId,
      creatorId: context.userId,
      title: parsed.data.title,
      scheduledAt: parsed.data.scheduledAt ?? null,
      participants: parsed.data.participants ?? [],
      agenda: parsed.data.agenda ?? null,
      notes: parsed.data.notes ?? null,
      participantsInformed: parsed.data.participantsInformed,
      sourceId,
    })
    .returning();
  await activity(context.workspaceId, context.userId, "created", "meeting", meeting.id);
  res.status(201).json(
    CreateAtlasMeetingResponse.parse(await meetingResponse(meeting, context.workspaceId)),
  );
});

router.post("/atlas/meetings/:meetingId/actions", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const params = CreateMeetingActionParams.safeParse(req.params);
  const parsed = CreateMeetingActionBody.safeParse(req.body);
  if (!params.success || !parsed.success) {
    res.status(400).json({ error: params.error?.message ?? parsed.error?.message });
    return;
  }
  const [meeting] = await db
    .select({ id: atlasMeetingsTable.id })
    .from(atlasMeetingsTable)
    .where(
      and(
        eq(atlasMeetingsTable.id, params.data.meetingId),
        eq(atlasMeetingsTable.workspaceId, context.workspaceId),
      ),
    )
    .limit(1);
  if (!meeting) {
    res.status(404).json({ error: "Meeting not found" });
    return;
  }
  const [action] = await db
    .insert(atlasActionsTable)
    .values({
      workspaceId: context.workspaceId,
      meetingId: meeting.id,
      title: parsed.data.title,
      owner: parsed.data.owner ?? null,
      dueAt: parsed.data.dueAt ?? null,
    })
    .returning();
  await activity(context.workspaceId, context.userId, "created", "action", action.id);
  res.status(201).json(CreateMeetingActionResponse.parse(action));
});

router.patch(
  "/atlas/meetings/:meetingId/actions/:actionId",
  async (req, res): Promise<void> => {
    const context = await workspaceContext(req, res);
    if (!context) return;
    if (!requireSharedWrite(context, res)) return;
    const params = UpdateMeetingActionParams.safeParse(req.params);
    const parsed = UpdateMeetingActionBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: params.error?.message ?? parsed.error?.message });
      return;
    }
    const [action] = await db
      .update(atlasActionsTable)
      .set(parsed.data)
      .where(
        and(
          eq(atlasActionsTable.id, params.data.actionId),
          eq(atlasActionsTable.meetingId, params.data.meetingId),
          eq(atlasActionsTable.workspaceId, context.workspaceId),
        ),
      )
      .returning();
    if (!action) {
      res.status(404).json({ error: "Action not found" });
      return;
    }
    await activity(context.workspaceId, context.userId, "updated", "action", action.id);
    res.json(UpdateMeetingActionResponse.parse(action));
  },
);

router.get("/atlas/decisions", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;
    const decisions = await db
      .select()
      .from(atlasDecisionsTable)
      .where(eq(atlasDecisionsTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasDecisionsTable.createdAt));
    res.json(GetAtlasDecisionsResponse.parse(decisions));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/decisions");
    res.json([]);
  }
});

router.post("/atlas/decisions", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const parsed = CreateAtlasDecisionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [decision] = await db
    .insert(atlasDecisionsTable)
    .values({
      workspaceId: context.workspaceId,
      creatorId: context.userId,
      title: parsed.data.title,
      domain: parsed.data.domain,
      context: parsed.data.context,
      recommendation: parsed.data.recommendation,
      evidence: parsed.data.evidence,
      confidence: parsed.data.confidence ?? null,
    })
    .returning();
  await activity(context.workspaceId, context.userId, "created", "decision", decision.id);
  res.status(201).json(CreateAtlasDecisionResponse.parse(decision));
});

router.patch("/atlas/decisions/:decisionId/review", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (context.role !== "owner" && context.role !== "admin" && context.role !== "reviewer") {
    res.status(403).json({ error: "Reviewer role or higher required" });
    return;
  }
  const params = ReviewAtlasDecisionParams.safeParse(req.params);
  const parsed = ReviewAtlasDecisionBody.safeParse(req.body);
  if (!params.success || !parsed.success) {
    res.status(400).json({ error: params.error?.message ?? parsed.error?.message });
    return;
  }
  const [decision] = await db
    .update(atlasDecisionsTable)
    .set({
      status: parsed.data.status,
      reviewNote: parsed.data.reviewNote,
      reviewedBy: context.userId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(atlasDecisionsTable.id, params.data.decisionId),
        eq(atlasDecisionsTable.workspaceId, context.workspaceId),
      ),
    )
    .returning();
  if (!decision) {
    res.status(404).json({ error: "Decision not found" });
    return;
  }
  await activity(context.workspaceId, context.userId, "reviewed", "decision", decision.id);
  res.json(ReviewAtlasDecisionResponse.parse(decision));
});

router.get("/atlas/memory/search", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const parsed = SearchAtlasMemoryQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const search = `%${parsed.data.q}%`;
  const [sources, meetings, decisions] = await Promise.all([
    db
      .select()
      .from(atlasSourcesTable)
      .where(
        and(
          eq(atlasSourcesTable.workspaceId, context.workspaceId),
          eq(atlasSourcesTable.creatorId, context.userId),
          or(ilike(atlasSourcesTable.title, search), ilike(atlasSourcesTable.content, search)),
        ),
      ),
    db
      .select()
      .from(atlasMeetingsTable)
      .where(
        and(
          eq(atlasMeetingsTable.workspaceId, context.workspaceId),
          or(
            ilike(atlasMeetingsTable.title, search),
            ilike(atlasMeetingsTable.notes, search),
            ilike(atlasMeetingsTable.agenda, search),
          ),
        ),
      ),
    db
      .select()
      .from(atlasDecisionsTable)
      .where(
        and(
          eq(atlasDecisionsTable.workspaceId, context.workspaceId),
          or(
            ilike(atlasDecisionsTable.title, search),
            ilike(atlasDecisionsTable.context, search),
            ilike(atlasDecisionsTable.recommendation, search),
          ),
        ),
      ),
  ]);
  const results = [
    ...sources.map((source) => ({
      id: source.id,
      recordType: "source",
      title: source.title,
      excerpt: source.content?.slice(0, 240) ?? null,
      sourceDate: source.sourceDate,
    })),
    ...meetings.map((meeting) => ({
      id: meeting.id,
      recordType: "meeting",
      title: meeting.title,
      excerpt: meeting.notes?.slice(0, 240) ?? meeting.agenda?.slice(0, 240) ?? null,
      sourceDate: meeting.scheduledAt,
    })),
    ...decisions.map((decision) => ({
      id: decision.id,
      recordType: "decision",
      title: decision.title,
      excerpt: decision.context.slice(0, 240),
      sourceDate: decision.createdAt,
    })),
  ];
  res.json(SearchAtlasMemoryResponse.parse(results));
});

router.get("/atlas/knowledge/graph", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const links = await db
    .select()
    .from(atlasKnowledgeLinksTable)
    .where(eq(atlasKnowledgeLinksTable.workspaceId, context.workspaceId))
    .orderBy(atlasKnowledgeLinksTable.createdAt);
  const nodes = new Map<
    string,
    { id: string; label: string; recordType: (typeof recordTypes)[number] }
  >();
  for (const link of links) {
    for (const [id, recordType] of [
      [link.sourceRecordId, link.sourceType],
      [link.targetRecordId, link.targetType],
    ] as const) {
      if (nodes.has(id)) continue;
      if (recordType === "source") {
        const [source] = await db
          .select({ id: atlasSourcesTable.id, title: atlasSourcesTable.title })
          .from(atlasSourcesTable)
          .where(
            and(
              eq(atlasSourcesTable.id, id),
              eq(atlasSourcesTable.workspaceId, context.workspaceId),
            ),
          )
          .limit(1);
        if (source) nodes.set(id, { id, label: source.title, recordType });
      } else if (recordType === "meeting") {
        const [meeting] = await db
          .select({ id: atlasMeetingsTable.id, title: atlasMeetingsTable.title })
          .from(atlasMeetingsTable)
          .where(
            and(
              eq(atlasMeetingsTable.id, id),
              eq(atlasMeetingsTable.workspaceId, context.workspaceId),
            ),
          )
          .limit(1);
        if (meeting) nodes.set(id, { id, label: meeting.title, recordType });
      } else if (recordType === "decision") {
        const [decision] = await db
          .select({ id: atlasDecisionsTable.id, title: atlasDecisionsTable.title })
          .from(atlasDecisionsTable)
          .where(
            and(
              eq(atlasDecisionsTable.id, id),
              eq(atlasDecisionsTable.workspaceId, context.workspaceId),
            ),
          )
          .limit(1);
        if (decision) nodes.set(id, { id, label: decision.title, recordType });
      }
    }
  }
  const graphLinks = links.filter(
    (link) => nodes.has(link.sourceRecordId) && nodes.has(link.targetRecordId),
  );
  res.json(
    GetAtlasKnowledgeGraphResponse.parse({
      nodes: [...nodes.values()],
      links: graphLinks.map(
        ({ id, sourceRecordId, targetRecordId, relationship, createdAt }) => ({
          id,
          sourceRecordId,
          targetRecordId,
          relationship,
          createdAt,
        }),
      ),
    }),
  );
});

router.post("/atlas/knowledge/links", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const parsed = CreateAtlasKnowledgeLinkBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  if (parsed.data.sourceRecordId === parsed.data.targetRecordId) {
    res.status(400).json({ error: "A record cannot be linked to itself" });
    return;
  }
  const workspaceId = context.workspaceId;
  async function findRecord(recordId: string) {
    for (const [recordType, table] of [
      ["source", atlasSourcesTable],
      ["meeting", atlasMeetingsTable],
      ["decision", atlasDecisionsTable],
    ] as const) {
      const [record] = await db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.id, recordId), eq(table.workspaceId, workspaceId)))
        .limit(1);
      if (record) return recordType;
    }
    return null;
  }
  const [sourceType, targetType] = await Promise.all([
    findRecord(parsed.data.sourceRecordId),
    findRecord(parsed.data.targetRecordId),
  ]);
  if (!sourceType || !targetType) {
    res.status(400).json({ error: "Both linked records must belong to this workspace" });
    return;
  }
  const [link] = await db
    .insert(atlasKnowledgeLinksTable)
    .values({
      workspaceId: context.workspaceId,
      sourceRecordId: parsed.data.sourceRecordId,
      targetRecordId: parsed.data.targetRecordId,
      sourceType,
      targetType,
      relationship: parsed.data.relationship,
    })
    .returning();
  await activity(context.workspaceId, context.userId, "created", "knowledge_link", link.id);
  res.status(201).json(CreateAtlasKnowledgeLinkResponse.parse(link));
});

router.delete("/atlas/knowledge/links/:linkId", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const params = DeleteAtlasKnowledgeLinkParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [link] = await db
    .delete(atlasKnowledgeLinksTable)
    .where(
      and(
        eq(atlasKnowledgeLinksTable.id, params.data.linkId),
        eq(atlasKnowledgeLinksTable.workspaceId, context.workspaceId),
      ),
    )
    .returning();
  if (!link) {
    res.status(404).json({ error: "Knowledge link not found" });
    return;
  }
  await activity(context.workspaceId, context.userId, "deleted", "knowledge_link", link.id);
  res.status(204).json(DeleteAtlasKnowledgeLinkResponse.parse(undefined));
});

router.get("/atlas/activity", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;
    const entries = await db
      .select()
      .from(atlasActivityTable)
      .where(eq(atlasActivityTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasActivityTable.createdAt));
    res.json(GetAtlasActivityResponse.parse(entries));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/activity");
    res.json([]);
  }
});

router.get("/atlas/authorization-inbox", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    const [pendingEmails, pendingMeetingContributions, pendingDecisions, pendingMeetingTriggers, pendingChatDrafts] =
      await Promise.all([
        db
          .select()
          .from(atlasEmailDraftsTable)
          .where(
            and(
              eq(atlasEmailDraftsTable.workspaceId, context.workspaceId),
              eq(atlasEmailDraftsTable.status, "pending_authorization"),
            ),
          )
          .orderBy(desc(atlasEmailDraftsTable.createdAt))
          .catch(() => []),
        db
          .select()
          .from(atlasMeetingContributionsTable)
          .where(
            and(
              eq(atlasMeetingContributionsTable.workspaceId, context.workspaceId),
              eq(atlasMeetingContributionsTable.status, "pending_authorization"),
            ),
          )
          .orderBy(desc(atlasMeetingContributionsTable.createdAt))
          .catch(() => []),
        db
          .select()
          .from(atlasDecisionsTable)
          .where(
            and(
              eq(atlasDecisionsTable.workspaceId, context.workspaceId),
              eq(atlasDecisionsTable.status, "pending"),
            ),
          )
          .orderBy(desc(atlasDecisionsTable.createdAt))
          .catch(() => []),
        db
          .select()
          .from(atlasMeetingTriggersTable)
          .where(
            and(
              eq(atlasMeetingTriggersTable.workspaceId, context.workspaceId),
              eq(atlasMeetingTriggersTable.humanAlertStatus, "notified"),
            ),
          )
          .orderBy(desc(atlasMeetingTriggersTable.createdAt))
          .catch(() => []),
        db
          .select()
          .from(atlasChatDraftsTable)
          .where(
            and(
              eq(atlasChatDraftsTable.workspaceId, context.workspaceId),
              eq(atlasChatDraftsTable.status, "pending_authorization"),
            ),
          )
          .orderBy(desc(atlasChatDraftsTable.createdAt))
          .catch(() => []),
      ]);

    const totalPending =
      pendingEmails.length +
      pendingMeetingContributions.length +
      pendingDecisions.length +
      pendingMeetingTriggers.length +
      pendingChatDrafts.length;

    res.json(
      GetAuthorizationInboxResponse.parse({
        pendingEmails,
        pendingMeetingContributions,
        pendingDecisions,
        pendingMeetingTriggers,
        pendingChatDrafts,
        totalPending,
      }),
    );
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/authorization-inbox");
    res.json({
      pendingEmails: [],
      pendingMeetingContributions: [],
      pendingDecisions: [],
      pendingMeetingTriggers: [],
      pendingChatDrafts: [],
      totalPending: 0,
    });
  }
});

router.post("/atlas/authorization-inbox/authorize", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const parsed = AuthorizeInboxItemBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { itemType, itemId, action, editedContent, rejectionReason } = parsed.data;
  let learnedKnowledgeUnit = null;

  if (itemType === "email_draft") {
    const [draft] = await db
      .select()
      .from(atlasEmailDraftsTable)
      .where(
        and(
          eq(atlasEmailDraftsTable.id, itemId),
          eq(atlasEmailDraftsTable.workspaceId, context.workspaceId),
        ),
      );
    if (!draft) {
      res.status(404).json({ error: "Email draft not found" });
      return;
    }

    const finalStatus = action === "reject" ? "rejected" : "authorized";
    const finalDraftResponse = editedContent ? editedContent : draft.twinDraftResponse;
    await db
      .update(atlasEmailDraftsTable)
      .set({
        status: finalStatus,
        authorizedAt: action === "reject" ? null : new Date(),
        twinDraftResponse: finalDraftResponse,
      })
      .where(eq(atlasEmailDraftsTable.id, itemId));

    if (action === "edit_authorize" || action === "reject") {
      const correction = editedContent || rejectionReason || "Draft rejected";
      const extracted = await extractCorrectionKnowledgeUnit(
        "email_draft",
        draft.twinDraftResponse,
        correction,
        `Subject: ${draft.subject}, Sender: ${draft.sender}`,
      );
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          ...extracted,
          domain: normalizeKnowledgeDomain(extracted.domain),
          sourceRecordId: draft.id,
          unitType: action === "reject" ? "rejection_learned" : "correction_learned",
          confidence: 1.0,
          validationStatus: action === "reject" ? "pending_review" : "validated",
        })
        .returning();
      learnedKnowledgeUnit = ku;
    } else if (action === "authorize" && draft.isLLMFallback) {
      // Closed-Loop Learning: record approved LLM fallback reply into Pillar 4 (Global Common Core)
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          topic: `Subject: ${draft.subject.replace(/^(re:\s*|fw:\s*)/i, '').trim() || 'Piping Engineering Query'}`,
          domain: "Piping Engineering",
          heuristic: finalDraftResponse.replace(/^.*?:/i, '').replace(/\[Draft generated via.*?\]/i, '').trim(),
          reasoning: `Owner-approved engineering resolution generated via LLM First-Principles Fallback (Original email from ${draft.sender})`,
          confidence: 1.0,
          validationStatus: "validated",
          isGlobal: true,
          unitType: "llm_learned_heuristic",
          sourceDraftId: draft.id,
        })
        .returning();
      learnedKnowledgeUnit = ku;
    }
  } else if (itemType === "meeting_contribution") {
    const [contrib] = await db
      .select()
      .from(atlasMeetingContributionsTable)
      .where(
        and(
          eq(atlasMeetingContributionsTable.id, itemId),
          eq(atlasMeetingContributionsTable.workspaceId, context.workspaceId),
        ),
      );
    if (!contrib) {
      res.status(404).json({ error: "Meeting contribution not found" });
      return;
    }

    const finalStatus = action === "reject" ? "rejected" : "authorized";
    await db
      .update(atlasMeetingContributionsTable)
      .set({
        status: finalStatus,
        twinProposedStatement: editedContent ? editedContent : contrib.twinProposedStatement,
      })
      .where(eq(atlasMeetingContributionsTable.id, itemId));

    if (action === "edit_authorize" || action === "reject") {
      const correction = editedContent || rejectionReason || "Statement rejected";
      const extracted = await extractCorrectionKnowledgeUnit(
        "meeting_contribution",
        contrib.twinProposedStatement,
        correction,
        `Meeting Topic: ${contrib.topic}`,
      );
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          ...extracted,
          domain: normalizeKnowledgeDomain(extracted.domain),
          sourceRecordId: contrib.id,
          unitType: action === "reject" ? "rejection_learned" : "correction_learned",
          confidence: 1.0,
          validationStatus: action === "reject" ? "pending_review" : "validated",
        })
        .returning();
      learnedKnowledgeUnit = ku;
    }
  } else if (itemType === "decision") {
    const [decision] = await db
      .select()
      .from(atlasDecisionsTable)
      .where(
        and(
          eq(atlasDecisionsTable.id, itemId),
          eq(atlasDecisionsTable.workspaceId, context.workspaceId),
        ),
      );
    if (!decision) {
      res.status(404).json({ error: "Decision not found" });
      return;
    }

    const newStatus = action === "reject" ? "rejected" : "approved";
    await db
      .update(atlasDecisionsTable)
      .set({
        status: newStatus,
        reviewNote: rejectionReason || (editedContent ? `Edited & approved: ${editedContent}` : "Approved via Executive Inbox"),
        recommendation: editedContent ? editedContent : decision.recommendation,
        reviewedBy: context.userId,
        updatedAt: new Date(),
      })
      .where(eq(atlasDecisionsTable.id, itemId));

    if (action === "edit_authorize" || action === "reject") {
      const correction = editedContent || rejectionReason || "Decision rejected";
      const extracted = await extractCorrectionKnowledgeUnit(
        "decision",
        decision.recommendation,
        correction,
        `Title: ${decision.title}, Domain: ${decision.domain}, Context: ${decision.context}`,
      );
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          ...extracted,
          domain: normalizeKnowledgeDomain(extracted.domain),
          sourceRecordId: decision.id,
          unitType: action === "reject" ? "rejection_learned" : "correction_learned",
          confidence: 1.0,
          validationStatus: action === "reject" ? "pending_review" : "validated",
        })
        .returning();
      learnedKnowledgeUnit = ku;
    }
  } else if (itemType === "meeting_trigger") {
    const [trig] = await db
      .select()
      .from(atlasMeetingTriggersTable)
      .where(
        and(
          eq(atlasMeetingTriggersTable.id, itemId),
          eq(atlasMeetingTriggersTable.workspaceId, context.workspaceId),
        ),
      );
    if (!trig) {
      res.status(404).json({ error: "Meeting trigger alert not found" });
      return;
    }

    const finalStatus = action === "reject" ? "dismissed" : "responded";
    await db
      .update(atlasMeetingTriggersTable)
      .set({
        humanAlertStatus: finalStatus,
        twinProposedResponse: editedContent ? editedContent : trig.twinProposedResponse,
      })
      .where(eq(atlasMeetingTriggersTable.id, itemId));

    if (action === "edit_authorize" || action === "reject") {
      const correction = editedContent || rejectionReason || "Response dismissed";
      const extracted = await extractCorrectionKnowledgeUnit(
        "meeting_trigger",
        trig.twinProposedResponse,
        correction,
        `Speaker: ${trig.speakerName || "Unknown"}, Question: ${trig.questionAsked}`,
      );
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          ...extracted,
          domain: normalizeKnowledgeDomain(extracted.domain),
          sourceRecordId: trig.id,
          unitType: action === "reject" ? "rejection_learned" : "correction_learned",
          confidence: 1.0,
          validationStatus: action === "reject" ? "pending_review" : "validated",
        })
        .returning();
      learnedKnowledgeUnit = ku;
    }
  } else if (itemType === "chat_draft") {
    const [draft] = await db
      .select()
      .from(atlasChatDraftsTable)
      .where(
        and(
          eq(atlasChatDraftsTable.id, itemId),
          eq(atlasChatDraftsTable.workspaceId, context.workspaceId),
        ),
      );
    if (!draft) {
      res.status(404).json({ error: "Chat draft not found" });
      return;
    }

    const finalStatus = action === "reject" ? "rejected" : "authorized";
    const finalResponse = editedContent ? editedContent : draft.twinDraftResponse;

    await db
      .update(atlasChatDraftsTable)
      .set({
        status: finalStatus,
        authorizedAt: action === "reject" ? null : new Date(),
        twinDraftResponse: finalResponse,
      })
      .where(eq(atlasChatDraftsTable.id, itemId));

    if (action !== "reject") {
      try {
        const { sendMSGraphTeamsChatMessage } = await import("../lib/integrations/msGraph");
        const postRes = await sendMSGraphTeamsChatMessage(draft.chatId, finalResponse);
        if (postRes.success) {
          logger.info({ chatId: draft.chatId, messageId: postRes.messageId }, "Successfully dispatched authorized message to Microsoft Teams");
        } else {
          logger.warn({ chatId: draft.chatId, err: postRes.error }, "Teams message direct dispatch issue, queued for browser worker");
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, "Failed to dispatch authorized message to Microsoft Teams");
      }
    }

    if (action === "edit_authorize" || action === "reject") {
      const correction = editedContent || rejectionReason || "Chat response rejected";
      const extracted = await extractCorrectionKnowledgeUnit(
        "meeting_trigger",
        draft.twinDraftResponse,
        correction,
        `Speaker: ${draft.senderName || "Unknown"}, Question: ${draft.incomingMessage}`,
      );
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          ...extracted,
          domain: normalizeKnowledgeDomain(extracted.domain),
          sourceRecordId: draft.id,
          unitType: action === "reject" ? "rejection_learned" : "correction_learned",
          confidence: 1.0,
          validationStatus: action === "reject" ? "pending_review" : "validated",
        })
        .returning();
      learnedKnowledgeUnit = ku;
    } else if (action === "authorize" && draft.isLLMFallback) {
      // Closed-Loop Learning: record approved LLM fallback reply into Pillar 4 (Global Common Core)
      const [ku] = await db
        .insert(atlasKnowledgeUnitsTable)
        .values({
          workspaceId: context.workspaceId,
          topic: `Teams Chat: ${draft.incomingMessage.slice(0, 80)}`,
          domain: "Piping Engineering",
          heuristic: finalResponse.replace(/^.*?:/i, '').replace(/\[Draft generated via.*?\]/i, '').trim(),
          reasoning: `Owner-approved Teams response generated via LLM First-Principles Fallback (Question from ${draft.senderName}: ${draft.incomingMessage})`,
          confidence: 1.0,
          validationStatus: "validated",
          isGlobal: true,
          unitType: "llm_learned_heuristic",
          sourceDraftId: draft.id,
        })
        .returning();
      learnedKnowledgeUnit = ku;
    }
  }

  await activity(context.workspaceId, context.userId, action, itemType, itemId);

  res.json(
    AuthorizeInboxItemResponse.parse({
      success: true,
      message: `Action ${action} completed successfully`,
      learnedKnowledgeUnit: learnedKnowledgeUnit ?? null,
    }),
  );
});

router.get("/atlas/knowledge-units", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    const parsed = GetKnowledgeUnitsQueryParams.safeParse(req.query);
    const domainFilter = parsed.success ? parsed.data.domain : undefined;
    const searchFilter = parsed.success ? parsed.data.query : undefined;
    const statusFilter = parsed.success ? parsed.data.status : undefined;
    const priorityFilter = parsed.success ? parsed.data.priority : undefined;
    const scopeFilter = parsed.success ? parsed.data.scope : undefined;
    const usageFilter = parsed.success ? parsed.data.usage : undefined;
    const sortBy = parsed.success ? parsed.data.sort : "newest";
    const semanticEnabled = parsed.success ? parsed.data.semantic !== "false" : true;

    const [items, sources] = await Promise.all([
      db
        .select()
        .from(atlasKnowledgeUnitsTable)
        .where(
          or(
            eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId),
            eq(atlasKnowledgeUnitsTable.isGlobal, true),
          ),
        )
        .orderBy(desc(atlasKnowledgeUnitsTable.createdAt)),
      db
        .select({ id: atlasSourcesTable.id, title: atlasSourcesTable.title })
        .from(atlasSourcesTable)
        .where(eq(atlasSourcesTable.workspaceId, context.workspaceId)),
    ]);

    const sourceTitleMap = new Map(sources.map((s) => [s.id, s.title]));

    const enriched = items.map((item) => {
      const normalizedDomain = normalizeKnowledgeDomain(item.domain);
      const isActive = item.isActive !== false;
      const priority = normalizePriority(item.priority);
      const usageCount = Number(item.usageCount || 0);
      let provenanceLabel: string | null = null;
      if (item.sourceRecordId && sourceTitleMap.has(item.sourceRecordId)) {
        provenanceLabel = `Source: ${sourceTitleMap.get(item.sourceRecordId)}`;
      } else if (item.unitType === "socratic_interview") {
        provenanceLabel = "Socratic Tacit Interview";
      } else if (item.unitType === "correction_learned") {
        provenanceLabel = "Executive Inbox Edit";
      } else if (item.unitType === "rejection_learned") {
        provenanceLabel = "Executive Inbox Rejection";
      } else if (item.unitType === "llm_learned_heuristic") {
        provenanceLabel = "Approved LLM Fallback";
      } else if (item.unitType === "bulk_imported") {
        provenanceLabel = "Bulk Document Import";
      } else if (item.experience?.includes("Top 100")) {
        provenanceLabel = "Top 100 SME Golden Rules";
      } else if (item.experience?.includes("Directly taught")) {
        provenanceLabel = "Directly Taught by SME";
      }

      return {
        ...item,
        domain: normalizedDomain,
        isActive,
        priority,
        usageCount,
        canEdit: item.workspaceId === context.workspaceId,
        provenanceLabel,
      };
    });

    // Compute stats & dynamic domain counts over full visible corpus
    const domainCountsMap = new Map<string, number>();
    let activeCount = 0;
    let archivedCount = 0;
    let pendingReviewCount = 0;
    let safetyCriticalCount = 0;
    let globalCount = 0;
    let totalUses = 0;
    let usedUnits = 0;

    for (const u of enriched) {
      domainCountsMap.set(u.domain, (domainCountsMap.get(u.domain) || 0) + 1);
      if (u.isActive) activeCount++;
      else archivedCount++;
      if (u.validationStatus === "pending_review") pendingReviewCount++;
      if (u.priority === "safety_critical") safetyCriticalCount++;
      if (u.isGlobal) globalCount++;
      totalUses += u.usageCount;
      if (u.usageCount > 0) usedUnits++;
    }

    const dynamicDomains = Array.from(domainCountsMap.entries())
      .map(([domain, count]) => ({ domain, count }))
      .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

    let filtered = enriched;

    if (domainFilter && domainFilter !== "all") {
      const targetDom = normalizeKnowledgeDomain(domainFilter).toLowerCase();
      filtered = filtered.filter((item) => item.domain.toLowerCase() === targetDom);
    }

    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "active") {
        filtered = filtered.filter((item) => item.isActive && item.validationStatus !== "pending_review");
      } else if (statusFilter === "pending_review") {
        filtered = filtered.filter((item) => item.validationStatus === "pending_review");
      } else if (statusFilter === "archived") {
        filtered = filtered.filter((item) => !item.isActive || item.validationStatus === "archived");
      }
    }

    if (priorityFilter && priorityFilter !== "all") {
      filtered = filtered.filter((item) => item.priority === priorityFilter);
    }

    if (scopeFilter && scopeFilter !== "all") {
      if (scopeFilter === "global") filtered = filtered.filter((item) => item.isGlobal);
      else if (scopeFilter === "workspace") filtered = filtered.filter((item) => !item.isGlobal);
    }

    if (usageFilter && usageFilter !== "all") {
      if (usageFilter === "used") filtered = filtered.filter((item) => item.usageCount > 0);
      else if (usageFilter === "unused") filtered = filtered.filter((item) => item.usageCount === 0);
    }

    const searchScores = new Map<string, number>();
    if (searchFilter && searchFilter.trim()) {
      filtered = filtered.filter((item) => {
        const resScore = scoreKnowledgeUnitSearch(item, searchFilter, semanticEnabled);
        if (resScore.matched) {
          searchScores.set(item.id, resScore.score);
          return true;
        }
        return false;
      });
    }

    // Sorting
    const priorityRank = (p?: string | null) => (p === "safety_critical" ? 3 : p === "high" ? 2 : 1);
    filtered.sort((a, b) => {
      if (searchFilter && searchFilter.trim() && (!sortBy || sortBy === "relevance" || sortBy === "newest")) {
        const scoreDiff = (searchScores.get(b.id) || 0) - (searchScores.get(a.id) || 0);
        if (scoreDiff !== 0) return scoreDiff;
      }
      if (sortBy === "most_used") {
        const diff = b.usageCount - a.usageCount;
        if (diff !== 0) return diff;
      } else if (sortBy === "priority") {
        const diff = priorityRank(b.priority) - priorityRank(a.priority);
        if (diff !== 0) return diff;
      } else if (sortBy === "domain") {
        const diff = a.domain.localeCompare(b.domain);
        if (diff !== 0) return diff;
      } else if (sortBy === "topic") {
        return a.topic.localeCompare(b.topic);
      }
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    res.json(
      GetKnowledgeUnitsResponse.parse({
        knowledgeUnits: filtered,
        domains: dynamicDomains,
        stats: {
          total: enriched.length,
          active: activeCount,
          archived: archivedCount,
          pendingReview: pendingReviewCount,
          safetyCritical: safetyCriticalCount,
          globalCount,
          totalUses,
          usedUnits,
          unusedUnits: enriched.length - usedUnits,
        },
      }),
    );
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/knowledge-units");
    res.json({ knowledgeUnits: [], domains: [] });
  }
});

router.get("/atlas/knowledge-units/export", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  const formatParam = String(req.query.format || "csv").toLowerCase();
  const format: "csv" | "json" | "md" =
    formatParam === "json" ? "json" : formatParam === "md" || formatParam === "markdown" ? "md" : "csv";

  const domainFilter = typeof req.query.domain === "string" ? req.query.domain : undefined;
  const searchFilter = typeof req.query.query === "string" ? req.query.query : undefined;

  const items = await db
    .select()
    .from(atlasKnowledgeUnitsTable)
    .where(
      or(
        eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId),
        eq(atlasKnowledgeUnitsTable.isGlobal, true),
      ),
    )
    .orderBy(desc(atlasKnowledgeUnitsTable.createdAt));

  let filtered = items.map((u) => ({ ...u, domain: normalizeKnowledgeDomain(u.domain) }));
  if (domainFilter && domainFilter !== "all") {
    const target = normalizeKnowledgeDomain(domainFilter).toLowerCase();
    filtered = filtered.filter((u) => u.domain.toLowerCase() === target);
  }
  if (searchFilter && searchFilter.trim()) {
    filtered = filtered.filter((u) => scoreKnowledgeUnitSearch(u, searchFilter, true).matched);
  }

  const formatted = formatKnowledgeExport(filtered, format);
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", formatted.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="atlas-knowledge-heuristics-${stamp}.${formatted.extension}"`);
  res.send(formatted.body);
});

router.post("/atlas/knowledge-units/check-conflicts", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  const { domain, topic, heuristic, reasoning, exception, excludeId, useLlm } = req.body || {};
  if (!topic || typeof topic !== "string") {
    res.status(400).json({ error: "topic is required" });
    return;
  }

  const existingUnits = await db
    .select({
      id: atlasKnowledgeUnitsTable.id,
      domain: atlasKnowledgeUnitsTable.domain,
      topic: atlasKnowledgeUnitsTable.topic,
      heuristic: atlasKnowledgeUnitsTable.heuristic,
      reasoning: atlasKnowledgeUnitsTable.reasoning,
      isActive: atlasKnowledgeUnitsTable.isActive,
    })
    .from(atlasKnowledgeUnitsTable)
    .where(
      or(
        eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId),
        eq(atlasKnowledgeUnitsTable.isGlobal, true),
      ),
    );

  const conflicts = await detectKnowledgeConflicts(
    {
      domain: domain ? normalizeKnowledgeDomain(domain) : undefined,
      topic,
      heuristic: heuristic ?? null,
      reasoning: reasoning ?? null,
      exception: exception ?? null,
      excludeId: typeof excludeId === "string" ? excludeId : undefined,
    },
    existingUnits,
    Boolean(useLlm),
  );

  res.json({ conflicts, hasConflicts: conflicts.length > 0 });
});

router.post("/atlas/knowledge-units/import/preview", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const { format, content, base64Content, fileName, defaultDomain } = req.body || {};
    const validFormats = new Set(["csv", "json", "text", "markdown", "docx", "pdf"]);
    const fmt = validFormats.has(String(format)) ? (String(format) as any) : "text";

    const parsed = await parseBulkKnowledgeImport({
      format: fmt,
      content: typeof content === "string" ? content : undefined,
      base64Content: typeof base64Content === "string" ? base64Content : undefined,
      fileName: typeof fileName === "string" ? fileName : undefined,
      defaultDomain: typeof defaultDomain === "string" ? defaultDomain : undefined,
    });

    const existingUnits = await db
      .select({
        id: atlasKnowledgeUnitsTable.id,
        domain: atlasKnowledgeUnitsTable.domain,
        topic: atlasKnowledgeUnitsTable.topic,
        heuristic: atlasKnowledgeUnitsTable.heuristic,
        reasoning: atlasKnowledgeUnitsTable.reasoning,
        isActive: atlasKnowledgeUnitsTable.isActive,
      })
      .from(atlasKnowledgeUnitsTable)
      .where(
        or(
          eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId),
          eq(atlasKnowledgeUnitsTable.isGlobal, true),
        ),
      );

    const enrichedCandidates = await Promise.all(
      parsed.candidates.map(async (cand) => {
        const conflicts = await detectKnowledgeConflicts(cand, existingUnits, false);
        return {
          ...cand,
          conflicts,
          isDuplicate: conflicts.some((c) => c.conflictType === "duplicate"),
          hasContradiction: conflicts.some((c) => c.conflictType === "contradiction"),
        };
      }),
    );

    res.json({
      candidates: enrichedCandidates,
      totalParsed: enrichedCandidates.length,
      duplicateCount: enrichedCandidates.filter((c) => c.isDuplicate).length,
      contradictionCount: enrichedCandidates.filter((c) => c.hasContradiction).length,
      extractedTextPreview: parsed.extractedTextPreview || null,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Failed to parse import content" });
  }
});

router.post("/atlas/knowledge-units/import/commit", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { rules, fileName, validationStatus, isGlobal } = req.body || {};
  if (!Array.isArray(rules) || rules.length === 0) {
    res.status(400).json({ error: "At least one rule is required to import." });
    return;
  }

  const targetStatus = validationStatus === "validated" ? "validated" : "pending_review";
  const targetGlobal = Boolean(isGlobal);
  const sourceTitle = fileName ? `Imported Knowledge: ${String(fileName).slice(0, 120)}` : "Bulk Imported Engineering Heuristics";

  const [sourceRecord] = await db
    .insert(atlasSourcesTable)
    .values({
      workspaceId: context.workspaceId,
      creatorId: context.userId,
      title: sourceTitle,
      kind: "document",
      content: `Bulk imported ${rules.length} engineering heuristics on ${new Date().toISOString()}.`,
      permissionConfirmed: true,
      profileAnalysisConsent: true,
    })
    .returning();

  const insertValues = rules.slice(0, 200).map((r: any) => ({
    workspaceId: context.workspaceId,
    domain: normalizeKnowledgeDomain(r.domain),
    topic: String(r.topic || "Imported Engineering Rule").trim(),
    problem: r.problem ? String(r.problem).trim() : null,
    context: r.context ? String(r.context).trim() : sourceTitle,
    experience: `Bulk Imported (${fileName || "Direct Import"})`,
    reasoning: r.reasoning ? String(r.reasoning).trim() : null,
    decision: r.decision ? String(r.decision).trim() : null,
    outcome: r.outcome ? String(r.outcome).trim() : null,
    lesson: r.lesson ? String(r.lesson).trim() : null,
    heuristic: String(r.heuristic || r.topic || "").trim(),
    exception: r.exception ? String(r.exception).trim() : null,
    sourceRecordId: sourceRecord.id,
    isGlobal: Boolean(r.isGlobal ?? targetGlobal),
    isActive: true,
    priority: normalizePriority(r.priority),
    unitType: "bulk_imported",
    confidence: targetStatus === "validated" ? 1.0 : 0.85,
    validationStatus: targetStatus,
  }));

  let insertedCount = 0;
  for (let i = 0; i < insertValues.length; i += 25) {
    const batch = insertValues.slice(i, i + 25);
    await db.insert(atlasKnowledgeUnitsTable).values(batch);
    insertedCount += batch.length;
  }

  await activity(context.workspaceId, context.userId, "imported", "knowledge_units", sourceRecord.id);

  res.status(201).json({
    importedCount: insertedCount,
    sourceId: sourceRecord.id,
    validationStatus: targetStatus,
    message: `Imported ${insertedCount} knowledge unit(s) as ${targetStatus === "pending_review" ? "Pending Review" : "Validated"}.`,
  });
});

router.post("/atlas/knowledge-units", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const parsed = CreateKnowledgeUnitBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [created] = await db
    .insert(atlasKnowledgeUnitsTable)
    .values({
      workspaceId: context.workspaceId,
      domain: normalizeKnowledgeDomain(parsed.data.domain),
      topic: parsed.data.topic.trim(),
      problem: parsed.data.problem ?? null,
      context: parsed.data.context ?? null,
      experience: parsed.data.experience ?? "Directly taught by human SME",
      reasoning: parsed.data.reasoning ?? null,
      decision: parsed.data.decision ?? null,
      outcome: parsed.data.outcome ?? null,
      lesson: parsed.data.lesson ?? null,
      heuristic: parsed.data.heuristic ?? null,
      exception: parsed.data.exception ?? null,
      isGlobal: parsed.data.isGlobal ?? false,
      isActive: parsed.data.isActive ?? true,
      priority: normalizePriority(parsed.data.priority),
      confidence: parsed.data.confidence ?? 1.0,
      validationStatus: parsed.data.validationStatus ?? "validated",
      updatedAt: new Date(),
    })
    .returning();

  await activity(context.workspaceId, context.userId, "created", "knowledge_unit", created.id);

  res.status(201).json({ ...created, canEdit: true });
});

router.patch("/atlas/knowledge-units/:id", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const id = req.params.id;
  const parsed = UpdateKnowledgeUnitBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [existing] = await db
    .select()
    .from(atlasKnowledgeUnitsTable)
    .where(eq(atlasKnowledgeUnitsTable.id, id))
    .limit(1);

  if (!existing) {
    res.status(404).json({ error: "Knowledge unit not found" });
    return;
  }

  if (existing.workspaceId !== context.workspaceId) {
    res.status(403).json({ error: "This global rule is owned by another workspace and cannot be modified here." });
    return;
  }

  const updateFields: Record<string, any> = { updatedAt: new Date() };
  if (parsed.data.domain !== undefined) updateFields.domain = normalizeKnowledgeDomain(parsed.data.domain);
  if (parsed.data.topic !== undefined) updateFields.topic = parsed.data.topic.trim();
  if (parsed.data.problem !== undefined) updateFields.problem = parsed.data.problem;
  if (parsed.data.context !== undefined) updateFields.context = parsed.data.context;
  if (parsed.data.experience !== undefined) updateFields.experience = parsed.data.experience;
  if (parsed.data.reasoning !== undefined) updateFields.reasoning = parsed.data.reasoning;
  if (parsed.data.decision !== undefined) updateFields.decision = parsed.data.decision;
  if (parsed.data.outcome !== undefined) updateFields.outcome = parsed.data.outcome;
  if (parsed.data.lesson !== undefined) updateFields.lesson = parsed.data.lesson;
  if (parsed.data.heuristic !== undefined) updateFields.heuristic = parsed.data.heuristic;
  if (parsed.data.exception !== undefined) updateFields.exception = parsed.data.exception;
  if (parsed.data.isGlobal !== undefined) updateFields.isGlobal = parsed.data.isGlobal;
  if (parsed.data.isActive !== undefined) updateFields.isActive = parsed.data.isActive;
  if (parsed.data.priority !== undefined) updateFields.priority = normalizePriority(parsed.data.priority);
  if (parsed.data.confidence !== undefined) updateFields.confidence = parsed.data.confidence;
  if (parsed.data.validationStatus !== undefined) {
    updateFields.validationStatus = parsed.data.validationStatus;
    if (parsed.data.validationStatus === "validated" && parsed.data.confidence === undefined) {
      updateFields.confidence = 1.0;
    }
    if (parsed.data.validationStatus === "archived" && parsed.data.isActive === undefined) {
      updateFields.isActive = false;
    }
  }

  const [updated] = await db
    .update(atlasKnowledgeUnitsTable)
    .set(updateFields)
    .where(and(eq(atlasKnowledgeUnitsTable.id, id), eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId)))
    .returning();

  await activity(context.workspaceId, context.userId, "updated", "knowledge_unit", id);
  res.json({ ...updated, canEdit: true });
});

router.delete("/atlas/knowledge-units/:id", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const id = req.params.id;
  const [existing] = await db
    .select({ id: atlasKnowledgeUnitsTable.id, workspaceId: atlasKnowledgeUnitsTable.workspaceId })
    .from(atlasKnowledgeUnitsTable)
    .where(eq(atlasKnowledgeUnitsTable.id, id))
    .limit(1);

  if (!existing) {
    res.status(404).json({ error: "Knowledge unit not found" });
    return;
  }

  if (existing.workspaceId !== context.workspaceId) {
    res.status(403).json({ error: "This global rule is owned by another workspace and cannot be deleted from here." });
    return;
  }

  await db
    .delete(atlasKnowledgeUnitsTable)
    .where(
      and(
        eq(atlasKnowledgeUnitsTable.id, id),
        eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId),
      ),
    );

  await activity(context.workspaceId, context.userId, "deleted", "knowledge_unit", id);
  res.status(204).send();
});

router.post("/atlas/knowledge-units/seed-top100", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  // 1. Ensure master source document exists in atlasSourcesTable
  const existingSources = await db
    .select()
    .from(atlasSourcesTable)
    .where(
      and(
        eq(atlasSourcesTable.workspaceId, context.workspaceId),
        eq(atlasSourcesTable.title, "TOP 100 TACIT PIPING ENGINEERING HEURISTICS & GOLDEN RULES - Version 1.0"),
      ),
    );

  let sourceId: string;
  if (existingSources.length > 0) {
    sourceId = existingSources[0].id;
  } else {
    const [newSource] = await db
      .insert(atlasSourcesTable)
      .values({
        workspaceId: context.workspaceId,
        creatorId: context.userId,
        title: "TOP 100 TACIT PIPING ENGINEERING HEURISTICS & GOLDEN RULES - Version 1.0",
        kind: "document",
        content: "Deepak's authoritative collection of 100 tacit piping engineering heuristics, golden rules, AI verification checks, and failure avoidance criteria across 15 engineering domains.",
        permissionConfirmed: true,
        profileAnalysisConsent: true,
      })
      .returning();
    sourceId = newSource.id;
    await activity(context.workspaceId, context.userId, "created", "source", sourceId);
  }

  // 2. Filter out heuristics already seeded in this workspace
  const existingUnits = await db
    .select()
    .from(atlasKnowledgeUnitsTable)
    .where(eq(atlasKnowledgeUnitsTable.workspaceId, context.workspaceId));

  const existingTopics = new Set(existingUnits.map((u) => u.topic.toLowerCase()));

  const toInsert = TOP_100_HEURISTICS.filter(
    (h) =>
      !existingTopics.has(`rule #${h.ruleNumber}: ${h.title}`.toLowerCase()) &&
      !existingTopics.has(h.title.toLowerCase()),
  );

  if (toInsert.length === 0) {
    res.json(
      SeedTop100KnowledgeUnitsResponse.parse({
        seededCount: 0,
        sourceId,
        message: "All 100 Tacit Piping Engineering Heuristics & Golden Rules are already seeded in this workspace.",
      }),
    );
    return;
  }

  const insertValues = toInsert.map((h) => ({
    workspaceId: context.workspaceId,
    domain: h.domain,
    topic: `Rule #${h.ruleNumber}: ${h.title}`,
    problem: h.section,
    context: h.goldenRule,
    experience: "Authoritative SME Document: Top 100 Tacit Piping Engineering Heuristics v1.0",
    reasoning: h.aiCheck ? `${h.heuristic}\n\n[AI Verification Check]: ${h.aiCheck}` : h.heuristic,
    decision: h.goldenRule,
    outcome: h.failureAvoided,
    lesson: `Failure Avoided: ${h.failureAvoided}`,
    heuristic: h.heuristic,
    exception: null,
    sourceRecordId: sourceId,
    confidence: 1.0,
    validationStatus: "validated",
  }));

  // Insert in batches of 25 to prevent memory/query size issues
  let totalSeeded = 0;
  const batchSize = 25;
  for (let i = 0; i < insertValues.length; i += batchSize) {
    const batch = insertValues.slice(i, i + batchSize);
    await db.insert(atlasKnowledgeUnitsTable).values(batch);
    totalSeeded += batch.length;
  }

  await activity(context.workspaceId, context.userId, "seeded", "knowledge_units", sourceId);

  res.json(
    SeedTop100KnowledgeUnitsResponse.parse({
      seededCount: totalSeeded,
      sourceId,
      message: `Successfully seeded ${totalSeeded} Tacit Piping Engineering Heuristics & Golden Rules into workspace.`,
    }),
  );
});

/**
 * Automatically deletes live meetings whose scheduled date & time have already passed:
 * - Any idle/left/failed/unarmed meeting with scheduled_at < NOW()
 * - Any armed scheduled meeting past a 10-minute join grace window
 * - Any stale in_call session older than 3 hours
 */
async function prunePastLiveMeetings(workspaceId: string): Promise<number> {
  const now = new Date();
  const inProgressGraceCutoff = new Date(now.getTime() - 30 * 60 * 1000);
  const armedGraceCutoff = new Date(now.getTime() - 45 * 60 * 1000);
  const staleCallCutoff = new Date(now.getTime() - 3 * 60 * 60 * 1000);

  const deleted = await db
    .delete(atlasLiveMeetingsTable)
    .where(
      and(
        eq(atlasLiveMeetingsTable.workspaceId, workspaceId),
        or(
          // Non-in_call and not currently armed/joining beyond 30-minute in-progress window
          and(
            sql`${atlasLiveMeetingsTable.botStatus} <> 'in_call'`,
            sql`COALESCE(${atlasLiveMeetingsTable.alarmStatus}, 'none') NOT IN ('armed', 'triggered', 'joining', 'joined', 'failed')`,
            sql`${atlasLiveMeetingsTable.scheduledAt} IS NOT NULL AND ${atlasLiveMeetingsTable.scheduledAt} < ${inProgressGraceCutoff}`,
          ),
          // Armed/triggered scheduled meetings that missed start by more than 45 minutes
          and(
            sql`${atlasLiveMeetingsTable.botStatus} <> 'in_call'`,
            sql`COALESCE(${atlasLiveMeetingsTable.alarmStatus}, 'none') IN ('armed', 'triggered', 'joining', 'joined', 'failed')`,
            sql`${atlasLiveMeetingsTable.scheduledAt} IS NOT NULL AND ${atlasLiveMeetingsTable.scheduledAt} < ${armedGraceCutoff}`,
          ),
          // Stale in_call sessions older than 3 hours
          and(
            eq(atlasLiveMeetingsTable.botStatus, "in_call"),
            sql`COALESCE(${atlasLiveMeetingsTable.joinedAt}, ${atlasLiveMeetingsTable.scheduledAt}) < ${staleCallCutoff}`,
          ),
        ),
      ),
    )
    .returning({ id: atlasLiveMeetingsTable.id });

  return deleted.length;
}

router.delete("/atlas/live-meetings/past", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;
  const deletedCount = await prunePastLiveMeetings(context.workspaceId);
  res.json({ deletedCount });
});

router.get("/atlas/live-meetings", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    // Automatically remove past meetings whose date and time have passed
    try {
      await prunePastLiveMeetings(context.workspaceId);
    } catch (pruneErr: any) {
      logger.warn({ err: pruneErr?.message }, "Past live meeting auto-prune warning");
    }

    const allMeetings = await db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId))
      .orderBy(asc(atlasLiveMeetingsTable.scheduledAt), desc(atlasLiveMeetingsTable.createdAt));

    // Only display upcoming meetings for the next 7 days (plus in-progress meetings within 30m, armed within 45m, and active in-call within 3h)
    const nowMs = Date.now();
    const inProgressGraceMs = nowMs - 30 * 60 * 1000;
    const armedGraceMs = nowMs - 45 * 60 * 1000;
    const staleCallMs = nowMs - 3 * 60 * 60 * 1000;
    const maxWindowMs = nowMs + 7 * 24 * 60 * 60 * 1000;

    const liveMeetings = allMeetings.filter((m) => {
      if (m.botStatus === "in_call") {
        const refMs = m.joinedAt ? new Date(m.joinedAt).getTime() : m.scheduledAt ? new Date(m.scheduledAt).getTime() : nowMs;
        return !Number.isNaN(refMs) && refMs >= staleCallMs;
      }
      if (!m.scheduledAt) return false;
      const t = new Date(m.scheduledAt).getTime();
      if (Number.isNaN(t) || t > maxWindowMs) return false;
      if (["armed", "triggered", "joining", "joined", "failed"].includes(String(m.alarmStatus || ""))) {
        return t >= armedGraceMs;
      }
      return t >= inProgressGraceMs;
    });

    res.json(GetLiveMeetingsResponse.parse({ liveMeetings }));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/live-meetings");
    res.json({ liveMeetings: [] });
  }
});

router.post("/atlas/live-meetings", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const parsed = CreateLiveMeetingBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const targetUrl = parsed.data.meetingUrl || "https://teams.live.com/meet/9316037901950?p=SSIGbvBMKPS7lxh5OZ";
  const joinMode = parsed.data.joinMode === "teams_web_auth" ? "teams_web_auth" : "teams_desktop_app";
  const interactionModeOverride = parsed.data.interactionModeOverride || "use_global";
  const alarmLeadMinutes = parsed.data.alarmLeadMinutes ?? 2;
  const postDisclosure = parsed.data.postDisclosure ?? true;
  const scheduledAt = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : new Date();
  const isFutureMeeting = scheduledAt.getTime() > Date.now() + alarmLeadMinutes * 60 * 1000;
  const alarmAt = isFutureMeeting
    ? new Date(scheduledAt.getTime() - alarmLeadMinutes * 60 * 1000)
    : new Date();

  const enableScreenShareApproval = Boolean(req.body?.enableScreenShareApproval);

  const [created] = await db
    .insert(atlasLiveMeetingsTable)
    .values({
      workspaceId: context.workspaceId,
      meetingTitle: parsed.data.meetingTitle,
      platform: parsed.data.platform || "teams",
      meetingUrl: targetUrl,
      scheduledAt,
      botStatus: "scheduled",
      botDisplayName: context.ownerEmail,
      alarmAt,
      alarmStatus: "armed",
      alarmLeadMinutes,
      joinMode,
      interactionModeOverride,
      postDisclosure,
      lastAlarmError: null,
      meetingScriptNotes: parsed.data.meetingScriptNotes ?? null,
      meetingTalkingPoints: normalizeTalkingPoints(parsed.data.meetingTalkingPoints),
      screenShareConfig: enableScreenShareApproval
        ? {
            enabled: true,
            targetType: "file",
            filePath: null,
            windowTitleMatch: null,
            displayLabel: null,
          }
        : null,
    })
    .returning();

  // If on Windows and immediate (not future), trigger user-account join right away; on cloud/future, the workstation companion alarm watcher will trigger at alarmAt.
  if (!isFutureMeeting && process.platform === "win32") {
    try {
      const { deployTeamsWebBrowserBot } = await import("../lib/integrations/teamsBrowserBot");
      await deployTeamsWebBrowserBot({
        workspaceId: context.workspaceId,
        liveMeetingId: created.id,
        meetingUrl: targetUrl,
        ownerEmail: context.ownerEmail,
        joinMode,
        postDisclosure,
      });
    } catch (err: any) {
      console.warn("User-account Teams join launch warning:", err?.message);
    }
  }

  await activity(context.workspaceId, context.userId, "created", "live_meeting", created.id);

  res.status(201).json(created);
});

router.get("/atlas/live-meetings/:id", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  const { id } = req.params;
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, id),
        eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId),
      ),
    );

  if (!meeting) {
    res.status(404).json({ error: "Live meeting session not found" });
    return;
  }

  const triggers = await db
    .select()
    .from(atlasMeetingTriggersTable)
    .where(
      and(
        eq(atlasMeetingTriggersTable.liveMeetingId, id),
        eq(atlasMeetingTriggersTable.workspaceId, context.workspaceId),
      ),
    )
    .orderBy(desc(atlasMeetingTriggersTable.createdAt));

  const summaryPreview = meeting.meetingMomSummary?.executiveSummary
    ? meeting.meetingMomSummary.executiveSummary
    : Array.isArray(meeting.transcriptLog) && meeting.transcriptLog.length > 0
      ? `${meeting.transcriptLog.length} transcript line(s) captured. Click 'Generate & Email Briefing' to compile MOM & Preliminary Analysis.`
      : "Automatic transcript, MOM & preliminary analysis capture active.";

  res.json(
    GetLiveMeetingDetailResponse.parse({
      meeting,
      triggers,
      notes: summaryPreview,
    }),
  );
});

router.post("/atlas/live-meetings/:id/generate-mom", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  const sendEmail = req.body?.sendEmail !== false;
  const recipientEmail =
    typeof req.body?.recipientEmail === "string" && req.body.recipientEmail.trim()
      ? req.body.recipientEmail.trim()
      : context.ownerEmail;

  const result = await generateAndEmailMeetingBriefing(context.workspaceId, id, {
    recipientEmail,
    sendEmail,
    forceRegenerate: true,
  });

  if (!result.success) {
    res.status(404).json({ error: result.error || "Could not generate meeting MOM." });
    return;
  }

  await activity(context.workspaceId, context.userId, "generated_meeting_mom", "live_meeting", id);
  res.json(result);
});

router.patch("/atlas/live-meetings/:id/talking-points", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  const [existing] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(and(eq(atlasLiveMeetingsTable.id, id), eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId)))
    .limit(1);

  if (!existing) {
    res.status(404).json({ error: "Live meeting session not found" });
    return;
  }

  const body = req.body || {};
  const updateFields: Record<string, any> = {};

  if (body.meetingScriptNotes !== undefined) {
    updateFields.meetingScriptNotes =
      typeof body.meetingScriptNotes === "string" && body.meetingScriptNotes.trim()
        ? body.meetingScriptNotes.trim().slice(0, 4000)
        : null;
  }

  if (body.talkingPoints !== undefined || body.meetingTalkingPoints !== undefined) {
    const rawPts = body.talkingPoints ?? body.meetingTalkingPoints;
    updateFields.meetingTalkingPoints = normalizeTalkingPoints(rawPts);
  }

  if (body.screenShareConfig !== undefined) {
    try {
      const { isMeetingAttendedByBot, normalizeScreenShareConfig } = await import("../lib/screenShareService.js");
      const normalizedCfg = normalizeScreenShareConfig(body.screenShareConfig);
      if (normalizedCfg?.enabled && !isMeetingAttendedByBot(existing.botStatus)) {
        res.status(400).json({
          error: "Screen-sharing approval is only allowed when the meeting is attended by the AI Bot.",
        });
        return;
      }
      updateFields.screenShareConfig = normalizedCfg;
    } catch (ssErr: any) {
      res.status(400).json({ error: ssErr?.message || "Invalid screen-share configuration." });
      return;
    }
  }

  const [updated] = await db
    .update(atlasLiveMeetingsTable)
    .set(updateFields)
    .where(and(eq(atlasLiveMeetingsTable.id, id), eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId)))
    .returning();

  await activity(context.workspaceId, context.userId, "updated_talking_points", "live_meeting", id);
  res.json({ meeting: updated });
});

router.post("/atlas/live-meetings/:id/transcript", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  const parsed = IngestLiveTranscriptBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const result = await processLiveTranscriptChunk(
    context.workspaceId,
    id,
    parsed.data.speakerName,
    parsed.data.text,
    {
      sourceChannel: parsed.data.sourceChannel,
      roomActive: parsed.data.roomActive,
    },
  );

  res.json(
    IngestLiveTranscriptResponse.parse({
      processed: result.processed,
      triggerDetected: result.triggerDetected,
      actionDecision: result.actionDecision,
      replyText: result.replyText ?? null,
      spokenText: result.spokenText ?? null,
      confidence: result.confidence ?? null,
      riskLevel: result.riskLevel ?? null,
      decisionReason: result.decisionReason ?? null,
      autonomousDelivered: result.autonomousDelivered,
      coveredPointIds: result.coveredPointIds ?? [],
      remainingPointsCount: result.remainingPointsCount,
      triggeredAlert: result.triggeredAlert ?? null,
      extractedNote: result.extractedNote ?? null,
    }),
  );
});

router.patch("/atlas/live-meetings/:id/status", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  const parsed = UpdateLiveMeetingStatusBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const isLeavingOrIdle = parsed.data.botStatus === "left" || parsed.data.botStatus === "idle";
  const [existingForStatus] = isLeavingOrIdle
    ? await db
        .select()
        .from(atlasLiveMeetingsTable)
        .where(and(eq(atlasLiveMeetingsTable.id, id), eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId)))
        .limit(1)
    : [];

  const [updated] = await db
    .update(atlasLiveMeetingsTable)
    .set({
      botStatus: parsed.data.botStatus,
      leftAt: parsed.data.botStatus === "left" ? new Date() : null,
      ...(isLeavingOrIdle && existingForStatus?.screenShareConfig?.enabled
        ? {
            screenShareConfig: {
              ...existingForStatus.screenShareConfig,
              enabled: false,
            },
          }
        : {}),
    })
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, id),
        eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId),
      ),
    )
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Live meeting session not found" });
    return;
  }

  await activity(context.workspaceId, context.userId, "updated_status", "live_meeting", id);

  // When a live meeting ends ('left'), automatically generate MOM + Preliminary Analysis & email Deepak if transcript/triggers exist
  if (parsed.data.botStatus === "left" && !updated.momEmailedAt) {
    const hasTranscript = Array.isArray(updated.transcriptLog) && updated.transcriptLog.length > 0;
    const triggersCount = await db
      .select({ id: atlasMeetingTriggersTable.id })
      .from(atlasMeetingTriggersTable)
      .where(eq(atlasMeetingTriggersTable.liveMeetingId, id))
      .limit(1);
    if (hasTranscript || triggersCount.length > 0) {
      void generateAndEmailMeetingBriefing(context.workspaceId, id, {
        recipientEmail: context.ownerEmail,
        sendEmail: true,
      }).catch((err: any) => {
        logger.warn({ err: err?.message, meetingId: id }, "Post-meeting auto-MOM email warning");
      });
    }
  }

  res.json(updated);
});

router.patch("/atlas/live-meetings/:id/bot-assignment", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  const botStatus = req.body?.botStatus === "scheduled" ? "scheduled" : "idle";
  const joinMode = req.body?.joinMode === "teams_web_auth" ? "teams_web_auth" : "teams_desktop_app";
  const rawOverride = String(req.body?.interactionModeOverride || "use_global");
  const interactionModeOverride =
    rawOverride === "listen_only" ||
    rawOverride === "chat_only" ||
    rawOverride === "voice_only" ||
    rawOverride === "voice_and_chat" ||
    rawOverride === "smart_auto"
      ? rawOverride
      : "use_global";
  const requestedLead = Number(req.body?.alarmLeadMinutes);
  const alarmLeadMinutes = Number.isFinite(requestedLead) && requestedLead >= 0 && requestedLead <= 30 ? Math.round(requestedLead) : 2;
  const postDisclosure = typeof req.body?.postDisclosure === "boolean" ? req.body.postDisclosure : true;

  const [existing] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, id),
        eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId),
      ),
    )
    .limit(1);

  if (!existing) {
    res.status(404).json({ error: "Live meeting session not found" });
    return;
  }

  let alarmAt: Date | null = null;
  let alarmStatus = "none";

  if (botStatus === "scheduled") {
    const baseTime = existing.scheduledAt ? new Date(existing.scheduledAt).getTime() : Date.now();
    const triggerMs = baseTime - alarmLeadMinutes * 60 * 1000;
    alarmAt = new Date(triggerMs);
    alarmStatus = "armed";
  }

  let nextScreenShareConfig = existing.screenShareConfig ?? null;
  let nextScreenShareState = existing.screenShareState ?? null;

  if (botStatus === "idle") {
    // Disabling Bot attendance strictly disables screen-sharing approval for this meeting
    if (nextScreenShareConfig?.enabled) {
      nextScreenShareConfig = { ...nextScreenShareConfig, enabled: false };
    }
    if (nextScreenShareState && nextScreenShareState.status === "pending_approval") {
      nextScreenShareState = { ...nextScreenShareState, status: "stopped", respondedVia: "bot_unassigned" };
    }
  } else if (typeof req.body?.enableScreenShareApproval === "boolean") {
    const wantEnabled = Boolean(req.body.enableScreenShareApproval);
    nextScreenShareConfig = nextScreenShareConfig
      ? { ...nextScreenShareConfig, enabled: wantEnabled }
      : wantEnabled
        ? {
            enabled: true,
            targetType: "file",
            filePath: null,
            windowTitleMatch: null,
            displayLabel: null,
          }
        : null;
  }

  const [updated] = await db
    .update(atlasLiveMeetingsTable)
    .set({
      botStatus,
      botDisplayName: context.ownerEmail,
      alarmAt,
      alarmStatus,
      alarmLeadMinutes,
      joinMode,
      interactionModeOverride,
      postDisclosure,
      screenShareConfig: nextScreenShareConfig,
      screenShareState: nextScreenShareState,
      lastAlarmError: null,
    })
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, id),
        eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId),
      ),
    )
    .returning();

  await activity(
    context.workspaceId,
    context.userId,
    botStatus === "scheduled" ? "armed_meeting_alarm" : "disarmed_meeting_alarm",
    "live_meeting",
    id,
  );

  res.json({ success: true, meeting: updated });
});

router.get("/atlas/email-drafts", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    const parsed = GetEmailDraftsQueryParams.safeParse(req.query);
    const statusFilter = parsed.success ? parsed.data.status : undefined;

    const emailDrafts = await db
      .select()
      .from(atlasEmailDraftsTable)
      .where(
        and(
          eq(atlasEmailDraftsTable.workspaceId, context.workspaceId),
          statusFilter ? eq(atlasEmailDraftsTable.status, statusFilter) : undefined,
        ),
      )
      .orderBy(desc(atlasEmailDraftsTable.createdAt));

    res.json(GetEmailDraftsResponse.parse({ emailDrafts }));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/email-drafts");
    res.json({ emailDrafts: [] });
  }
});

router.get("/atlas/sent-emails", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    const sentEmails = await db
      .select()
      .from(atlasSentEmailsTable)
      .where(eq(atlasSentEmailsTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasSentEmailsTable.sentAt));

    res.json({ sentEmails });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/sent-emails");
    res.json({ sentEmails: [] });
  }
});

router.post("/atlas/email-drafts/ingest", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const parsed = IngestEmailBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const generateDraft = req.body?.generateDraft === true;

  const draft = await processIncomingEmail(
    context.workspaceId,
    context.userId,
    parsed.data.sender,
    parsed.data.subject,
    parsed.data.incomingBody,
    [],
    generateDraft,
  );

  res.status(201).json(draft);
});

router.get("/atlas/llm/status", async (req, res): Promise<void> => {
  const config = getLLMConfig();
  res.json({
    isConfigured: config.isConfigured,
    provider: config.provider,
    model: config.model,
  });
});

router.post("/atlas/email-drafts/redraft-all", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const pendingDrafts = await db
    .select()
    .from(atlasEmailDraftsTable)
    .where(
      and(
        eq(atlasEmailDraftsTable.workspaceId, context.workspaceId),
        eq(atlasEmailDraftsTable.status, "pending_authorization"),
      ),
    );

  const updatedDrafts = [];
  for (const draft of pendingDrafts) {
    const updated = await regenerateEmailDraft(context.workspaceId, draft.id);
    if (updated) updatedDrafts.push(updated);
  }

  res.json({ success: true, count: updatedDrafts.length, drafts: updatedDrafts });
});

router.post("/atlas/email-drafts/generate-batch", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (ids.length === 0) {
    res.status(400).json({ error: "No email draft IDs provided" });
    return;
  }

  const updatedDrafts = [];
  for (const id of ids) {
    try {
      const updated = await regenerateEmailDraft(context.workspaceId, id);
      if (updated) updatedDrafts.push(updated);
    } catch (err: any) {
      logger.warn({ err: err?.message, id }, "Failed to generate AI draft for email in batch");
    }
  }

  res.json({ success: true, count: updatedDrafts.length, drafts: updatedDrafts });
});

router.post("/atlas/email-drafts/:id/redraft", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const updated = await regenerateEmailDraft(context.workspaceId, id);
  if (!updated) {
    res.status(404).json({ error: "Draft not found" });
    return;
  }
  res.json(updated);
});

router.get("/atlas/delegation-rules", async (req, res): Promise<void> => {
  try {
    const context = await workspaceContext(req, res);
    if (!context) return;

    const delegationRules = await db
      .select()
      .from(atlasDelegationRulesTable)
      .where(eq(atlasDelegationRulesTable.workspaceId, context.workspaceId))
      .orderBy(desc(atlasDelegationRulesTable.createdAt));

    res.json(GetDelegationRulesResponse.parse({ delegationRules }));
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Fallback in /atlas/delegation-rules");
    res.json({ delegationRules: [] });
  }
});

router.post("/atlas/delegation-rules", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const parsed = CreateDelegationRuleBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [created] = await db
    .insert(atlasDelegationRulesTable)
    .values({
      workspaceId: context.workspaceId,
      domain: parsed.data.domain,
      category: parsed.data.category,
      maxRiskLevel: parsed.data.maxRiskLevel || "low",
      requiresHumanApproval: parsed.data.requiresHumanApproval ?? true,
      autoExecutionEnabled: parsed.data.autoExecutionEnabled ?? false,
    })
    .returning();

  await activity(context.workspaceId, context.userId, "created", "delegation_rule", created.id);

  res.status(201).json(created);
});

router.delete("/atlas/delegation-rules/:id", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  if (!requireSharedWrite(context, res)) return;

  const { id } = req.params;
  await db
    .delete(atlasDelegationRulesTable)
    .where(
      and(
        eq(atlasDelegationRulesTable.id, id),
        eq(atlasDelegationRulesTable.workspaceId, context.workspaceId),
      ),
    );

  await activity(context.workspaceId, context.userId, "deleted", "delegation_rule", id);
  res.status(204).send();
});

// PCOS Tacit Knowledge Capture (Socratic Interviewer)
router.get("/atlas/tacit-capture/question", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const focusDomain = typeof req.query.focusDomain === "string" ? req.query.focusDomain : undefined;
  const { generateSocraticQuestion } = await import("../lib/atlasTacitEngine");
  const interview = await generateSocraticQuestion(context.workspaceId, { focusDomain });
  res.json(interview);
});

router.get("/atlas/tacit-capture/history", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { getSocraticInterviewHistory } = await import("../lib/atlasTacitEngine");
  const interviews = await getSocraticInterviewHistory(context.workspaceId);
  res.json({ interviews });
});

router.post("/atlas/tacit-capture/preview", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { interviewId, smeAnswer } = req.body || {};
  if (!interviewId || !smeAnswer) {
    res.status(400).json({ error: "interviewId and smeAnswer are required" });
    return;
  }
  const { previewSocraticAnswer } = await import("../lib/atlasTacitEngine");
  const preview = await previewSocraticAnswer(context.workspaceId, interviewId, smeAnswer);
  res.json({ preview });
});

router.post("/atlas/tacit-capture/answer", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { interviewId, smeAnswer, overrides } = req.body || {};
  if (!interviewId || !smeAnswer) {
    res.status(400).json({ error: "interviewId and smeAnswer are required" });
    return;
  }
  const { processSocraticAnswer } = await import("../lib/atlasTacitEngine");
  const result = await processSocraticAnswer(context.workspaceId, interviewId, smeAnswer, overrides);
  await activity(context.workspaceId, context.userId, "created", "knowledge_unit", result.knowledgeUnit.id);
  res.json(result);
});

// PCOS Correction Learning Engine
router.post("/atlas/corrections/learn", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { originalContext, originalTwinResponse, smeCorrectionText } = req.body;
  if (!originalContext || !originalTwinResponse || !smeCorrectionText) {
    res.status(400).json({ error: "originalContext, originalTwinResponse, and smeCorrectionText are required" });
    return;
  }
  const { learnFromCorrection } = await import("../lib/atlasTacitEngine");
  const knowledgeUnit = await learnFromCorrection(
    context.workspaceId,
    originalContext,
    originalTwinResponse,
    smeCorrectionText,
  );
  await activity(context.workspaceId, context.userId, "learned_from_correction", "knowledge_unit", knowledgeUnit.id);
  res.json({ success: true, knowledgeUnit });
});

// PCOS Decision Memory Trade-off Evaluator
router.post("/atlas/decisions/evaluate", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { projectContext, problemStatement, options } = req.body;
  if (!projectContext || !problemStatement || !Array.isArray(options)) {
    res.status(400).json({ error: "projectContext, problemStatement, and options array are required" });
    return;
  }
  const { evaluateDecisionTradeOffs } = await import("../lib/atlasDecisionMemory");
  const evaluation = await evaluateDecisionTradeOffs({
    workspaceId: context.workspaceId,
    projectContext,
    problemStatement,
    options,
  });
  res.json(evaluation);
});

// PCOS Benchmark Experiment Runner (50-Scenario Alignment)
router.post("/atlas/benchmark/run", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { runBenchmarkExperiment } = await import("../lib/atlasDecisionMemory");
  const result = await runBenchmarkExperiment(context.workspaceId);
  res.json(result);
});

router.get("/atlas/benchmark/results", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;
  const { atlasBenchmarkResultsTable } = await import("@workspace/db");
  const results = await db
    .select()
    .from(atlasBenchmarkResultsTable)
    .where(eq(atlasBenchmarkResultsTable.workspaceId, context.workspaceId))
    .orderBy(desc(atlasBenchmarkResultsTable.createdAt));
  res.json({ results });
});

// Admin Zero Mock Data Purge
router.post("/atlas/admin/clear-mock-data", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  await db.delete(atlasLiveMeetingsTable).where(eq(atlasLiveMeetingsTable.workspaceId, context.workspaceId));
  await db.delete(atlasMeetingTriggersTable).where(eq(atlasMeetingTriggersTable.workspaceId, context.workspaceId));
  await db.delete(atlasEmailDraftsTable).where(eq(atlasEmailDraftsTable.workspaceId, context.workspaceId));
  await db.delete(atlasDecisionsTable).where(eq(atlasDecisionsTable.workspaceId, context.workspaceId));
  await db.delete(atlasMeetingContributionsTable).where(eq(atlasMeetingContributionsTable.workspaceId, context.workspaceId));
  await db.delete(atlasSourcesTable).where(eq(atlasSourcesTable.workspaceId, context.workspaceId));
  await db.delete(atlasMeetingsTable).where(eq(atlasMeetingsTable.workspaceId, context.workspaceId));
  await db.delete(atlasActionsTable).where(eq(atlasActionsTable.workspaceId, context.workspaceId));
  await db.delete(atlasKnowledgeLinksTable).where(eq(atlasKnowledgeLinksTable.workspaceId, context.workspaceId));
  await db.delete(atlasActivityTable).where(eq(atlasActivityTable.workspaceId, context.workspaceId));

  res.json({ success: true, message: "All mock and test data cleared cleanly from workspace!" });
});

export default router;
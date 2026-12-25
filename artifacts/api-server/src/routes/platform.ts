import { Router, type IRouter } from "express";
import {
  clearStoredLLMConfig,
  getLLMConfig,
  getPublicLLMConfigSummary,
  saveStoredLLMConfig,
  type LLMProviderId,
} from "../lib/atlasLLM.js";
import { and, desc, eq } from "drizzle-orm";
import {
  atlasDeviceTokensTable,
  atlasLinkedAccountsTable,
  atlasUserSessionsTable,
  db,
} from "@workspace/db";
import { workspaceContext } from "../lib/atlas";
import {
  exportFullDatabaseSnapshot,
  importSnapshotIntoCurrentDb,
  migrateCurrentDbToTargetPostgres,
} from "../lib/databaseMigrationService";
import { getPlatformDescriptor } from "../lib/platformConfig";

const router: IRouter = Router();

// GET /api/atlas/platform — Public/authenticated platform descriptor (Web Cloud vs Local Workstation, DB engine, Azure OAuth readiness)
router.get("/atlas/platform", async (req, res): Promise<void> => {
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
  const host = req.get("host");
  const originUrl = host ? `${proto}://${host}` : undefined;
  const descriptor = getPlatformDescriptor(originUrl);

  let azureConnected = false;
  let azureAccountEmail: string | null = null;
  try {
    const accounts = await db
      .select({
        accountEmail: atlasLinkedAccountsTable.accountEmail,
        accessToken: atlasLinkedAccountsTable.accessToken,
        refreshToken: atlasLinkedAccountsTable.refreshToken,
      })
      .from(atlasLinkedAccountsTable)
      .limit(20);
    const linked = accounts.find((a) => Boolean(a.accessToken || a.refreshToken));
    if (linked) {
      azureConnected = true;
      azureAccountEmail = linked.accountEmail;
    }
  } catch {
    // Non-fatal
  }

  res.json({
    ...descriptor,
    azureOAuth: {
      ...descriptor.azureOAuth,
      connected: azureConnected,
      connectedEmail: azureAccountEmail,
    },
  });
});

// GET /api/atlas/admin/database/export — Download complete portable migration snapshot (works for both Local PGlite & Cloud Postgres)
router.get("/atlas/admin/database/export", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  try {
    const snapshot = await exportFullDatabaseSnapshot({ excludeSessions: true });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="atlas-db-migration-${snapshot.sourceEngine}-${stamp}.json"`);
    res.send(JSON.stringify(snapshot, null, 2));
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Database export failed" });
  }
});

// POST /api/atlas/admin/database/import — Import a previously exported migration snapshot into the current DB
router.post("/atlas/admin/database/import", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  try {
    const snapshot = req.body?.snapshot ?? req.body;
    const result = await importSnapshotIntoCurrentDb(snapshot);
    res.json({
      success: true,
      ...result,
      message: `Imported ${result.totalRowsImported} new row(s) into the current database.`,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Database snapshot import failed" });
  }
});

// POST /api/atlas/admin/database/migrate — Live migrate current DB (Local PGlite OR Web Supabase) directly into target Company PostgreSQL DB
router.post("/atlas/admin/database/migrate", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { targetDatabaseUrl, dryRun } = req.body || {};
  if (!targetDatabaseUrl || typeof targetDatabaseUrl !== "string" || !targetDatabaseUrl.trim().startsWith("postgres")) {
    res.status(400).json({
      error: "A valid target PostgreSQL connection string (postgresql://...) is required.",
    });
    return;
  }

  try {
    const report = await migrateCurrentDbToTargetPostgres(targetDatabaseUrl.trim(), {
      dryRun: Boolean(dryRun),
    });
    res.json(report);
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: err?.message || "Failed to connect or migrate to target company database.",
    });
  }
});

// GET /api/atlas/auth/sessions — List active concurrent sessions across Web, Desktop & Mobile
router.get("/atlas/auth/sessions", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const sessions = await db
    .select({
      id: atlasUserSessionsTable.id,
      platform: atlasUserSessionsTable.platform,
      deviceLabel: atlasUserSessionsTable.deviceLabel,
      lastSeenAt: atlasUserSessionsTable.lastSeenAt,
      createdAt: atlasUserSessionsTable.createdAt,
    })
    .from(atlasUserSessionsTable)
    .where(eq(atlasUserSessionsTable.email, ctx.ownerEmail))
    .orderBy(desc(atlasUserSessionsTable.lastSeenAt))
    .limit(20);

  res.json({ sessions });
});

// POST /api/atlas/mobile/register-device — Provision for Android / iOS / Web Push notifications
router.post("/atlas/mobile/register-device", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { pushToken, platform, deviceName } = req.body || {};
  if (!pushToken || typeof pushToken !== "string") {
    res.status(400).json({ error: "pushToken is required." });
    return;
  }

  const validPlatform = platform === "ios" || platform === "web_push" ? platform : "android";

  const [existing] = await db
    .select()
    .from(atlasDeviceTokensTable)
    .where(eq(atlasDeviceTokensTable.pushToken, pushToken.trim()))
    .limit(1);

  if (existing) {
    const [updated] = await db
      .update(atlasDeviceTokensTable)
      .set({
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        platform: validPlatform,
        deviceName: deviceName ? String(deviceName).slice(0, 120) : existing.deviceName,
        active: true,
        updatedAt: new Date(),
      })
      .where(eq(atlasDeviceTokensTable.id, existing.id))
      .returning();
    res.json({ registered: true, device: updated });
    return;
  }

  const [created] = await db
    .insert(atlasDeviceTokensTable)
    .values({
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      platform: validPlatform,
      pushToken: pushToken.trim(),
      deviceName: deviceName ? String(deviceName).slice(0, 120) : `${validPlatform.toUpperCase()} Device`,
      active: true,
    })
    .returning();

  res.status(201).json({ registered: true, device: created });
});

router.delete("/atlas/mobile/register-device", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const pushToken = typeof req.body?.pushToken === "string" ? req.body.pushToken.trim() : "";
  if (!pushToken) {
    res.status(400).json({ error: "pushToken is required." });
    return;
  }

  await db
    .delete(atlasDeviceTokensTable)
    .where(and(eq(atlasDeviceTokensTable.pushToken, pushToken), eq(atlasDeviceTokensTable.workspaceId, ctx.workspaceId)));

  res.status(204).send();
});

router.get("/atlas/llm/config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  res.json(getPublicLLMConfigSummary());
});

router.put("/atlas/llm/config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const rawProvider = String(req.body?.provider || "deepseek").trim().toLowerCase();
  const validProviders: Array<Exclude<LLMProviderId, "none">> = ["deepseek", "openai", "gemini", "ollama", "custom"];
  if (!validProviders.includes(rawProvider as any)) {
    res.status(400).json({ error: `Invalid provider. Choose one of: ${validProviders.join(", ")}` });
    return;
  }

  const provider = rawProvider as Exclude<LLMProviderId, "none">;
  const apiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey : undefined;
  const baseURL = typeof req.body?.baseURL === "string" ? req.body.baseURL : undefined;
  const model = typeof req.body?.model === "string" ? req.body.model : undefined;

  const saved = saveStoredLLMConfig({ provider, apiKey, baseURL, model });
  res.json({
    success: true,
    ...getPublicLLMConfigSummary(),
    saved,
  });
});

router.delete("/atlas/llm/config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  clearStoredLLMConfig();
  res.json({ success: true, ...getPublicLLMConfigSummary() });
});

router.post("/atlas/llm/test", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const llm = getLLMConfig();
  if (!llm.isConfigured || !llm.client) {
    res.status(400).json({
      success: false,
      error: "No AI LLM provider is configured yet. Enter your DeepSeek, OpenAI, Gemini, or Local Ollama settings and save first.",
    });
    return;
  }

  try {
    const start = Date.now();
    const completion = await llm.client.chat.completions.create({
      model: llm.model,
      max_tokens: 30,
      messages: [
        { role: "system", content: "Reply with exactly: ATLAS 9-LAYER AI READY" },
        { role: "user", content: "Health check" },
      ],
    });
    const reply = completion.choices[0]?.message?.content?.trim() || "OK";
    res.json({
      success: true,
      provider: llm.provider,
      model: llm.model,
      latencyMs: Date.now() - start,
      reply,
    });
  } catch (err: any) {
    res.status(502).json({
      success: false,
      provider: llm.provider,
      model: llm.model,
      error: err?.message || "LLM connection test failed.",
    });
  }
});

router.post("/atlas/internal/shutdown", async (req, res): Promise<void> => {
  const remoteIp = req.ip || req.socket.remoteAddress || "";
  const isLoopback =
    remoteIp === "127.0.0.1" ||
    remoteIp === "::1" ||
    remoteIp === "::ffff:127.0.0.1";
  if (process.env.PLATFORM_MODE !== "local_workstation" || !isLoopback) {
    res.status(403).json({ error: "Shutdown endpoint is only allowed on local workstation loopback." });
    return;
  }
  try {
    const { closeLocalDatabase } = await import("@workspace/db");
    await closeLocalDatabase();
  } catch {}
  res.json({ ok: true, message: "Local database checkpointed and closed cleanly." });
  setTimeout(() => process.exit(0), 100);
});

export default router;

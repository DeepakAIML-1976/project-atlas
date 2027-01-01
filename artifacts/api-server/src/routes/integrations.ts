import { Router, type IRouter } from "express";
import { db, atlasLinkedAccountsTable, atlasUsersTable } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { workspaceContext } from "../lib/atlas";
import {
  exchangeAzureOAuthCode,
  fetchLiveOutlookEmails,
  fetchLiveTeamsMeetings,
  getMSGraphConfig,
  getWorkspaceValidGraphToken,
  verifyMSGraphToken,
} from "../lib/integrations/msGraph";
import { encryptCredential } from "../lib/authCrypto";
import { generatePkce, consumePkceState } from "../lib/pkce";
import { AZURE_REQUIRED_GRAPH_SCOPES, getPlatformDescriptor } from "../lib/platformConfig";
import { readOutlookInbox, readOutlookSent, syncOutlookDesktop } from "../lib/integrations/outlookDesktop";
import { fetchLiveZoomMeetings, getZoomConfig, handleZoomWebhookEvent } from "../lib/integrations/zoom";
import { syncAllLinkedAccounts } from "../lib/integrations/teamsCalendarSync";
import { joinTeamsLiveCallMediaStream } from "../lib/integrations/teamsCallingBot";
import { deployTeamsWebBrowserBot } from "../lib/integrations/teamsBrowserBot";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

router.get("/atlas/integrations/status", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const msGraph = getMSGraphConfig();
  const zoom = getZoomConfig();

  res.json({
    outlook: {
      configured: Boolean(msGraph.accessToken || msGraph.clientId),
      authType: msGraph.accessToken ? "OAuth Access Token" : msGraph.clientId ? "Azure Client ID" : "Not Configured",
      envVars: ["MS_GRAPH_ACCESS_TOKEN", "MS_GRAPH_CLIENT_ID", "MS_GRAPH_CLIENT_SECRET", "MS_GRAPH_TENANT_ID"],
    },
    teams: {
      configured: Boolean(msGraph.accessToken || msGraph.clientId),
      authType: msGraph.accessToken ? "OAuth Access Token" : msGraph.clientId ? "Azure Client ID" : "Not Configured",
      envVars: ["MS_GRAPH_ACCESS_TOKEN", "MS_GRAPH_CLIENT_ID", "MS_GRAPH_CLIENT_SECRET"],
    },
    zoom: {
      configured: Boolean(zoom.accessToken || zoom.clientId),
      authType: zoom.accessToken ? "OAuth Access Token" : zoom.clientId ? "Zoom Account ID" : "Not Configured",
      envVars: ["ZOOM_ACCESS_TOKEN", "ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"],
    },
  });
});

// GET list of all linked accounts for workspace
router.get("/atlas/integrations/accounts", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const accounts = await db
    .select()
    .from(atlasLinkedAccountsTable)
    .where(eq(atlasLinkedAccountsTable.workspaceId, ctx.workspaceId));

  res.json({ accounts });
});

// POST link a new MS Teams/Outlook/Zoom account
router.post("/atlas/integrations/accounts", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { accountType, accountEmail, displayName, accessToken, refreshToken, tenantId, clientId, clientSecret } = req.body;

  if (!accountType || !accountEmail) {
    res.status(400).json({ error: "accountType and accountEmail are required fields." });
    return;
  }

  // If an access token is provided, verify it first against Microsoft Graph API
  let verification: { valid: boolean; email?: string; displayName?: string; jobTitle?: string; office?: string; error?: string } | null = null;
  if (accessToken) {
    verification = await verifyMSGraphToken(accessToken);
  }

  const [account] = await db
    .insert(atlasLinkedAccountsTable)
    .values({
      workspaceId: ctx.workspaceId,
      accountType, // 'teams_personal', 'teams_company', 'outlook_personal', 'outlook_company', 'zoom'
      accountEmail: verification?.email || accountEmail,
      displayName: displayName || verification?.displayName || (accountType.includes("personal") ? "Deepak's Personal MS Teams" : "Deepak Paranjape (Kent PLC)"),
      accessToken: accessToken || null,
      refreshToken: refreshToken || null,
      tenantId: tenantId || null,
      clientId: clientId || null,
      clientSecret: clientSecret || null,
      syncEnabled: true,
      lastSyncedAt: new Date(),
    })
    .returning();

  res.status(201).json({ account, verification });
});

// POST verify Microsoft Graph Token
router.post("/atlas/integrations/accounts/verify-token", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { accessToken } = req.body;
  if (!accessToken) {
    res.status(400).json({ valid: false, error: "Access token is required for verification." });
    return;
  }

  const result = await verifyMSGraphToken(accessToken);
  res.json(result);
});

// GET Azure / Microsoft 365 Enterprise OAuth Readiness Checklist
router.get("/atlas/integrations/azure/readiness", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
  const originUrl = `${proto}://${req.get("host")}`;
  const descriptor = getPlatformDescriptor(originUrl);
  const tokenInfo = await getWorkspaceValidGraphToken(ctx.workspaceId);

  res.json({
    ...descriptor.azureOAuth,
    connected: Boolean(tokenInfo.accessToken),
    connectedSource: tokenInfo.source,
    connectedEmail: tokenInfo.accountEmail || null,
    setupChecklist: [
      { step: 1, title: "Register App in Microsoft Entra ID (Azure Portal)", done: descriptor.azureOAuth.clientIdConfigured },
      { step: 2, title: `Add Web Redirect URI: ${descriptor.azureOAuth.redirectUri}`, done: descriptor.azureOAuth.clientIdConfigured },
      { step: 3, title: `Grant Delegated Graph API Permissions (${AZURE_REQUIRED_GRAPH_SCOPES.slice(4).join(", ")})`, done: Boolean(tokenInfo.accessToken) },
      { step: 4, title: "Set AZURE_CLIENT_ID, AZURE_CLIENT_SECRET & AZURE_TENANT_ID on Web server", done: descriptor.azureOAuth.clientIdConfigured && descriptor.azureOAuth.clientSecretConfigured },
      { step: 5, title: "Sign in via 'Connect Microsoft 365' button to activate automatic cloud sync", done: Boolean(tokenInfo.accessToken) },
    ],
  });
});

// GET Azure OAuth Login Redirect URL (PKCE + Full Delegated Scopes for Mail, Calendar & Teams Chat)
router.get("/atlas/integrations/azure/login", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const graph = getMSGraphConfig();
  const clientId = graph.clientId || "";
  const tenant = graph.tenantId || "common";
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
  const redirectUri = `${proto}://${req.get("host")}/api/atlas/integrations/azure/callback`;
  const scope = AZURE_REQUIRED_GRAPH_SCOPES.join(" ");

  const { challenge, state } = generatePkce({
    workspaceId: ctx.workspaceId,
    redirectUri,
    tenantId: tenant,
    ownerEmail: ctx.ownerEmail,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    response_mode: "query",
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });

  const authUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${params.toString()}`;

  res.json({
    authUrl,
    clientIdConfigured: Boolean(clientId),
    redirectUri,
    tenantId: tenant,
    requiredScopes: [...AZURE_REQUIRED_GRAPH_SCOPES],
  });
});

// GET Azure OAuth 2.0 Callback — Exchanges code for access + refresh tokens, encrypts & stores in atlas_linked_accounts
router.get("/atlas/integrations/azure/callback", async (req, res): Promise<void> => {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const oauthError = typeof req.query.error === "string" ? req.query.error : "";
  const oauthErrorDesc = typeof req.query.error_description === "string" ? req.query.error_description : "";

  if (oauthError) {
    res.redirect(`/live-meetings?azure_error=${encodeURIComponent(oauthErrorDesc || oauthError)}`);
    return;
  }

  if (!code || !state) {
    res.status(400).send("Missing OAuth authorization code or state.");
    return;
  }

  const pkceEntry = consumePkceState(state);
  if (!pkceEntry) {
    res.status(400).send("OAuth state expired or invalid. Please initiate 'Connect Microsoft 365' again.");
    return;
  }

  const workspaceId = pkceEntry.metadata?.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe";
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
  const redirectUri = pkceEntry.metadata?.redirectUri || `${proto}://${req.get("host")}/api/atlas/integrations/azure/callback`;
  const tenantId = pkceEntry.metadata?.tenantId;

  try {
    const exchanged = await exchangeAzureOAuthCode({
      code,
      redirectUri,
      codeVerifier: pkceEntry.verifier,
      tenantId,
    });

    const accountEmail = exchanged.userEmail || pkceEntry.metadata?.ownerEmail || "deepak.paranjape@kentplc.com";
    const existing = await db
      .select()
      .from(atlasLinkedAccountsTable)
      .where(
        and(
          eq(atlasLinkedAccountsTable.workspaceId, workspaceId),
          eq(atlasLinkedAccountsTable.accountEmail, accountEmail),
        ),
      )
      .limit(1);

    const encAccess = encryptCredential(exchanged.accessToken);
    const encRefresh = exchanged.refreshToken ? encryptCredential(exchanged.refreshToken) : null;

    if (existing[0]) {
      await db
        .update(atlasLinkedAccountsTable)
        .set({
          accessToken: encAccess,
          refreshToken: encRefresh || existing[0].refreshToken,
          tenantId: tenantId || existing[0].tenantId,
          displayName: exchanged.displayName || existing[0].displayName,
          syncEnabled: true,
          lastSyncedAt: new Date(),
        })
        .where(eq(atlasLinkedAccountsTable.id, existing[0].id));
    } else {
      await db.insert(atlasLinkedAccountsTable).values({
        workspaceId,
        accountType: "teams_company",
        accountEmail,
        displayName: exchanged.displayName || accountEmail,
        accessToken: encAccess,
        refreshToken: encRefresh,
        tenantId: tenantId || null,
        syncEnabled: true,
        lastSyncedAt: new Date(),
      });
    }

    // Trigger immediate cloud calendar sync now that Microsoft 365 OAuth is active
    void fetchLiveTeamsMeetings(workspaceId, "user_deepak_sme", { accessToken: exchanged.accessToken }).catch(() => {});

    res.redirect(`/live-meetings?azure=connected&email=${encodeURIComponent(accountEmail)}`);
  } catch (err: any) {
    logger.error({ err: err?.message }, "Azure OAuth callback failed");
    res.redirect(`/live-meetings?azure_error=${encodeURIComponent(err?.message || "OAuth token exchange failed")}`);
  }
});

// DELETE unlink an account
router.delete("/atlas/integrations/accounts/:id", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { id } = req.params;
  await db
    .delete(atlasLinkedAccountsTable)
    .where(
      and(
        eq(atlasLinkedAccountsTable.id, id),
        eq(atlasLinkedAccountsTable.workspaceId, ctx.workspaceId)
      )
    );

  res.json({ success: true, message: "Linked account removed successfully" });
});

// POST sync all linked accounts immediately
router.post("/atlas/integrations/accounts/sync-all", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const result = await syncAllLinkedAccounts(ctx.workspaceId, ctx.userId);
  res.json(result);
});

router.post("/atlas/integrations/outlook/sync", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const targetEmail = (req.body?.accountEmail || req.body?.targetEmail || req.body?.email || ctx.ownerEmail)?.trim().toLowerCase();
  logger.info({ workspaceId: ctx.workspaceId, userId: ctx.userId, targetEmail }, "Initiating Outlook email sync for workspace");

  // If email password was provided during ingestion prompt, encrypt and securely persist
  if (req.body?.password) {
    try {
      const { encryptCredential } = await import("../lib/authCrypto.js");
      const encPassword = encryptCredential(req.body.password);
      await db
        .update(atlasUsersTable)
        .set({ encryptedEmailPassword: encPassword })
        .where(eq(atlasUsersTable.id, ctx.userId));
    } catch (authErr: any) {
      logger.warn({ err: authErr?.message }, "Could not update encrypted email password");
    }
  }

  const count = Math.min(Number(req.body?.count) || 500, 2000);
  const sinceHours = Number(req.body?.sinceHours) || 0;
  const sinceDate = typeof req.body?.sinceDate === "string" ? req.body.sinceDate : "";
  const unreadOnly = req.body?.unreadOnly === true;
  const generateDraft = req.body?.generateDraft === true || req.body?.autoDraft === true;

  // On Windows (SME workstation with live desktop Outlook running):
  if (process.platform === "win32") {
    try {
      const desktop = await syncOutlookDesktop(ctx.workspaceId, ctx.userId, {
        count,
        sinceHours,
        sinceDate,
        unreadOnly,
        targetEmail,
        generateDraft,
      });
      if (desktop.success && (desktop.drafted > 0 || (desktop.ingested ?? 0) > 0 || desktop.scanned > 0)) {
        res.json(desktop);
        return;
      }
    } catch (desktopErr: any) {
      logger.warn({ err: desktopErr?.message }, "Windows desktop Outlook sync attempted but fell through to Graph");
    }
  }

  const msGraph = getMSGraphConfig();
  const graphConfigured = Boolean(msGraph.accessToken || (msGraph.clientId && msGraph.clientSecret));

  // Preferred in cloud / Render when the tenant has granted app access:
  if (graphConfigured) {
    const result = await fetchLiveOutlookEmails(ctx.workspaceId, ctx.userId, targetEmail, generateDraft);
    if (result.success) {
      res.json(result);
      return;
    }
  }

  // On Windows workstation: signed-in Outlook desktop app (no admin consent needed)
  if (process.platform === "win32") {
    const desktop = await syncOutlookDesktop(ctx.workspaceId, ctx.userId, {
      count,
      sinceHours,
      sinceDate,
      unreadOnly,
      targetEmail,
      generateDraft,
    });
    if (!desktop.success) {
      res.status(502).json(desktop);
      return;
    }
    res.json(desktop);
    return;
  }

  // Cloud / Render environment: verify workstation companion health and refresh cloud-synced mailbox records
  try {
    const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
    const health = await getClientAppHealth(ctx.workspaceId);
    const { atlasEmailDraftsTable, atlasSentEmailsTable } = await import("@workspace/db");

    const [inboxRows, sentRows] = await Promise.all([
      db.select({ id: atlasEmailDraftsTable.id }).from(atlasEmailDraftsTable).where(eq(atlasEmailDraftsTable.workspaceId, ctx.workspaceId)),
      db.select({ id: atlasSentEmailsTable.id }).from(atlasSentEmailsTable).where(eq(atlasSentEmailsTable.workspaceId, ctx.workspaceId)),
    ]);

    const inboxCount = inboxRows.length;
    const sentCount = sentRows.length;
    const alertMessage = !health.apps.outlook.running
      ? `Microsoft Outlook (OUTLOOK.EXE) is currently closed on your Windows workstation. Please open Outlook (${targetEmail}) so the background workstation companion can sync new received and sent emails into your cloud inbox.`
      : "";

    res.json({
      success: true,
      isCloud: true,
      scanned: inboxCount,
      ingested: 0,
      drafted: 0,
      inboxCount,
      sentCount,
      alertMessage,
      health,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Failed to refresh cloud mailbox status.",
    });
  }
});

// Read-only previews of the signed-in Outlook desktop mailbox (nothing is stored or sent).
router.get("/atlas/integrations/outlook/desktop/inbox", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  try {
    const count = Math.min(Number(req.query.count) || 10, 50);
    const mails = await readOutlookInbox(count, Number(req.query.sinceHours) || 0, req.query.unreadOnly === "true");
    res.json({ source: "outlook_desktop", folder: "inbox", count: mails.length, emails: mails.map((m) => ({ ...m, body: m.body.slice(0, 300) })) });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || "Outlook desktop unavailable" });
  }
});

router.get("/atlas/integrations/outlook/desktop/sent", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  try {
    const count = Math.min(Number(req.query.count) || 10, 50);
    const mails = await readOutlookSent(count, Number(req.query.sinceHours) || 0);
    res.json({ source: "outlook_desktop", folder: "sent", count: mails.length, emails: mails.map((m) => ({ ...m, body: m.body.slice(0, 300) })) });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || "Outlook desktop unavailable" });
  }
});

async function triggerWorkstationCalendarSync(
  workspaceId: string,
  daysAhead: number,
  targetEmail: string,
) {
  const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
  const { atlasLiveMeetingsTable } = await import("@workspace/db");

  const requestStartedAt = new Date();
  let companionOnline = false;
  let syncResult: any = null;
  let syncedLiveFromWorkstation = false;

  try {
    const existingHealth = await db.execute(sql`
      SELECT last_heartbeat FROM atlas_app_health WHERE workspace_id = ${workspaceId} LIMIT 1
    `);
    const lastHb = (existingHealth as any)?.rows?.[0]?.last_heartbeat;
    if (lastHb) {
      const hbAgeMs = Date.now() - new Date(lastHb).getTime();
      companionOnline = !Number.isNaN(hbAgeMs) && hbAgeMs < 120_000;
    }

    // Signal workstation companion to run an immediate calendar sync
    await db.execute(sql`
      UPDATE atlas_app_health
      SET calendar_sync_requested_at = ${requestStartedAt}
      WHERE workspace_id = ${workspaceId}
    `);

    if (companionOnline) {
      // Wait up to 18s for the Windows companion (3s watcher) to finish live Outlook COM calendar sync
      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        const poll = await db.execute(sql`
          SELECT last_calendar_sync_at, last_calendar_sync_result
          FROM atlas_app_health
          WHERE workspace_id = ${workspaceId}
          LIMIT 1
        `);
        const row = (poll as any)?.rows?.[0];
        if (row?.last_calendar_sync_at) {
          const syncedAtMs = new Date(row.last_calendar_sync_at).getTime();
          if (!Number.isNaN(syncedAtMs) && syncedAtMs >= requestStartedAt.getTime() - 2000) {
            syncResult = row.last_calendar_sync_result || {};
            syncedLiveFromWorkstation = true;
            break;
          }
        }
      }
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "On-demand workstation calendar sync signal warning");
  }

  const health = await getClientAppHealth(workspaceId);
  const allMeetings = await db
    .select({
      id: atlasLiveMeetingsTable.id,
      scheduledAt: atlasLiveMeetingsTable.scheduledAt,
      botStatus: atlasLiveMeetingsTable.botStatus,
    })
    .from(atlasLiveMeetingsTable)
    .where(eq(atlasLiveMeetingsTable.workspaceId, workspaceId));

  const nowMs = Date.now();
  const maxMs = nowMs + daysAhead * 24 * 60 * 60 * 1000;
  const upcomingCount = allMeetings.filter((m) => {
    if (m.botStatus === "in_call") return true;
    if (!m.scheduledAt) return false;
    const t = new Date(m.scheduledAt).getTime();
    return !Number.isNaN(t) && t >= nowMs && t <= maxMs;
  }).length;

  let alertMessage = "";
  if (!companionOnline) {
    alertMessage = `Your Windows workstation sync companion (ProjectAtlasDesktopSyncCompanion) is not currently sending heartbeats. Make sure your PC is awake so it can sync your Outlook/Teams calendar (${targetEmail}).`;
  } else if (syncedLiveFromWorkstation && syncResult?.success === false) {
    alertMessage = `Workstation companion attempted calendar sync for ${targetEmail} and reported: ${syncResult.error || "Unknown Outlook COM error"}. Try opening Microsoft Outlook desktop and clicking Sync again.`;
  } else if (!syncedLiveFromWorkstation) {
    alertMessage = `Sync request was queued on your Windows workstation, but Outlook took longer than 18 seconds to respond. Refresh in a few seconds to see newly synced meetings.`;
  }

  return {
    success: true,
    isCloud: true,
    syncedLiveFromWorkstation,
    daysAhead,
    scanned: syncResult?.scanned ?? upcomingCount,
    added: syncResult?.added ?? 0,
    updated: syncResult?.updated ?? 0,
    pruned: syncResult?.pruned ?? 0,
    count: upcomingCount,
    upcomingCount,
    alertMessage,
    health,
  };
}

router.post("/atlas/integrations/teams/sync", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const wsGraph = await getWorkspaceValidGraphToken(ctx.workspaceId);
  if (wsGraph.accessToken) {
    const result = await fetchLiveTeamsMeetings(ctx.workspaceId, ctx.userId, { accessToken: wsGraph.accessToken });
    if (result.success) {
      res.json({ ...result, syncedViaAzureOAuth: true });
      return;
    }
  }

  // Fallback to real workstation Outlook/Teams calendar sync when MS Graph API tokens are not configured
  const targetEmail = (ctx.ownerEmail || "deepak.paranjape@kentplc.com").trim().toLowerCase();
  if (process.platform === "win32") {
    const { syncOutlookCalendar } = await import("../lib/integrations/outlookCalendar.js");
    const desktopRes = await syncOutlookCalendar(ctx.workspaceId, 7, targetEmail);
    res.json({ ...desktopRes, count: desktopRes.added ?? 0 });
    return;
  }

  const workstationResult = await triggerWorkstationCalendarSync(ctx.workspaceId, 7, targetEmail);
  res.json(workstationResult);
});

router.post("/atlas/integrations/teams/calling/join", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { meetingUrl, botDisplayName } = req.body;
  if (!meetingUrl) {
    res.status(400).json({ error: "meetingUrl is required to trigger Teams Graph Calling join." });
    return;
  }

  const result = await joinTeamsLiveCallMediaStream(ctx.workspaceId, { meetingUrl, botDisplayName });
  res.json(result);
});

router.post("/atlas/integrations/teams/browser-bot/join", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { meetingUrl, botDisplayName, autoQnA, trackAttendance, extractActions } = req.body;
  if (!meetingUrl) {
    res.status(400).json({ error: "meetingUrl is required." });
    return;
  }

  const result = await deployTeamsWebBrowserBot({
    workspaceId: ctx.workspaceId,
    meetingUrl,
    botDisplayName,
    autoQnA,
    trackAttendance,
    extractActions,
  });
  res.json(result);
});

router.post("/atlas/integrations/teams/browser-bot/transcript", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  const workspaceId = ctx?.workspaceId || "default";
  const { liveMeetingId, speakerName, text } = req.body;

  if (!text) {
    res.status(400).json({ error: "text is required" });
    return;
  }

  const { handleLiveMeetingChunk } = await import("../lib/integrations/teamsBrowserBot");
  const result = await handleLiveMeetingChunk(workspaceId, liveMeetingId || "live_teams", speakerName || "Speaker", text);
  res.json(result);
});

router.post("/atlas/integrations/teams/chat/message", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  const { workspaceId: bodyWsId, chatId, messageId, senderName, senderEmail, chatType, messageText, isMentioned, isReplyToDeepak, threadHistory } = req.body;
  const workspaceId = bodyWsId || ctx?.workspaceId || "default";

  if (!messageText || !senderName) {
    res.status(400).json({ error: "messageText and senderName are required fields." });
    return;
  }

  const { processTeamsChatMessage } = await import("../lib/integrations/teamsChatBot");
  const result = await processTeamsChatMessage({
    workspaceId,
    chatId: chatId || "teams_chat_001",
    messageId: messageId || `msg_${Date.now()}`,
    senderName,
    senderEmail,
    chatType: chatType || "group_chat",
    messageText,
    isMentioned: Boolean(isMentioned),
    isReplyToDeepak: Boolean(isReplyToDeepak),
    threadHistory: Array.isArray(threadHistory) ? threadHistory : [],
  });

  res.json(result);
});



router.post("/atlas/integrations/zoom/sync", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const result = await fetchLiveZoomMeetings(ctx.workspaceId, ctx.userId);
  if (!result.success && result.requiresSetup) {
    res.status(400).json(result);
    return;
  }

  res.json(result);
});

router.post("/atlas/integrations/zoom/webhook", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  const workspaceId = ctx?.workspaceId || "default";

  const result = await handleZoomWebhookEvent(workspaceId, req.body);
  res.json({ status: "received", result });
});

router.post("/atlas/integrations/outlook/webhook", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  const workspaceId = ctx?.workspaceId || "default";
  const userId = ctx?.userId || "user_deepak_sme";

  if (req.body?.value) {
    for (const notification of req.body.value) {
      if (notification.resourceData) {
        await fetchLiveOutlookEmails(workspaceId, userId);
      }
    }
  }

  res.json({ status: "acknowledged" });
});

// GET real-time health and readiness of Outlook, Teams, and Zoom
router.get("/atlas/integrations/client-health", async (req, res): Promise<void> => {
  const workspaceId = "1a39970a-abf0-48c3-8b89-08b669e80bbe";
  const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
  const report = await getClientAppHealth(workspaceId);
  res.json(report);
});

// POST trigger on-demand re-check of client applications and sync health
router.post("/atlas/integrations/client-health/recheck", async (req, res): Promise<void> => {
  const workspaceId = "1a39970a-abf0-48c3-8b89-08b669e80bbe";
  const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
  const report = await getClientAppHealth(workspaceId);
  res.json({ success: true, report });
});

// GET Outlook Desktop status (works on both Windows desktop and Render cloud via workstation heartbeat)
router.get("/atlas/integrations/outlook/status", async (req, res): Promise<void> => {
  const workspaceId = "1a39970a-abf0-48c3-8b89-08b669e80bbe";
  const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
  const health = await getClientAppHealth(workspaceId);
  const isRunning = health.apps.outlook.running;
  res.json({
    platform: process.platform,
    isDesktopAvailable: process.platform === "win32",
    isRunning,
    lastCheckedAt: health.lastCheckedAt,
    account: "deepak.paranjape@kentplc.com",
    message: isRunning
      ? "Outlook desktop app is active and syncing your upcoming 7-day calendar."
      : "Outlook is not currently running on your workstation. Please open the Outlook desktop app to allow calendar sync.",
  });
});

// POST sync Outlook Calendar meetings (next 7 days only) into atlas_live_meetings
router.post("/atlas/integrations/outlook/calendar/sync", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const targetEmail = (req.body?.targetEmail || req.body?.accountEmail || req.body?.email || ctx.ownerEmail || "deepak.paranjape@kentplc.com").trim().toLowerCase();
  const requestedDays = Number(req.body?.daysAhead);
  const daysAhead = requestedDays > 0 && requestedDays <= 7 ? requestedDays : 7;

  if (process.platform === "win32") {
    const { syncOutlookCalendar } = await import("../lib/integrations/outlookCalendar.js");
    const result = await syncOutlookCalendar(ctx.workspaceId, daysAhead, targetEmail);
    res.json({
      ...result,
      count: result.added ?? 0,
    });
    return;
  }

  // Cloud / Render environment: try connected Workspace Azure OAuth or env MS Graph first, otherwise trigger live workstation companion sync
  const wsGraph = await getWorkspaceValidGraphToken(ctx.workspaceId);
  if (wsGraph.accessToken) {
    const graphResult = await fetchLiveTeamsMeetings(ctx.workspaceId, ctx.userId, { accessToken: wsGraph.accessToken });
    if (graphResult.success) {
      res.json({ ...graphResult, syncedViaAzureOAuth: true });
      return;
    }
  }

  try {
    const workstationResult = await triggerWorkstationCalendarSync(ctx.workspaceId, daysAhead, targetEmail);
    res.json(workstationResult);
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Failed to refresh cloud calendar meetings.",
    });
  }
});

// GET universal sync status across all workspaces
router.get("/atlas/integrations/sync/status", async (_req, res): Promise<void> => {
  const { getSyncStatus } = await import("../lib/integrations/teamsSyncService.js");
  const status = await getSyncStatus();
  res.json(status);
});

// GET chat messages from MS Teams and Zoom
router.get("/atlas/chat-drafts", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const platform = req.query.platform as string | undefined;
  const status = req.query.status as string | undefined;

  try {
    const { db, atlasChatDraftsTable } = await import("@workspace/db");
    const { eq, and, desc } = await import("drizzle-orm");

    const conditions = [eq(atlasChatDraftsTable.workspaceId, ctx.workspaceId)];
    if (platform && platform !== "all") {
      conditions.push(eq(atlasChatDraftsTable.platform, platform));
    }
    if (status && status !== "all") {
      conditions.push(eq(atlasChatDraftsTable.status, status));
    }

    const chatDrafts = await db
      .select()
      .from(atlasChatDraftsTable)
      .where(and(...conditions))
      .orderBy(desc(atlasChatDraftsTable.createdAt));

    res.json({ chatDrafts });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Failed to fetch chat drafts");
    res.json({ chatDrafts: [] });
  }
});

// POST ingest a new chat message from MS Teams or Zoom
router.post("/atlas/chat-drafts/ingest", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { platform, chatId, senderName, senderEmail, incomingMessage } = req.body;
  if (!chatId || !senderName || !incomingMessage) {
    res.status(400).json({ error: "Missing required fields (chatId, senderName, incomingMessage)" });
    return;
  }

  const { ingestCleanChatMessage } = await import("../lib/integrations/chatMonitoringService.js");
  const result = await ingestCleanChatMessage({
    workspaceId: ctx.workspaceId,
    platform: platform === "zoom" ? "zoom" : "teams",
    chatId: String(chatId),
    senderName: String(senderName),
    senderEmail: senderEmail ? String(senderEmail) : undefined,
    incomingMessage: String(incomingMessage),
  });

  res.status(201).json(result);
});

// POST generate AI draft reply for a user-selected chat message
router.post("/atlas/chat-drafts/:id/generate-draft", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { id } = req.params;
  const { generateDraftForChatMessage } = await import("../lib/integrations/chatMonitoringService.js");
  const result = await generateDraftForChatMessage(ctx.workspaceId, id);

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result);
});

// PATCH edit draft response text
router.patch("/atlas/chat-drafts/:id", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { id } = req.params;
  const { twinDraftResponse, reasoning } = req.body;

  const { db, atlasChatDraftsTable } = await import("@workspace/db");
  const { eq, and } = await import("drizzle-orm");

  const [updated] = await db
    .update(atlasChatDraftsTable)
    .set({
      twinDraftResponse,
      reasoning: reasoning !== undefined ? reasoning : undefined,
    })
    .where(
      and(
        eq(atlasChatDraftsTable.id, id),
        eq(atlasChatDraftsTable.workspaceId, ctx.workspaceId),
      ),
    )
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Draft not found" });
    return;
  }

  res.json(updated);
});

// POST approve draft response
router.post("/atlas/chat-drafts/:id/approve", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { id } = req.params;
  const { db, atlasChatDraftsTable } = await import("@workspace/db");
  const { eq, and } = await import("drizzle-orm");

  const [updated] = await db
    .update(atlasChatDraftsTable)
    .set({
      status: "approved",
      authorizedAt: new Date(),
    })
    .where(
      and(
        eq(atlasChatDraftsTable.id, id),
        eq(atlasChatDraftsTable.workspaceId, ctx.workspaceId),
      ),
    )
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Draft not found" });
    return;
  }

  res.json({ success: true, record: updated });
});

// DELETE chat draft
router.delete("/atlas/chat-drafts/:id", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { id } = req.params;
  const { db, atlasChatDraftsTable } = await import("@workspace/db");
  const { eq, and } = await import("drizzle-orm");

  await db
    .delete(atlasChatDraftsTable)
    .where(
      and(
        eq(atlasChatDraftsTable.id, id),
        eq(atlasChatDraftsTable.workspaceId, ctx.workspaceId),
      ),
    );

  res.json({ success: true, id });
});

// POST clear all chat drafts for this workspace
router.post("/atlas/chat-drafts/clear", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const { clearAllChatDrafts } = await import("../lib/integrations/chatMonitoringService.js");
  const count = await clearAllChatDrafts(ctx.workspaceId);
  res.json({ success: true, clearedCount: count });
});

// POST sync Teams & Zoom messages from workstation
router.post("/atlas/integrations/chat/sync", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  if (process.platform === "win32") {
    const { syncTeamsAndZoomMessages } = await import("../lib/integrations/chatMonitoringService.js");
    const report = await syncTeamsAndZoomMessages(ctx.workspaceId);
    res.json(report);
  } else {
    // Cloud/Render environment: read desktop application health and synced messages from Supabase
    try {
      const { getClientAppHealth } = await import("../lib/integrations/appHealthService.js");
      const health = await getClientAppHealth(ctx.workspaceId);

      const { db, atlasChatDraftsTable } = await import("@workspace/db");
      const { eq } = await import("drizzle-orm");
      const allDrafts = await db
        .select()
        .from(atlasChatDraftsTable)
        .where(eq(atlasChatDraftsTable.workspaceId, ctx.workspaceId));

      const teamsCount = allDrafts.filter((d) => d.platform === "teams").length;
      const zoomCount = allDrafts.filter((d) => d.platform === "zoom").length;

      let alertMessage = "";
      if (!health.apps.teams.running) {
        alertMessage = "Microsoft Teams is not running in your workstation's system tasks. Please open the Teams desktop app to ingest messages.";
      } else if (!health.apps.zoom.running) {
        alertMessage = "Zoom Workplace is not running in your workstation's system tasks. Please open the Zoom desktop app to ingest meeting chats.";
      }

      res.json({
        teamsCount,
        zoomCount,
        totalNew: 0,
        isCloud: true,
        health,
        alertMessage,
      });
    } catch (err: any) {
      res.json({ teamsCount: 0, zoomCount: 0, totalNew: 0 });
    }
  }
});

// POST workstation companion live utterance evaluation (Smart Speak vs Type decision engine)
router.post("/atlas/integrations/companion/live-evaluate", async (req, res): Promise<void> => {
  try {
    const { workspaceId, liveMeetingId, speakerName, text, sourceChannel, roomActive, deferMarkAnswered } = req.body || {};
    if (!workspaceId || !liveMeetingId || !text) {
      res.status(400).json({ error: "workspaceId, liveMeetingId, and text are required." });
      return;
    }

    const { atlasLiveMeetingsTable } = await import("@workspace/db");
    const [meeting] = await db
      .select({ id: atlasLiveMeetingsTable.id, botStatus: atlasLiveMeetingsTable.botStatus })
      .from(atlasLiveMeetingsTable)
      .where(
        and(
          eq(atlasLiveMeetingsTable.id, String(liveMeetingId)),
          eq(atlasLiveMeetingsTable.workspaceId, String(workspaceId)),
        ),
      )
      .limit(1);

    if (!meeting || (meeting.botStatus !== "in_call" && meeting.botStatus !== "scheduled")) {
      res.status(404).json({ error: "Active live meeting session not found." });
      return;
    }

    const { processLiveTranscriptChunk } = await import("../lib/atlasMeetingBot.js");
    const result = await processLiveTranscriptChunk(
      String(workspaceId),
      String(liveMeetingId),
      String(speakerName || "Meeting Speaker"),
      String(text),
      {
        sourceChannel: sourceChannel === "chat" ? "chat" : "voice",
        roomActive: Boolean(roomActive),
        deferMarkAnswered: Boolean(deferMarkAnswered),
      },
    );

    res.json(result);
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Companion live-evaluate notice");
    res.status(500).json({ error: err?.message || "Evaluation failed" });
  }
});

// GET live meeting companion session state (effective mode, bot introduction status, and answered/unanswered question ledger)
router.get("/atlas/integrations/companion/meeting-questions", async (req, res): Promise<void> => {
  try {
    const workspaceId = String(req.query.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe");
    const liveMeetingId = String(req.query.liveMeetingId || "");
    if (!liveMeetingId) {
      res.status(400).json({ error: "liveMeetingId is required" });
      return;
    }
    const { getMeetingCompanionSessionState } = await import("../lib/atlasMeetingBot.js");
    const state = await getMeetingCompanionSessionState(workspaceId, liveMeetingId);
    res.json(state);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to load meeting question ledger" });
  }
});

// POST mark a live meeting question as answered (called immediately after voice/chat delivery completes)
router.post("/atlas/integrations/companion/mark-question-answered", async (req, res): Promise<void> => {
  try {
    const {
      workspaceId,
      liveMeetingId,
      questionId,
      questionKey,
      questionText,
      triggerId,
      deliveryChannel,
      status,
      replyPreview,
    } = req.body || {};
    if (!workspaceId || !liveMeetingId) {
      res.status(400).json({ error: "workspaceId and liveMeetingId are required" });
      return;
    }
    const { markMeetingQuestionAnswered } = await import("../lib/atlasMeetingBot.js");
    const out = await markMeetingQuestionAnswered(String(workspaceId), String(liveMeetingId), {
      questionId: questionId ? String(questionId) : undefined,
      questionKey: questionKey ? String(questionKey) : undefined,
      questionText: questionText ? String(questionText) : undefined,
      triggerId: triggerId ? String(triggerId) : undefined,
      deliveryChannel,
      status: status === "deferred" ? "deferred" : "answered",
      replyPreview: replyPreview ? String(replyPreview) : undefined,
    });
    res.json(out);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to mark question answered" });
  }
});

// POST record that the bot has introduced itself once participants joined the live meeting
router.post("/atlas/integrations/companion/mark-introduced", async (req, res): Promise<void> => {
  try {
    const { workspaceId, liveMeetingId, introText, deliveryChannel } = req.body || {};
    if (!workspaceId || !liveMeetingId) {
      res.status(400).json({ error: "workspaceId and liveMeetingId are required" });
      return;
    }
    const { markMeetingBotIntroduced } = await import("../lib/atlasMeetingBot.js");
    const out = await markMeetingBotIntroduced(String(workspaceId), String(liveMeetingId), {
      introText: String(
        introText ||
          "Hello everyone. This is Deepak's AI Representative attending on Deepak's behalf to capture meeting notes and assist with any questions directed to Deepak.",
      ),
      deliveryChannel:
        deliveryChannel === "chat" || deliveryChannel === "voice_and_chat" ? deliveryChannel : "voice",
    });
    res.json(out);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to mark bot introduced" });
  }
});

// Local Workstation Companion State & Policy Loopback Endpoints (used when ATLAS_LOCAL_API_ONLY=true on embedded PGlite)
router.get("/atlas/integrations/companion/policy", async (req, res): Promise<void> => {
  try {
    const workspaceId = String(req.query.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe");
    const { atlasTwinPreferencesTable } = await import("@workspace/db");
    const { normalizeMeetingPolicy } = await import("../lib/meetingGuidelines.js");
    const [pref] = await db
      .select({ meetingInteractionPolicy: atlasTwinPreferencesTable.meetingInteractionPolicy })
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, workspaceId))
      .limit(1);
    res.json({ policy: normalizeMeetingPolicy(pref?.meetingInteractionPolicy) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Policy lookup failed" });
  }
});

router.patch("/atlas/integrations/companion/meeting-state", async (req, res): Promise<void> => {
  try {
    const { meetingId, fields } = req.body || {};
    if (!meetingId || !fields || typeof fields !== "object") {
      res.status(400).json({ error: "meetingId and fields are required" });
      return;
    }
    const { atlasLiveMeetingsTable } = await import("@workspace/db");
    const safeUpdate: Record<string, any> = {};
    if (fields.bot_status !== undefined) safeUpdate.botStatus = String(fields.bot_status);
    if (fields.alarm_status !== undefined) safeUpdate.alarmStatus = String(fields.alarm_status);
    if (fields.bot_display_name !== undefined) safeUpdate.botDisplayName = String(fields.bot_display_name);
    if (fields.last_alarm_error !== undefined) safeUpdate.lastAlarmError = fields.last_alarm_error ? String(fields.last_alarm_error) : null;
    if (fields.joined_at !== undefined) safeUpdate.joinedAt = fields.joined_at ? new Date(fields.joined_at) : null;
    if (fields.left_at !== undefined) safeUpdate.leftAt = fields.left_at ? new Date(fields.left_at) : null;

    if (Object.keys(safeUpdate).length > 0) {
      const [updated] = await db
        .update(atlasLiveMeetingsTable)
        .set(safeUpdate)
        .where(eq(atlasLiveMeetingsTable.id, String(meetingId)))
        .returning();

      // Automatically compile MOM + Preliminary Analysis and email Deepak the moment a live Teams call finishes
      if (updated && safeUpdate.botStatus === "left" && !updated.momEmailedAt) {
        const hasTranscript = Array.isArray(updated.transcriptLog) && updated.transcriptLog.length > 0;
        if (hasTranscript) {
          const { generateAndEmailMeetingBriefing } = await import("../lib/atlasMeetingBot.js");
          void generateAndEmailMeetingBriefing(updated.workspaceId, updated.id, {
            sendEmail: true,
          }).catch((momErr: any) => {
            logger.warn({ err: momErr?.message, meetingId: updated.id }, "Auto post-call MOM email notice");
          });
        }
      }
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "State update failed" });
  }
});

// POST local companion TTS synthesis endpoint — keeps encrypted ElevenLabs/Azure/OpenAI keys strictly inside API server
router.post("/atlas/integrations/companion/tts", async (req, res): Promise<void> => {
  try {
    const { text, voiceProvider, voiceName, speechRate, workspaceId } = req.body || {};
    if (!text || typeof text !== "string") {
      res.status(400).json({ error: "text is required" });
      return;
    }
    const { synthesizeVoiceWavBuffer } = await import("../lib/atlasVoiceEngine.js");
    const synth = await synthesizeVoiceWavBuffer({
      workspaceId: typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : undefined,
      text,
      voiceProvider: voiceProvider || "windows_neural_tts",
      voiceName: typeof voiceName === "string" ? voiceName : "",
      speechRate: Number(speechRate || 1.0),
    });
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("X-Atlas-TTS-Provider", synth.providerUsed);
    res.send(synth.wavBuffer);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Companion TTS synthesis failed" });
  }
});

export default router;


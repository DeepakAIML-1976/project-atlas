import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import {
  atlasLiveMeetingsTable,
  atlasScreenShareRelaysTable,
  db,
  type MeetingScreenShareState,
} from "@workspace/db";
import { workspaceContext } from "../lib/atlas.js";
import {
  getCompanionScreenSharePollState,
  getSafeScreenShareAlertConfig,
  hashApprovalToken,
  initiateScreenShareApprovalRequest,
  isMeetingAttendedByBot,
  listSafeOpenWindows,
  normalizeScreenShareConfig,
  recordAuthenticatedScreenShareDecision,
  recordScreenShareDecisionByToken,
  saveScreenShareAlertConfig,
} from "../lib/screenShareService.js";

const router: IRouter = Router();

function escapeHtml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// GET screen-share multi-channel alert & Twilio phone-call settings (isolated per workspace / user)
router.get("/atlas/screen-share/alert-config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  res.json({ config: getSafeScreenShareAlertConfig(ctx.workspaceId, ctx.ownerEmail) });
});

// PUT update screen-share multi-channel alert & Twilio phone-call settings (isolated per workspace / user)
router.put("/atlas/screen-share/alert-config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  const updated = saveScreenShareAlertConfig(req.body || {}, ctx.workspaceId, ctx.ownerEmail);
  res.json({ ok: true, config: updated });
});

// GET safe currently open application windows on this Windows workstation (strictly excluding Outlook, Teams, and Project Atlas)
router.get("/atlas/screen-share/open-windows", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  const windows = await listSafeOpenWindows();
  res.json({ windows });
});

// PATCH pre-selected shareable file or window configuration on a specific live meeting
router.patch("/atlas/live-meetings/:id/screen-share-config", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  const { id } = req.params;

  try {
    const [existing] = await db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(and(eq(atlasLiveMeetingsTable.id, id), eq(atlasLiveMeetingsTable.workspaceId, ctx.workspaceId)))
      .limit(1);

    if (!existing) {
      res.status(404).json({ error: "Live meeting session not found." });
      return;
    }

    const cfg = normalizeScreenShareConfig(req.body?.screenShareConfig ?? req.body);
    if (cfg?.enabled && !isMeetingAttendedByBot(existing.botStatus)) {
      res.status(400).json({
        error: "Screen-sharing approval is only allowed when the meeting is attended by the AI Bot.",
      });
      return;
    }

    const [updated] = await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareConfig: cfg })
      .where(and(eq(atlasLiveMeetingsTable.id, id), eq(atlasLiveMeetingsTable.workspaceId, ctx.workspaceId)))
      .returning();

    res.json({ ok: true, screenShareConfig: updated.screenShareConfig });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Invalid screen-share configuration." });
  }
});

// POST authenticated UI decision (Approve / Deny / Stop Sharing) from Live Bot Control Center
router.post("/atlas/live-meetings/:id/screen-share-decision", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;
  const { id } = req.params;
  const rawDecision = String(req.body?.decision || "").toLowerCase();
  const decision =
    rawDecision === "approved" || rawDecision === "approve"
      ? "approved"
      : rawDecision === "stop" || rawDecision === "stop_requested"
        ? "stop"
        : "denied";

  const out = await recordAuthenticatedScreenShareDecision({
    workspaceId: ctx.workspaceId,
    liveMeetingId: id,
    decision,
    via: "ui",
  });
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json(out);
});

// POST test alert / call to verify Deepak's Outlook Mobile + Twilio Phone Call / WhatsApp / SMS setup
router.post("/atlas/screen-share/test-alert", async (req, res): Promise<void> => {
  const ctx = await workspaceContext(req, res);
  if (!ctx) return;

  const meetings = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(eq(atlasLiveMeetingsTable.workspaceId, ctx.workspaceId));

  const attendedMeeting = meetings.find((m) => isMeetingAttendedByBot(m.botStatus));

  if (!attendedMeeting) {
    res.status(400).json({
      error:
        "Arm 'Attend with AI Bot' on at least one meeting first — screen-sharing approval is only allowed when a meeting is attended by the AI Bot.",
    });
    return;
  }

  const anyMeeting = attendedMeeting;

  // Temporarily ensure a safe mock share target exists if none set yet for testing the alert channel
  const restoreNull = !anyMeeting.screenShareConfig?.enabled;
  if (restoreNull) {
    await db
      .update(atlasLiveMeetingsTable)
      .set({
        screenShareConfig: {
          enabled: true,
          targetType: "window",
          windowTitleMatch: "Project-5884-Drawing-Preview.pdf",
          displayLabel: "Project-5884-Drawing-Preview.pdf (Test)",
        },
      })
      .where(eq(atlasLiveMeetingsTable.id, anyMeeting.id));
  }

  const created = await initiateScreenShareApprovalRequest({
    workspaceId: ctx.workspaceId,
    liveMeetingId: anyMeeting.id,
    requestedBy: "Test Meeting Participant",
    requestText: `${ctx.ownerName.split(" ")[0] || "Team"}, can you share the project drawing on screen?`,
    awaitAlerts: true,
  });

  if (restoreNull) {
    await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareConfig: anyMeeting.screenShareConfig ?? null })
      .where(eq(atlasLiveMeetingsTable.id, anyMeeting.id));
  }

  res.json({
    ok: created.created,
    requestId: created.requestId,
    alertSummary: created.alertSummary || [],
    channelErrors: created.channelErrors || [],
    expiresAt: created.expiresAt,
  });
});

// ============================================================================
// PUBLIC TOKEN-SIGNED CLOUD RELAY & MOBILE 1-CLICK APPROVAL / TWILIO ENDPOINTS
// (Secured by 192-bit cryptographic one-time token SHA-256 hash verification)
// ============================================================================

// POST register a pending 3-minute approval token on the Cloud Relay from a Local Workstation
router.post("/atlas/screen-share/relay/register", async (req, res): Promise<void> => {
  try {
    const { requestId, workspaceId, liveMeetingId, meetingTitle, requestedBy, targetLabel, tokenHash, expiresAt } =
      req.body || {};
    if (!requestId || !tokenHash || !expiresAt) {
      res.status(400).json({ error: "requestId, tokenHash, and expiresAt are required." });
      return;
    }

    await db
      .insert(atlasScreenShareRelaysTable)
      .values({
        requestId: String(requestId),
        workspaceId: String(workspaceId || "default"),
        liveMeetingId: String(liveMeetingId || "default"),
        meetingTitle: String(meetingTitle || "Live Teams Meeting"),
        requestedBy: String(requestedBy || "Meeting Participant"),
        targetLabel: String(targetLabel || "Pre-Selected Window"),
        tokenHash: String(tokenHash),
        status: "pending_approval",
        expiresAt: new Date(expiresAt),
      })
      .onConflictDoNothing();

    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to register screen-share relay." });
  }
});

// GET poll Cloud Relay status from Local Workstation using raw token
router.get("/atlas/screen-share/relay/poll", async (req, res): Promise<void> => {
  try {
    const requestId = String(req.query.requestId || "");
    const rawToken = String(req.query.token || "");
    if (!requestId || !rawToken) {
      res.status(400).json({ error: "requestId and token are required." });
      return;
    }

    const tokenHash = hashApprovalToken(rawToken);
    const [relay] = await db
      .select()
      .from(atlasScreenShareRelaysTable)
      .where(eq(atlasScreenShareRelaysTable.requestId, requestId))
      .limit(1);

    if (!relay || relay.tokenHash !== tokenHash) {
      res.status(404).json({ error: "Not found." });
      return;
    }

    res.json({
      requestId: relay.requestId,
      status: relay.status,
      respondedVia: relay.respondedVia,
      respondedAt: relay.respondedAt,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Poll failed." });
  }
});

// GET 1-Click Mobile / Email / SMS / WhatsApp Approval, Denial, or Remote Stop Page
router.get("/atlas/screen-share/respond", async (req, res): Promise<void> => {
  const requestId = String(req.query.requestId || "");
  const token = String(req.query.token || "");
  const rawDecision = String(req.query.decision || "").toLowerCase();
  const decision: "approved" | "denied" | "stop" =
    rawDecision === "approved" ? "approved" : rawDecision === "stop" ? "stop" : "denied";

  if (!requestId || !token) {
    res.status(400).send("Missing screen-share approval parameters.");
    return;
  }

  const out = await recordScreenShareDecisionByToken({
    requestId,
    rawToken: token,
    decision,
    via: "mobile_link",
  });

  const stopHref = `/api/atlas/screen-share/respond?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(token)}&decision=stop`;
  const title = !out.ok
    ? "Request Expired or Invalid"
    : decision === "approved"
      ? "Screen Sharing Approved"
      : decision === "stop"
        ? "Screen Sharing Stopped"
        : "Screen Sharing Declined";

  const color = !out.ok ? "#b91c1c" : decision === "approved" ? "#15803d" : decision === "stop" ? "#c65131" : "#991b1b";
  const detail = !out.ok
    ? out.error || "Unable to process request."
    : decision === "approved"
      ? `Authorized sharing ONLY "${out.targetLabel || "Pre-Selected Window"}" in "${out.meetingTitle || "Live Meeting"}". Your AI Representative will present that window within ~3 seconds.`
      : decision === "stop"
        ? `Sent remote STOP command for "${out.meetingTitle || "Live Meeting"}". Your AI Representative is closing screen sharing immediately.`
        : `Declined screen sharing in "${out.meetingTitle || "Live Meeting"}". Your AI Representative will politely inform the participants.`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Project Atlas • ${escapeHtml(title)}</title>
</head>
<body style="font-family:Segoe UI,system-ui,sans-serif;background:#f5f1e9;margin:0;padding:24px;display:flex;justify-content:center;align-items:center;min-height:85vh">
  <div style="max-width:440px;width:100%;background:#ffffff;border-radius:14px;padding:26px;box-shadow:0 8px 24px rgba(0,0,0,0.08);border-top:5px solid ${color}">
    <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;color:#6b7280;text-transform:uppercase">Project Atlas • Executive Screen-Share Control</div>
    <h1 style="font-size:22px;margin:10px 0 12px;color:${color}">${escapeHtml(title)}</h1>
    <p style="font-size:15px;line-height:1.55;color:#374151;margin:0 0 20px">${escapeHtml(detail)}</p>
    ${
      out.ok && decision === "approved"
        ? `<a href="${escapeHtml(stopHref)}" style="display:block;text-align:center;background:#dc2626;color:#fff;text-decoration:none;font-weight:700;padding:14px 18px;border-radius:9px;font-size:15px">⏹ STOP SCREEN SHARING NOW</a>`
        : ""
    }
  </div>
</body>
</html>`);
});

// POST Twilio Voice Call Keypad Gather Webhook (1 = Approve, 2 = Deny)
router.post("/atlas/screen-share/twilio-gather", async (req, res): Promise<void> => {
  const requestId = String(req.query.requestId || "");
  const token = String(req.query.token || "");
  const digits = String(req.body?.Digits || "").trim();

  res.setHeader("Content-Type", "text/xml; charset=utf-8");
  if (!requestId || !token || (digits !== "1" && digits !== "2")) {
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Matthew">Invalid selection. No screen sharing action was taken.</Say></Response>`,
    );
    return;
  }

  const decision = digits === "1" ? "approved" : "denied";
  const out = await recordScreenShareDecisionByToken({
    requestId,
    rawToken: token,
    decision,
    via: "twilio_call",
  });

  if (!out.ok) {
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Matthew">${escapeHtml(out.error || "That approval request has already expired.")}</Say></Response>`,
    );
    return;
  }

  const msg =
    decision === "approved"
      ? `Thank you Deepak. Approved. Presenting the selected window in ${out.meetingTitle || "your meeting"} now.`
      : `Understood Deepak. Screen sharing has been declined and participants will be informed politely.`;

  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Matthew">${escapeHtml(msg)}</Say></Response>`);
});

// Companion loopback endpoints used by teams_user_account_joiner.mjs every 3 seconds
router.get("/atlas/integrations/companion/screen-share-state", async (req, res): Promise<void> => {
  try {
    const workspaceId = String(req.query.workspaceId || "1a39970a-abf0-48c3-8b89-08b669e80bbe");
    const liveMeetingId = String(req.query.liveMeetingId || "");
    if (!liveMeetingId) {
      res.status(400).json({ error: "liveMeetingId is required" });
      return;
    }
    const poll = await getCompanionScreenSharePollState(workspaceId, liveMeetingId);
    res.json(poll);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to read screen-share state" });
  }
});

router.post("/atlas/integrations/companion/screen-share-ack", async (req, res): Promise<void> => {
  try {
    const { workspaceId, liveMeetingId, status, announcedDecision, lastError } = req.body || {};
    if (!workspaceId || !liveMeetingId) {
      res.status(400).json({ error: "workspaceId and liveMeetingId are required" });
      return;
    }

    const [meeting] = await db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(
        and(
          eq(atlasLiveMeetingsTable.id, String(liveMeetingId)),
          eq(atlasLiveMeetingsTable.workspaceId, String(workspaceId)),
        ),
      )
      .limit(1);

    if (!meeting || !meeting.screenShareState) {
      res.json({ ok: false });
      return;
    }

    const updatedState: MeetingScreenShareState = {
      ...meeting.screenShareState,
      ...(status ? { status } : {}),
      ...(announcedDecision !== undefined ? { announcedDecision: Boolean(announcedDecision) } : {}),
      ...(lastError !== undefined ? { lastError: lastError ? String(lastError) : null } : {}),
    };

    await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareState: updatedState })
      .where(eq(atlasLiveMeetingsTable.id, meeting.id));

    res.json({ ok: true, state: updatedState });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to update screen-share state" });
  }
});

export default router;

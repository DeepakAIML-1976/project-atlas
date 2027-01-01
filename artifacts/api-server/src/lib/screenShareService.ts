import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { and, eq } from "drizzle-orm";
import {
  atlasLiveMeetingsTable,
  atlasScreenShareRelaysTable,
  atlasTwinPreferencesTable,
  db,
  type MeetingScreenShareConfig,
  type MeetingScreenShareState,
} from "@workspace/db";
import { normalizeMeetingPolicy } from "./meetingGuidelines.js";
import { decryptCredential, encryptCredential } from "./authCrypto.js";
import { sendOutlookDesktopEmail } from "./integrations/outlookDesktop.js";
import { sendOutlookEmailViaGraph } from "./integrations/msGraph.js";
import { logger } from "./logger.js";

export const SCREEN_SHARE_APPROVAL_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

const BLOCKED_PRIVACY_TARGET_RE =
  /\b(outlook|inbox\s*-|mail\s*-|project\s*atlas|1password|bitwarden|keepass|credential|authenticator)\b/i;

export interface StoredScreenShareAlertConfig {
  ownerEmail: string;
  ownerPhone: string;
  enableEmailAlert: boolean;
  enableWorkstationChime: boolean;
  enableTwilioVoiceCall: boolean;
  enableTwilioSms: boolean;
  enableTwilioWhatsapp: boolean;
  twilioAccountSid?: string;
  twilioEncryptedAuthToken?: string;
  twilioFromPhone?: string;
  twilioWhatsappFrom?: string;
  cloudRelayBaseUrl: string;
  updatedAt: string;
}

export interface SafeScreenShareAlertConfig {
  ownerEmail: string;
  ownerPhone: string;
  enableEmailAlert: boolean;
  enableWorkstationChime: boolean;
  enableTwilioVoiceCall: boolean;
  enableTwilioSms: boolean;
  enableTwilioWhatsapp: boolean;
  twilioAccountSid: string;
  twilioAuthTokenConfigured: boolean;
  twilioAuthTokenMasked: string | null;
  twilioFromPhone: string;
  twilioWhatsappFrom: string;
  cloudRelayBaseUrl: string;
  configPath: string;
}

// Ephemeral in-memory map of requestId -> rawToken on the originating workstation so it can poll the Cloud Relay
const localActiveRequestTokens = new Map<string, string>();

export function getScreenShareAlertConfigPath(): string {
  if (process.env.ATLAS_SCREEN_SHARE_CONFIG_PATH) {
    return process.env.ATLAS_SCREEN_SHARE_CONFIG_PATH;
  }
  if (process.env.ATLAS_LOCAL_DB_DIR && process.env.ATLAS_LOCAL_DB_DIR !== "memory://") {
    return path.join(path.dirname(process.env.ATLAS_LOCAL_DB_DIR), "screen-share-alerts.json");
  }
  const baseDir =
    process.env.APPDATA ||
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), ".project-atlas");
  return path.join(baseDir, "@workspace", "atlas-desktop", "screen-share-alerts.json");
}

function readStoredAlertConfig(): StoredScreenShareAlertConfig {
  const defaults: StoredScreenShareAlertConfig = {
    ownerEmail: "deepak.paranjape@kentplc.com",
    ownerPhone: process.env.TWILIO_OWNER_PHONE || "",
    enableEmailAlert: true,
    enableWorkstationChime: true,
    enableTwilioVoiceCall: Boolean(process.env.TWILIO_ACCOUNT_SID),
    enableTwilioSms: Boolean(process.env.TWILIO_ACCOUNT_SID),
    enableTwilioWhatsapp: false,
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || "",
    twilioEncryptedAuthToken: undefined,
    twilioFromPhone: process.env.TWILIO_FROM_PHONE || "",
    twilioWhatsappFrom: process.env.TWILIO_WHATSAPP_FROM || "whatsapp:+14155238886",
    cloudRelayBaseUrl: (process.env.ATLAS_CLOUD_RELAY_URL || "https://digital-twin-suite.onrender.com").replace(/\/$/, ""),
    updatedAt: new Date().toISOString(),
  };

  try {
    const p = getScreenShareAlertConfigPath();
    if (!fs.existsSync(p)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<StoredScreenShareAlertConfig>;
    return {
      ...defaults,
      ...parsed,
      cloudRelayBaseUrl: (parsed.cloudRelayBaseUrl || defaults.cloudRelayBaseUrl).replace(/\/$/, ""),
    };
  } catch {
    return defaults;
  }
}

function resolveTwilioAuthToken(cfg: StoredScreenShareAlertConfig): string | null {
  if (cfg.twilioEncryptedAuthToken) {
    try {
      const dec = decryptCredential(cfg.twilioEncryptedAuthToken);
      if (dec && dec.trim()) return dec.trim();
    } catch {}
  }
  if (process.env.TWILIO_AUTH_TOKEN?.trim()) {
    return process.env.TWILIO_AUTH_TOKEN.trim();
  }
  return null;
}

function maskToken(val: string | null): string | null {
  if (!val) return null;
  if (val.length <= 8) return "••••••••";
  return `${val.slice(0, 4)}••••${val.slice(-4)}`;
}

export function getSafeScreenShareAlertConfig(): SafeScreenShareAlertConfig {
  const cfg = readStoredAlertConfig();
  const tok = resolveTwilioAuthToken(cfg);
  return {
    ownerEmail: cfg.ownerEmail || "deepak.paranjape@kentplc.com",
    ownerPhone: cfg.ownerPhone || "",
    enableEmailAlert: cfg.enableEmailAlert !== false,
    enableWorkstationChime: cfg.enableWorkstationChime !== false,
    enableTwilioVoiceCall: Boolean(cfg.enableTwilioVoiceCall),
    enableTwilioSms: Boolean(cfg.enableTwilioSms),
    enableTwilioWhatsapp: Boolean(cfg.enableTwilioWhatsapp),
    twilioAccountSid: cfg.twilioAccountSid || "",
    twilioAuthTokenConfigured: Boolean(tok),
    twilioAuthTokenMasked: maskToken(tok),
    twilioFromPhone: cfg.twilioFromPhone || "",
    twilioWhatsappFrom: cfg.twilioWhatsappFrom || "whatsapp:+14155238886",
    cloudRelayBaseUrl: cfg.cloudRelayBaseUrl || "https://digital-twin-suite.onrender.com",
    configPath: getScreenShareAlertConfigPath(),
  };
}

export function saveScreenShareAlertConfig(patch: Record<string, any>): SafeScreenShareAlertConfig {
  const existing = readStoredAlertConfig();
  const next: StoredScreenShareAlertConfig = {
    ...existing,
    ownerEmail:
      typeof patch.ownerEmail === "string" && patch.ownerEmail.trim()
        ? patch.ownerEmail.trim()
        : existing.ownerEmail,
    ownerPhone: typeof patch.ownerPhone === "string" ? patch.ownerPhone.trim() : existing.ownerPhone,
    enableEmailAlert:
      patch.enableEmailAlert !== undefined ? Boolean(patch.enableEmailAlert) : existing.enableEmailAlert,
    enableWorkstationChime:
      patch.enableWorkstationChime !== undefined
        ? Boolean(patch.enableWorkstationChime)
        : existing.enableWorkstationChime,
    enableTwilioVoiceCall:
      patch.enableTwilioVoiceCall !== undefined
        ? Boolean(patch.enableTwilioVoiceCall)
        : existing.enableTwilioVoiceCall,
    enableTwilioSms:
      patch.enableTwilioSms !== undefined ? Boolean(patch.enableTwilioSms) : existing.enableTwilioSms,
    enableTwilioWhatsapp:
      patch.enableTwilioWhatsapp !== undefined
        ? Boolean(patch.enableTwilioWhatsapp)
        : existing.enableTwilioWhatsapp,
    twilioAccountSid:
      typeof patch.twilioAccountSid === "string" ? patch.twilioAccountSid.trim() : existing.twilioAccountSid,
    twilioFromPhone:
      typeof patch.twilioFromPhone === "string" ? patch.twilioFromPhone.trim() : existing.twilioFromPhone,
    twilioWhatsappFrom:
      typeof patch.twilioWhatsappFrom === "string" && patch.twilioWhatsappFrom.trim()
        ? patch.twilioWhatsappFrom.trim()
        : existing.twilioWhatsappFrom,
    cloudRelayBaseUrl:
      typeof patch.cloudRelayBaseUrl === "string" && patch.cloudRelayBaseUrl.trim()
        ? patch.cloudRelayBaseUrl.trim().replace(/\/$/, "")
        : existing.cloudRelayBaseUrl,
    updatedAt: new Date().toISOString(),
  };

  if (typeof patch.twilioAuthToken === "string") {
    const cleanTok = patch.twilioAuthToken.trim();
    if (cleanTok) {
      next.twilioEncryptedAuthToken = encryptCredential(cleanTok);
    }
  }

  const filePath = getScreenShareAlertConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");
  return getSafeScreenShareAlertConfig();
}

export function normalizeScreenShareConfig(raw: unknown): MeetingScreenShareConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const enabled = Boolean(r.enabled);
  const targetType: "file" | "window" = r.targetType === "window" ? "window" : "file";
  const filePath = typeof r.filePath === "string" && r.filePath.trim() ? r.filePath.trim() : null;
  const windowTitleMatch =
    typeof r.windowTitleMatch === "string" && r.windowTitleMatch.trim() ? r.windowTitleMatch.trim() : null;

  const targetCandidate = targetType === "file" ? filePath : windowTitleMatch;
  if (targetCandidate && BLOCKED_PRIVACY_TARGET_RE.test(targetCandidate)) {
    throw new Error(
      "For security and privacy, Microsoft Outlook and Project Atlas windows cannot be selected as screen-share targets.",
    );
  }

  const derivedLabel =
    typeof r.displayLabel === "string" && r.displayLabel.trim()
      ? r.displayLabel.trim()
      : targetType === "file" && filePath
        ? path.basename(filePath)
        : windowTitleMatch || null;

  return {
    enabled,
    targetType,
    filePath,
    windowTitleMatch,
    displayLabel: derivedLabel,
  };
}

export function hashApprovalToken(rawToken: string): string {
  return crypto.createHash("sha256").update(String(rawToken || "")).digest("hex");
}

function escapeXml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function listSafeOpenWindows(): Promise<Array<{ processName: string; windowTitle: string }>> {
  if (process.platform !== "win32") return [];
  const ps = String.raw`
$ErrorActionPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$blockedProc = '^(OUTLOOK|ms-teams|Teams|Project Atlas Workstation|TextInputHost|ApplicationFrameHost|SystemSettings|SearchHost|ShellExperienceHost|LockApp)$'
$items = New-Object System.Collections.ArrayList
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object {
  $pn = [string]$_.ProcessName
  $wt = ([string]$_.MainWindowTitle).Trim()
  if ($pn -notmatch $blockedProc -and $wt.Length -ge 3 -and $wt -notmatch '(?i)(outlook|project atlas|microsoft teams)') {
    [void]$items.Add([pscustomobject]@{ processName = $pn; windowTitle = $wt })
  }
}
@($items) | ConvertTo-Json -Depth 3 -Compress
`;
  return new Promise((resolve) => {
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true },
    );
    let out = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve([]);
    }, 8000);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out.trim() || "[]");
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch {
        resolve([]);
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
  });
}

function triggerWorkstationAudibleAlert(meetingTitle: string, requestedBy: string, targetLabel: string): void {
  if (process.platform !== "win32" || process.env.NODE_ENV === "test" || process.env.ATLAS_SKIP_CHIME === "1") return;
  const ps = String.raw`
$ErrorActionPreference = "SilentlyContinue"
[console]::beep(880, 180)
[console]::beep(1174, 240)
`;
  try {
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, detached: true, stdio: "ignore" },
    );
    child.unref();
  } catch {
    logger.debug({ meetingTitle, requestedBy, targetLabel }, "Workstation chime skipped");
  }
}

async function dispatchTwilioAlerts(params: {
  cfg: StoredScreenShareAlertConfig;
  requestId: string;
  rawToken: string;
  meetingTitle: string;
  requestedBy: string;
  targetLabel: string;
  approveUrl: string;
  denyUrl: string;
}): Promise<string[]> {
  const { cfg, requestId, rawToken, meetingTitle, requestedBy, targetLabel, approveUrl, denyUrl } = params;
  const summary: string[] = [];
  const sid = (cfg.twilioAccountSid || "").trim();
  const authToken = resolveTwilioAuthToken(cfg);
  const toPhone = (cfg.ownerPhone || "").trim();

  if (!sid || !authToken || !toPhone) {
    return summary;
  }

  const authHeader = "Basic " + Buffer.from(`${sid}:${authToken}`).toString("base64");
  const relayBase = (cfg.cloudRelayBaseUrl || "https://digital-twin-suite.onrender.com").replace(/\/$/, "");

  // 1. Outbound Automated Voice Call (Press 1 to Approve, Press 2 to Deny)
  if (cfg.enableTwilioVoiceCall && cfg.twilioFromPhone) {
    try {
      const gatherUrl = `${relayBase}/api/atlas/screen-share/twilio-gather?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}`;
      const twiml = `<Response><Gather numDigits="1" timeout="18" action="${escapeXml(gatherUrl)}" method="POST"><Say voice="Polly.Matthew">Project Atlas urgent meeting alert for Deepak. ${escapeXml(requestedBy)} in the meeting ${escapeXml(meetingTitle)} has requested screen sharing of ${escapeXml(targetLabel)}. Press 1 to approve sharing this window now, or press 2 to deny.</Say></Gather><Say voice="Polly.Matthew">No keypad selection received. You may still approve within 3 minutes from your Outlook, WhatsApp, or SMS link.</Say></Response>`;

      const body = new URLSearchParams({
        To: toPhone,
        From: cfg.twilioFromPhone.trim(),
        Twiml: twiml,
      });

      const callRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
      if (callRes.ok) {
        summary.push(`twilio_call:${toPhone}`);
      } else {
        const errTxt = await callRes.text().catch(() => "");
        logger.warn({ status: callRes.status, errTxt: errTxt.slice(0, 180) }, "Twilio voice call warning");
      }
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Twilio voice call error");
    }
  }

  const msgBody = [
    `[Project Atlas Screen-Share Request]`,
    `Meeting: ${meetingTitle}`,
    `Requested by: ${requestedBy}`,
    `Window/File: ${targetLabel}`,
    `Expires in 3 mins.`,
    `APPROVE: ${approveUrl}`,
    `DENY: ${denyUrl}`,
  ].join("\n");

  // 2. Outbound SMS
  if (cfg.enableTwilioSms && cfg.twilioFromPhone) {
    try {
      const smsParams = new URLSearchParams({
        To: toPhone,
        From: cfg.twilioFromPhone.trim(),
        Body: msgBody,
      });
      const smsRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: smsParams.toString(),
      });
      if (smsRes.ok) summary.push(`twilio_sms:${toPhone}`);
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Twilio SMS error");
    }
  }

  // 3. Outbound WhatsApp Message
  if (cfg.enableTwilioWhatsapp && cfg.twilioWhatsappFrom) {
    try {
      const waTo = toPhone.startsWith("whatsapp:") ? toPhone : `whatsapp:${toPhone}`;
      const waFrom = cfg.twilioWhatsappFrom.startsWith("whatsapp:")
        ? cfg.twilioWhatsappFrom.trim()
        : `whatsapp:${cfg.twilioWhatsappFrom.trim()}`;
      const waParams = new URLSearchParams({
        To: waTo,
        From: waFrom,
        Body: msgBody,
      });
      const waRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: waParams.toString(),
      });
      if (waRes.ok) summary.push(`twilio_whatsapp:${waTo}`);
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Twilio WhatsApp error");
    }
  }

  return summary;
}

export function isMeetingAttendedByBot(botStatus?: string | null): boolean {
  return botStatus === "in_call" || botStatus === "scheduled";
}

export async function initiateScreenShareApprovalRequest(params: {
  workspaceId: string;
  liveMeetingId: string;
  requestedBy: string;
  requestText: string;
  skipExternalAlerts?: boolean;
}): Promise<{
  created: boolean;
  reason?: string;
  requestId?: string;
  rawToken?: string;
  targetLabel?: string;
  expiresAt?: string;
  alertSummary?: string[];
}> {
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, params.liveMeetingId),
        eq(atlasLiveMeetingsTable.workspaceId, params.workspaceId),
      ),
    )
    .limit(1);

  if (!meeting) {
    return { created: false, reason: "meeting_not_found" };
  }

  // Screen-sharing approval is strictly allowed ONLY when the meeting is attended by the AI Bot
  if (!isMeetingAttendedByBot(meeting.botStatus)) {
    return { created: false, reason: "bot_not_attending" };
  }

  // Respect Global Bot Setting (enableScreenShareApproval)
  const [prefRow] = await db
    .select()
    .from(atlasTwinPreferencesTable)
    .where(eq(atlasTwinPreferencesTable.workspaceId, params.workspaceId))
    .limit(1);
  const policy = normalizeMeetingPolicy(prefRow?.meetingInteractionPolicy);
  if (!policy.enableScreenShareApproval) {
    return { created: false, reason: "disabled_in_bot_settings" };
  }

  // Respect Per-Meeting Screen-Sharing Approval Option
  const cfg = meeting.screenShareConfig;
  if (!cfg || !cfg.enabled) {
    return { created: false, reason: "not_enabled_for_meeting" };
  }

  const targetCandidate = cfg.targetType === "file" ? cfg.filePath : cfg.windowTitleMatch;
  if (targetCandidate && BLOCKED_PRIVACY_TARGET_RE.test(targetCandidate)) {
    return { created: false, reason: "blocked_privacy_target" };
  }

  const targetLabel =
    (cfg.displayLabel && cfg.displayLabel.trim()) ||
    (targetCandidate && targetCandidate.trim()
      ? cfg.targetType === "file"
        ? path.basename(targetCandidate.trim())
        : targetCandidate.trim()
      : "Active Safe Project Window (Outlook & Atlas Excluded)");

  const now = new Date();
  const expiresAt = new Date(now.getTime() + SCREEN_SHARE_APPROVAL_TIMEOUT_MS);
  const requestId = `ssr_${crypto.randomUUID()}`;
  const rawToken = crypto.randomBytes(24).toString("base64url");
  const tokenHash = hashApprovalToken(rawToken);

  localActiveRequestTokens.set(requestId, rawToken);

  const alertCfg = readStoredAlertConfig();
  const relayBase = (alertCfg.cloudRelayBaseUrl || "https://digital-twin-suite.onrender.com").replace(/\/$/, "");
  const localPort = process.env.PORT || "48715";
  const localBase = `http://127.0.0.1:${localPort}`;

  // Store in local relay table as well so local 1-click links work offline immediately
  await db
    .insert(atlasScreenShareRelaysTable)
    .values({
      requestId,
      workspaceId: params.workspaceId,
      liveMeetingId: params.liveMeetingId,
      meetingTitle: meeting.meetingTitle,
      requestedBy: params.requestedBy,
      targetLabel,
      tokenHash,
      status: "pending_approval",
      expiresAt,
    })
    .onConflictDoNothing();

  const alertSummary: string[] = [];

  if (!params.skipExternalAlerts) {
    // 1. Register pending approval token on Cloud Relay so Deepak can tap Approve on his phone over 4G/5G!
    let cloudRegistered = false;
    try {
      const regRes = await fetch(`${relayBase}/api/atlas/screen-share/relay/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId,
          workspaceId: params.workspaceId,
          liveMeetingId: params.liveMeetingId,
          meetingTitle: meeting.meetingTitle,
          requestedBy: params.requestedBy,
          targetLabel,
          tokenHash,
          expiresAt: expiresAt.toISOString(),
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (regRes.ok) {
        cloudRegistered = true;
        alertSummary.push("cloud_relay_armed");
      }
    } catch {
      // Offline / local-only fallback
    }

    const primaryBase = cloudRegistered ? relayBase : localBase;
    const approveUrl = `${primaryBase}/api/atlas/screen-share/respond?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}&decision=approved`;
    const denyUrl = `${primaryBase}/api/atlas/screen-share/respond?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}&decision=denied`;
    const stopUrl = `${primaryBase}/api/atlas/screen-share/respond?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}&decision=stop`;
    const localApproveUrl = `${localBase}/api/atlas/screen-share/respond?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}&decision=approved`;

    if (alertCfg.enableWorkstationChime !== false) {
      triggerWorkstationAudibleAlert(meeting.meetingTitle, params.requestedBy, targetLabel);
      alertSummary.push("workstation_chime");
    }

    // 2. High-Importance Outlook Mobile Email (1-Click Approve / Deny / Stop Buttons)
    if (alertCfg.enableEmailAlert !== false) {
      const toEmail = (alertCfg.ownerEmail || "deepak.paranjape@kentplc.com").trim();
      const subject = `[URGENT APPROVAL] Screen-Share Request in "${meeting.meetingTitle}" (${targetLabel})`;
      const bodyText = [
        `Participant "${params.requestedBy}" requested screen sharing in "${meeting.meetingTitle}":`,
        `"${params.requestText}"`,
        ``,
        `Pre-Selected Window / File ONLY (Full Desktop & Outlook Blocked): ${targetLabel}`,
        `Expires in 3 minutes (${expiresAt.toLocaleTimeString()}).`,
        ``,
        `APPROVE SCREEN SHARE: ${approveUrl}`,
        `DENY REQUEST: ${denyUrl}`,
        `STOP SHARING ANYTIME: ${stopUrl}`,
      ].join("\n");

      const bodyHtml = `
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;border:2px solid #c65131;border-radius:10px;padding:20px;background:#fffdf9;color:#1f2937">
  <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;color:#c65131;text-transform:uppercase">Project Atlas • Live Meeting Screen-Share Authorization</div>
  <h2 style="margin:8px 0 12px;font-size:19px;color:#111827">Approve Screen Sharing in "${escapeHtml(meeting.meetingTitle)}"?</h2>
  <p style="margin:0 0 10px;font-size:14px;line-height:1.5">
    <strong>${escapeHtml(params.requestedBy)}</strong> asked in the meeting:<br/>
    <span style="color:#4b5563;font-style:italic">"${escapeHtml(params.requestText)}"</span>
  </p>
  <div style="background:#f4f1eb;border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:13px">
    <strong>Restricted Window / File to Share:</strong> ${escapeHtml(targetLabel)}<br/>
    <span style="color:#166534;font-size:12px">🔒 Privacy Guard Active: Only this specific window will be shared (Full Desktop &amp; Outlook are never exposed).</span><br/>
    <span style="color:#6b7280;font-size:12px">⏱ Request expires in 3 minutes (${escapeHtml(expiresAt.toLocaleTimeString())}).</span>
  </div>
  <div style="margin:18px 0">
    <a href="${escapeHtml(approveUrl)}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:7px;margin-right:10px;font-size:14px">✅ APPROVE &amp; SHARE WINDOW</a>
    <a href="${escapeHtml(denyUrl)}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:7px;font-size:14px">❌ DENY</a>
  </div>
  <p style="margin:14px 0 0;font-size:12px;color:#6b7280">
    Want to stop sharing later from your phone? Tap <a href="${escapeHtml(stopUrl)}" style="color:#c65131;font-weight:600">⏹ Stop Screen Sharing</a> anytime, or approve locally on your workstation: <a href="${escapeHtml(localApproveUrl)}">Workstation Direct Link</a>.
  </p>
</div>`;

      // Fire asynchronously so the live meeting voice/chat acknowledgement doesn't wait 5s on Outlook COM!
      void (async () => {
        try {
          let sent = false;
          if (process.platform === "win32") {
            const olRes = await sendOutlookDesktopEmail({
              toEmail,
              subject,
              bodyText,
              bodyHtml,
              accountEmail: toEmail,
              highImportance: true,
            });
            sent = olRes.success;
          }
          if (!sent) {
            await sendOutlookEmailViaGraph(params.workspaceId, {
              toEmail,
              subject,
              bodyHtml,
              bodyText,
            }).catch(() => {});
          }
        } catch (e: any) {
          logger.warn({ err: e?.message }, "Screen-share email alert dispatch warning");
        }
      })();
      alertSummary.push(`outlook_email:${toEmail}`);

      // 3. Fire Twilio Voice Call + SMS + WhatsApp in parallel background
      void dispatchTwilioAlerts({
        cfg: alertCfg,
        requestId,
        rawToken,
        meetingTitle: meeting.meetingTitle,
        requestedBy: params.requestedBy,
        targetLabel,
        approveUrl,
        denyUrl,
      }).catch(() => {});
      if (alertCfg.enableTwilioVoiceCall && alertCfg.twilioAccountSid && alertCfg.ownerPhone) {
        alertSummary.push(`twilio_voice_call:${alertCfg.ownerPhone}`);
      }
      if (alertCfg.enableTwilioSms && alertCfg.twilioAccountSid && alertCfg.ownerPhone) {
        alertSummary.push(`twilio_sms:${alertCfg.ownerPhone}`);
      }
      if (alertCfg.enableTwilioWhatsapp && alertCfg.twilioAccountSid && alertCfg.ownerPhone) {
        alertSummary.push(`twilio_whatsapp:${alertCfg.ownerPhone}`);
      }
    }
  }

  const nextState: MeetingScreenShareState = {
    requestId,
    status: "pending_approval",
    requestedBy: params.requestedBy,
    requestText: params.requestText.slice(0, 300),
    requestedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    respondedAt: null,
    respondedVia: null,
    announcedDecision: false,
    targetLabel,
    approvalTokenHash: tokenHash,
    alertDeliverySummary: alertSummary,
    lastError: null,
  };

  await db
    .update(atlasLiveMeetingsTable)
    .set({ screenShareState: nextState })
    .where(and(eq(atlasLiveMeetingsTable.id, params.liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, params.workspaceId)));

  return {
    created: true,
    requestId,
    rawToken,
    targetLabel,
    expiresAt: expiresAt.toISOString(),
    alertSummary,
  };
}

export async function recordScreenShareDecisionByToken(params: {
  requestId: string;
  rawToken: string;
  decision: "approved" | "denied" | "stop";
  via: string;
}): Promise<{
  ok: boolean;
  status?: string;
  meetingTitle?: string;
  targetLabel?: string;
  error?: string;
}> {
  const tokenHash = hashApprovalToken(params.rawToken);
  const [relay] = await db
    .select()
    .from(atlasScreenShareRelaysTable)
    .where(eq(atlasScreenShareRelaysTable.requestId, params.requestId))
    .limit(1);

  if (!relay || relay.tokenHash !== tokenHash) {
    return { ok: false, error: "Invalid or unknown screen-share approval token." };
  }

  const now = new Date();
  if (params.decision !== "stop" && now.getTime() > new Date(relay.expiresAt).getTime() && relay.status === "pending_approval") {
    await db
      .update(atlasScreenShareRelaysTable)
      .set({ status: "expired", respondedAt: now, respondedVia: "timeout" })
      .where(eq(atlasScreenShareRelaysTable.requestId, params.requestId));
    return {
      ok: false,
      status: "expired",
      meetingTitle: relay.meetingTitle,
      targetLabel: relay.targetLabel,
      error: "This 3-minute screen-share approval window has expired.",
    };
  }

  const nextStatus: MeetingScreenShareState["status"] =
    params.decision === "stop"
      ? "stop_requested"
      : params.decision === "approved"
        ? "approved"
        : "denied";

  await db
    .update(atlasScreenShareRelaysTable)
    .set({
      status: nextStatus,
      respondedVia: params.via,
      respondedAt: now,
    })
    .where(eq(atlasScreenShareRelaysTable.requestId, params.requestId));

  // If the meeting row lives on this same DB instance, verify Bot attendance and update it immediately
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(eq(atlasLiveMeetingsTable.id, relay.liveMeetingId))
    .limit(1);

  if (meeting && params.decision === "approved" && !isMeetingAttendedByBot(meeting.botStatus)) {
    return {
      ok: false,
      error: "Screen-sharing approval is only allowed when the meeting is attended by the AI Bot.",
    };
  }

  if (meeting && meeting.screenShareState?.requestId === params.requestId) {
    const updatedState: MeetingScreenShareState = {
      ...meeting.screenShareState,
      status: nextStatus,
      respondedAt: now.toISOString(),
      respondedVia: params.via,
      announcedDecision: false,
    };
    await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareState: updatedState })
      .where(eq(atlasLiveMeetingsTable.id, meeting.id));
  }

  return {
    ok: true,
    status: nextStatus,
    meetingTitle: relay.meetingTitle,
    targetLabel: relay.targetLabel,
  };
}

export async function recordAuthenticatedScreenShareDecision(params: {
  workspaceId: string;
  liveMeetingId: string;
  decision: "approved" | "denied" | "stop";
  via?: string;
}): Promise<{ ok: boolean; state?: MeetingScreenShareState; error?: string }> {
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(
      and(
        eq(atlasLiveMeetingsTable.id, params.liveMeetingId),
        eq(atlasLiveMeetingsTable.workspaceId, params.workspaceId),
      ),
    )
    .limit(1);

  if (!meeting) return { ok: false, error: "Meeting not found." };
  if (params.decision === "approved" && !isMeetingAttendedByBot(meeting.botStatus)) {
    return {
      ok: false,
      error: "Screen-sharing approval is only allowed when the meeting is attended by the AI Bot.",
    };
  }
  const cur = meeting.screenShareState;
  const nowIso = new Date().toISOString();

  if (params.decision !== "stop" && (!cur || cur.status !== "pending_approval")) {
    return { ok: false, error: "No pending screen-share request to approve or deny." };
  }

  if (
    params.decision === "approved" &&
    cur?.expiresAt &&
    Date.now() > new Date(cur.expiresAt).getTime()
  ) {
    const expiredState: MeetingScreenShareState = {
      ...cur,
      status: "expired",
      respondedAt: nowIso,
      respondedVia: "timeout",
    };
    await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareState: expiredState })
      .where(eq(atlasLiveMeetingsTable.id, meeting.id));
    return { ok: false, state: expiredState, error: "The 3-minute approval window already expired." };
  }

  const nextStatus: MeetingScreenShareState["status"] =
    params.decision === "stop"
      ? "stop_requested"
      : params.decision === "approved"
        ? "approved"
        : "denied";

  const nextState: MeetingScreenShareState = {
    ...(cur || { requestId: `ssr_manual_${Date.now()}` }),
    status: nextStatus,
    respondedAt: nowIso,
    respondedVia: params.via || "ui",
    announcedDecision: false,
  };

  await db
    .update(atlasLiveMeetingsTable)
    .set({ screenShareState: nextState })
    .where(eq(atlasLiveMeetingsTable.id, meeting.id));

  if (cur?.requestId) {
    await db
      .update(atlasScreenShareRelaysTable)
      .set({ status: nextStatus, respondedAt: new Date(), respondedVia: params.via || "ui" })
      .where(eq(atlasScreenShareRelaysTable.requestId, cur.requestId))
      .catch(() => {});
  }

  return { ok: true, state: nextState };
}

export async function getCompanionScreenSharePollState(workspaceId: string, liveMeetingId: string) {
  const [meeting] = await db
    .select()
    .from(atlasLiveMeetingsTable)
    .where(and(eq(atlasLiveMeetingsTable.id, liveMeetingId), eq(atlasLiveMeetingsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!meeting) return { found: false, config: null, state: null };

  let state = meeting.screenShareState || null;

  // Poll Cloud Relay if request is pending_approval or active_sharing (catches mobile Approve / Deny / Stop taps over 4G/5G!)
  if (
    state?.requestId &&
    (state.status === "pending_approval" || state.status === "approved" || state.status === "active_sharing")
  ) {
    const rawToken = localActiveRequestTokens.get(state.requestId);
    if (rawToken) {
      const alertCfg = readStoredAlertConfig();
      const relayBase = (alertCfg.cloudRelayBaseUrl || "https://digital-twin-suite.onrender.com").replace(/\/$/, "");
      try {
        const pollRes = await fetch(
          `${relayBase}/api/atlas/screen-share/relay/poll?requestId=${encodeURIComponent(state.requestId)}&token=${encodeURIComponent(rawToken)}`,
          { signal: AbortSignal.timeout(2200) },
        );
        if (pollRes.ok) {
          const remote = (await pollRes.json()) as { status?: string; respondedVia?: string };
          if (
            remote?.status &&
            ((state.status === "pending_approval" && (remote.status === "approved" || remote.status === "denied")) ||
              ((state.status === "approved" || state.status === "active_sharing") && remote.status === "stop_requested"))
          ) {
            state = {
              ...state,
              status: remote.status as MeetingScreenShareState["status"],
              respondedAt: new Date().toISOString(),
              respondedVia: remote.respondedVia || "mobile_relay",
              announcedDecision: false,
            };
            await db
              .update(atlasLiveMeetingsTable)
              .set({ screenShareState: state })
              .where(eq(atlasLiveMeetingsTable.id, meeting.id));
          }
        }
      } catch {
        // Offline / local fallback
      }
    }
  }

  // Enforce 3-minute timeout automatically if pending_approval expired
  if (state?.status === "pending_approval" && state.expiresAt && Date.now() > new Date(state.expiresAt).getTime()) {
    state = {
      ...state,
      status: "expired",
      respondedAt: new Date().toISOString(),
      respondedVia: "timeout",
      announcedDecision: false,
    };
    await db
      .update(atlasLiveMeetingsTable)
      .set({ screenShareState: state })
      .where(eq(atlasLiveMeetingsTable.id, meeting.id));
  }

  return {
    found: true,
    config: meeting.screenShareConfig || null,
    state,
  };
}

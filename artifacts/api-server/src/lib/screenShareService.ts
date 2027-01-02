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
import { getDelegatedTeamsToken, getWorkspaceValidGraphToken, sendOutlookEmailViaGraph } from "./integrations/msGraph.js";
import { logger } from "./logger.js";

const PRIMARY_DEFAULT_WORKSPACE_ID = "1a39970a-abf0-48c3-8b89-08b669e80bbe";

export const SCREEN_SHARE_APPROVAL_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

const BLOCKED_PRIVACY_TARGET_RE =
  /\b(outlook|inbox\s*-|mail\s*-|project\s*atlas|1password|bitwarden|keepass|credential|authenticator)\b/i;

export interface StoredScreenShareAlertConfig {
  ownerEmail: string;
  ownerPhone: string;
  enableEmailAlert: boolean;
  enableTeamsAlert: boolean;
  teamsWebhookUrl?: string;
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
  enableTeamsAlert: boolean;
  teamsWebhookUrl: string;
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

function normalizeE164Phone(raw?: string | null): string {
  const s = String(raw || "").trim().replace(/^whatsapp:/i, "").trim();
  if (!s) return "";
  const digitsAndPlus = s.replace(/[\s\-().]/g, "");
  if (!digitsAndPlus) return "";
  if (digitsAndPlus.startsWith("+")) return digitsAndPlus;
  // Auto-normalize 10-digit Indian mobile numbers if entered without +91
  if (/^[6-9]\d{9}$/.test(digitsAndPlus)) return `+91${digitsAndPlus}`;
  if (/^91[6-9]\d{9}$/.test(digitsAndPlus)) return `+${digitsAndPlus}`;
  return `+${digitsAndPlus}`;
}

function formatFriendlyTwilioError(channel: string, code: number | string | undefined, rawMessage: string, fromVal: string): string {
  const numCode = Number(code);
  if (numCode === 21212 || numCode === 21659 || numCode === 21606) {
    return `${channel}: Twilio From number (${fromVal}) is not an active voice/SMS number on your Twilio account (Error ${numCode}). In Twilio Console → Phone Numbers → Manage → Active numbers, claim/verify an active Trial Phone Number and paste it into "Twilio Caller / SMS Number".`;
  }
  if (numCode === 63007) {
    return `${channel}: WhatsApp Sender (${fromVal}) is not a valid Twilio WhatsApp channel (Error 63007). Set "Twilio WhatsApp Sender" to whatsapp:+14155238886 and send your Twilio WhatsApp Sandbox "join <code>" message to +1 415 523 8886 on WhatsApp.`;
  }
  if (numCode === 21215) {
    return `${channel}: Outbound calling to this country is disabled on your Twilio account (Error 21215). Enable India (+91) in Twilio Console → Voice → Settings → Geo Permissions.`;
  }
  if (numCode === 21608 || numCode === 21219) {
    return `${channel}: Trial account requires verifying recipient phone number in Twilio Console → Phone Numbers → Verified Caller IDs (Error ${numCode}).`;
  }
  if (numCode === 20003) {
    return `${channel}: Twilio authentication failed (Error 20003). Check your Twilio Account SID and re-save your current Auth Token from Twilio Console.`;
  }
  return `${channel}: Twilio error${numCode ? ` ${numCode}` : ""} — ${rawMessage || "Request rejected by Twilio"}`;
}

// Ephemeral in-memory map of requestId -> rawToken on the originating workstation so it can poll the Cloud Relay
const localActiveRequestTokens = new Map<string, string>();

export function getScreenShareAlertConfigPath(workspaceId?: string): string {
  const suffix =
    workspaceId && workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID && workspaceId !== "default"
      ? `.${workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`
      : "";
  const fileName = `screen-share-alerts${suffix}.json`;

  if (process.env.ATLAS_SCREEN_SHARE_CONFIG_PATH) {
    if (!suffix) return process.env.ATLAS_SCREEN_SHARE_CONFIG_PATH;
    const customDir = path.dirname(process.env.ATLAS_SCREEN_SHARE_CONFIG_PATH);
    return path.join(customDir, fileName);
  }
  if (process.env.ATLAS_LOCAL_DB_DIR && process.env.ATLAS_LOCAL_DB_DIR !== "memory://") {
    return path.join(path.dirname(process.env.ATLAS_LOCAL_DB_DIR), fileName);
  }
  const baseDir =
    process.env.APPDATA ||
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), ".project-atlas");
  return path.join(baseDir, "@workspace", "atlas-desktop", fileName);
}

function readStoredAlertConfig(workspaceId?: string, defaultOwnerEmail?: string): StoredScreenShareAlertConfig {
  const fallbackEmail = (defaultOwnerEmail || "deepak.paranjape@kentplc.com").trim();
  const defaults: StoredScreenShareAlertConfig = {
    ownerEmail: fallbackEmail,
    ownerPhone: process.env.TWILIO_OWNER_PHONE || "",
    enableEmailAlert: true,
    enableTeamsAlert: true,
    teamsWebhookUrl: process.env.TEAMS_WEBHOOK_URL || "",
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
    const p = getScreenShareAlertConfigPath(workspaceId);
    if (!fs.existsSync(p)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<StoredScreenShareAlertConfig>;
    return {
      ...defaults,
      ...parsed,
      enableTeamsAlert: parsed.enableTeamsAlert !== undefined ? Boolean(parsed.enableTeamsAlert) : true,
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

export function getSafeScreenShareAlertConfig(workspaceId?: string, defaultOwnerEmail?: string): SafeScreenShareAlertConfig {
  const cfg = readStoredAlertConfig(workspaceId, defaultOwnerEmail);
  const tok = resolveTwilioAuthToken(cfg);
  return {
    ownerEmail: cfg.ownerEmail || defaultOwnerEmail || "deepak.paranjape@kentplc.com",
    ownerPhone: cfg.ownerPhone || "",
    enableEmailAlert: cfg.enableEmailAlert !== false,
    enableTeamsAlert: cfg.enableTeamsAlert !== false,
    teamsWebhookUrl: cfg.teamsWebhookUrl || "",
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
    configPath: getScreenShareAlertConfigPath(workspaceId),
  };
}

export function saveScreenShareAlertConfig(
  patch: Record<string, any>,
  workspaceId?: string,
  defaultOwnerEmail?: string,
): SafeScreenShareAlertConfig {
  const existing = readStoredAlertConfig(workspaceId, defaultOwnerEmail);
  const rawWaFrom =
    typeof patch.twilioWhatsappFrom === "string" && patch.twilioWhatsappFrom.trim()
      ? patch.twilioWhatsappFrom.trim()
      : existing.twilioWhatsappFrom || "whatsapp:+14155238886";
  const normalizedWaFrom = rawWaFrom.toLowerCase().startsWith("whatsapp:")
    ? `whatsapp:${normalizeE164Phone(rawWaFrom)}`
    : `whatsapp:${normalizeE164Phone(rawWaFrom)}`;

  const next: StoredScreenShareAlertConfig = {
    ...existing,
    ownerEmail:
      typeof patch.ownerEmail === "string" && patch.ownerEmail.trim()
        ? patch.ownerEmail.trim()
        : existing.ownerEmail,
    ownerPhone:
      typeof patch.ownerPhone === "string"
        ? normalizeE164Phone(patch.ownerPhone)
        : normalizeE164Phone(existing.ownerPhone),
    enableEmailAlert:
      patch.enableEmailAlert !== undefined ? Boolean(patch.enableEmailAlert) : existing.enableEmailAlert,
    enableTeamsAlert:
      patch.enableTeamsAlert !== undefined ? Boolean(patch.enableTeamsAlert) : existing.enableTeamsAlert !== false,
    teamsWebhookUrl:
      typeof patch.teamsWebhookUrl === "string" ? patch.teamsWebhookUrl.trim() : existing.teamsWebhookUrl || "",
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
      typeof patch.twilioFromPhone === "string"
        ? normalizeE164Phone(patch.twilioFromPhone)
        : normalizeE164Phone(existing.twilioFromPhone),
    twilioWhatsappFrom: normalizedWaFrom || "whatsapp:+14155238886",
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

  const filePath = getScreenShareAlertConfigPath(workspaceId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");
  return getSafeScreenShareAlertConfig(workspaceId, defaultOwnerEmail);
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

/**
 * Sends an immediate Microsoft Teams approval message to the Bot User (ownerEmail) via:
 * 1) Teams Incoming Webhook / Power Automate Workflow URL (if configured),
 * 2) Microsoft Graph 1:1 self-chat API (if OAuth/Graph token is connected), or
 * 3) Native Windows Desktop ms-teams.exe private Self-Chat ("<Owner> (You)") deep-link UIA automation
 *    (strictly targeting the Main Teams Hub Window and NEVER the active Meeting Call Window).
 */
async function dispatchTeamsScreenShareAlert(params: {
  workspaceId: string;
  ownerEmail: string;
  ownerFirstName: string;
  webhookUrl?: string;
  meetingTitle: string;
  requestedBy: string;
  requestText: string;
  targetLabel: string;
  approveUrl: string;
  denyUrl: string;
  stopUrl: string;
}): Promise<{ delivered: boolean; channelTag?: string; error?: string }> {
  const {
    workspaceId,
    ownerEmail,
    ownerFirstName,
    webhookUrl,
    meetingTitle,
    requestedBy,
    requestText,
    targetLabel,
    approveUrl,
    denyUrl,
    stopUrl,
  } = params;

  const plainMessage = [
    `🔔 [Project Atlas Screen-Share Approval — ${meetingTitle}]`,
    `${requestedBy} asked: "${requestText}"`,
    `Window/File to share (Full Desktop & Outlook blocked): ${targetLabel}`,
    `✅ APPROVE (3-min window): ${approveUrl}`,
    `❌ DENY: ${denyUrl}`,
    `⏹ STOP SHARING: ${stopUrl}`,
    `(You can also reply "APPROVE SCREEN" or "DENY SCREEN" in Teams.)`,
  ].join("  |  ");

  // 1. Teams Webhook / Power Automate Workflow URL
  const cleanWebhook = (webhookUrl || process.env.TEAMS_WEBHOOK_URL || "").trim();
  if (cleanWebhook) {
    try {
      const cardPayload = {
        type: "message",
        text: plainMessage,
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {
              $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
              type: "AdaptiveCard",
              version: "1.4",
              body: [
                {
                  type: "TextBlock",
                  text: `🖥 Screen-Share Approval Requested — ${meetingTitle}`,
                  weight: "Bolder",
                  size: "Medium",
                },
                {
                  type: "TextBlock",
                  text: `**${requestedBy}** asked: *"${requestText}"*`,
                  wrap: true,
                },
                {
                  type: "TextBlock",
                  text: `**Target Window/File:** ${targetLabel} (Expires in 3 mins)`,
                  wrap: true,
                },
              ],
              actions: [
                { type: "Action.OpenUrl", title: "✅ APPROVE & SHARE", url: approveUrl },
                { type: "Action.OpenUrl", title: "❌ DENY", url: denyUrl },
                { type: "Action.OpenUrl", title: "⏹ STOP SHARING", url: stopUrl },
              ],
            },
          },
        ],
      };
      const whRes = await fetch(cleanWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cardPayload),
        signal: AbortSignal.timeout(6000),
      });
      if (whRes.ok) {
        return { delivered: true, channelTag: `teams_webhook:${ownerEmail}` };
      }
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Teams webhook screen-share alert warning");
    }
  }

  // 2. Microsoft Graph API Direct 1:1 Self-Chat
  try {
    const wsGraph = await getWorkspaceValidGraphToken(workspaceId);
    const graphToken = wsGraph.accessToken || (await getDelegatedTeamsToken());
    if (graphToken) {
      const meRes = await fetch("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${graphToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as { id?: string };
        if (me?.id) {
          // Find or send to user's self/1:1 chat in Teams
          const chatsRes = await fetch("https://graph.microsoft.com/v1.0/me/chats?$top=15", {
            headers: { Authorization: `Bearer ${graphToken}` },
            signal: AbortSignal.timeout(5000),
          });
          if (chatsRes.ok) {
            const chatsData = (await chatsRes.json()) as { value?: Array<{ id: string; chatType?: string }> };
            const selfOrFirst =
              (chatsData.value || []).find((c) => c.chatType === "oneOnOne") || (chatsData.value || [])[0];
            if (selfOrFirst?.id) {
              const htmlMsg = `<div><b>🖥 Project Atlas Screen-Share Approval (${escapeHtml(meetingTitle)})</b><br/><b>${escapeHtml(requestedBy)}</b> asked: <i>"${escapeHtml(requestText)}"</i><br/>Target Window/File: <b>${escapeHtml(targetLabel)}</b><br/><a href="${escapeHtml(approveUrl)}">✅ APPROVE &amp; SHARE WINDOW</a> &nbsp;|&nbsp; <a href="${escapeHtml(denyUrl)}">❌ DENY</a> &nbsp;|&nbsp; <a href="${escapeHtml(stopUrl)}">⏹ STOP SHARING</a></div>`;
              const postRes = await fetch(
                `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(selfOrFirst.id)}/messages`,
                {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${graphToken}`,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({ body: { contentType: "html", content: htmlMsg } }),
                  signal: AbortSignal.timeout(5000),
                },
              );
              if (postRes.ok) {
                return { delivered: true, channelTag: `teams_graph_dm:${ownerEmail}` };
              }
            }
          }
        }
      }
    }
  } catch (err: any) {
    logger.debug({ err: err?.message }, "Teams Graph DM fallback to native desktop");
  }

  // 3. Native Windows Workstation ms-teams.exe Private Self-Chat ("<Owner> (You)") via msteams: deep-link + WebView2 UIA Wake/Click/Send
  if (process.platform === "win32" && process.env.NODE_ENV !== "test" && process.env.ATLAS_SKIP_CHIME !== "1") {
    const ps = String.raw`
$ErrorActionPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ownerEmail = $env:ATLAS_TEAMS_OWNER_EMAIL
$ownerFirst = $env:ATLAS_TEAMS_OWNER_FIRST
$msgText    = $env:ATLAS_TEAMS_ALERT_MSG

$teamsAllProcs = @(Get-Process -Name "ms-teams","Teams" -ErrorAction SilentlyContinue)
if ($teamsAllProcs.Count -eq 0) {
  Write-Output '{"sent":false,"reason":"Microsoft Teams desktop app is not running on this workstation."}'
  exit 0
}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AtlasTeamsSelfDmWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, uint dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr dpiContext);

  public static void WakeAllChildren(IntPtr parent) {
    UIntPtr res;
    SendMessageTimeout(parent, 0x003D, UIntPtr.Zero, (IntPtr)(-4), 2, 200, out res);
    EnumChildWindows(parent, (child, lp) => {
      UIntPtr r2;
      SendMessageTimeout(child, 0x003D, UIntPtr.Zero, (IntPtr)(-4), 2, 120, out r2);
      return true;
    }, IntPtr.Zero);
  }
}
"@
try { [AtlasTeamsSelfDmWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { }

function Click-UiaCenter($el) {
  try {
    $rect = $el.Current.BoundingRectangle
    if (-not $rect.IsEmpty -and $rect.Width -gt 4 -and $rect.Height -gt 4) {
      $cx = [int]($rect.Left + ($rect.Width / 2))
      $cy = [int]($rect.Top + ($rect.Height / 2))
      [AtlasTeamsSelfDmWin32]::SetCursorPos($cx, $cy) | Out-Null
      Start-Sleep -Milliseconds 90
      [AtlasTeamsSelfDmWin32]::mouse_event(0x0002, 0, 0, 0, 0)
      Start-Sleep -Milliseconds 45
      [AtlasTeamsSelfDmWin32]::mouse_event(0x0004, 0, 0, 0, 0)
      return $true
    }
  } catch { }
  try { $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); return $true } catch { }
  return $false
}

$prevHwnd = [AtlasTeamsSelfDmWin32]::GetForegroundWindow()

# Trigger Microsoft Teams official self-chat deep-link WITH &message= prefill!
# Microsoft's deep-link router opens "<Owner> (You)" in the Main Teams Hub Window and pre-populates the CKEditor compose box automatically.
$deepLinkUri = "msteams:/l/chat/0/0?users=$([uri]::EscapeDataString($ownerEmail))&message=$([uri]::EscapeDataString($msgText))"
Start-Process $deepLinkUri | Out-Null
Start-Sleep -Milliseconds 2000

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$editCond = New-Object System.Windows.Automation.OrCondition(
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document))
)

$hubWin = $null
$hwnd = [IntPtr]::Zero
$composeBox = $null
$readySendBtn = $null

# Poll up to 16 attempts (~7.5s) while waking child WebView2 HWNDs via WM_GETOBJECT (0x003D) until Send button or CKEditor compose box is ready!
for ($attempt = 0; $attempt -lt 16; $attempt++) {
  $teamsPids = @(Get-Process -Name "ms-teams","Teams" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  $allWins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)

  foreach ($w in $allWins) {
    $wn = ""; $wpid = 0; $wh = [IntPtr]::Zero
    try {
      $wpid = [int]$w.Current.ProcessId
      if ($teamsPids -notcontains $wpid) { continue }
      $wn = [string]$w.Current.Name
      $wh = [IntPtr]$w.Current.NativeWindowHandle
    } catch { continue }

    if ($wh -eq [IntPtr]::Zero) { continue }
    if ([AtlasTeamsSelfDmWin32]::IsIconic($wh)) {
      [AtlasTeamsSelfDmWin32]::ShowWindow($wh, 9) | Out-Null
    }
    # CRITICAL FOR NEW TEAMS V2: Force child msedgewebview2 HWNDs to expose their UIA tree!
    [AtlasTeamsSelfDmWin32]::WakeAllChildren($wh)

    # Strictly skip any active Meeting Call Window (which has a Leave / Hang up toolbar button) unless title explicitly says Chat | Microsoft Teams
    $btns = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    $hasLeaveCallBtn = $false
    foreach ($b in $btns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -match "hangup|leave" -or $bn -match "^(Leave|Hang up)(\s|$|\()") {
        $hasLeaveCallBtn = $true
        break
      }
    }
    if (-not $hasLeaveCallBtn -or $wn -match "^Chat\s*\|") {
      $hubWin = $w
      $hwnd = $wh
      if ($wn -match "^Chat\s*\|" -or $wn -match "\(You\)") { break }
    }
  }

  if ($hubWin -and $hwnd -ne [IntPtr]::Zero) {
    [AtlasTeamsSelfDmWin32]::ShowWindow($hwnd, 9) | Out-Null
    [AtlasTeamsSelfDmWin32]::SetForegroundWindow($hwnd) | Out-Null
    [AtlasTeamsSelfDmWin32]::WakeAllChildren($hwnd)
    Start-Sleep -Milliseconds 300

    $winRect = $hubWin.Current.BoundingRectangle
    $minComposerY = if (-not $winRect.IsEmpty -and $winRect.Height -gt 200) { $winRect.Top + ($winRect.Height * 0.35) } else { 0 }

    # Check if &message= deep-link already pre-populated CKEditor and enabled the Send button!
    $curBtns = $hubWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($sb in $curBtns) {
      $sbn = ""; $sba = ""; $sbe = $false
      try {
        $sbn = [string]$sb.Current.Name
        $sba = [string]$sb.Current.AutomationId
        $sbe = [bool]$sb.Current.IsEnabled
      } catch { continue }
      if ($sbe -and ($sba -match "(?i)(send-message|sendMessage)" -or $sbn -match "^Send(\s|$|\()")) {
        $sr = $sb.Current.BoundingRectangle
        if (-not $sr.IsEmpty -and $sr.Top -ge $minComposerY) {
          $readySendBtn = $sb
          break
        }
      }
    }

    # Locate the bottom-most message compose box (strictly excluding Search, Filter, and To: recipient boxes!)
    $bestTop = -1
    $edits = $hubWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
    foreach ($ed in $edits) {
      $en = ""; $ea = ""; $ec = ""
      try {
        $en = [string]$ed.Current.Name
        $ea = [string]$ed.Current.AutomationId
        $ec = [string]$ed.Current.ClassName
      } catch { continue }
      if ($en -match "(?i)(^Search|Filter|^To\b|recipient|people|find)" -or $ea -match "(?i)(search|filter|people-picker|recipient)") { continue }
      if (
        $en -match "(?i)(Type a message|Type a new message|compose|reply)" -or
        $ea -match "(?i)(^new-message-|new-message|ckeditor|compose)" -or
        $ec -match "(?i)(ck-editor|ckeditor)"
      ) {
        $r = $ed.Current.BoundingRectangle
        if (-not $r.IsEmpty -and $r.Width -gt 40 -and $r.Height -gt 12 -and $r.Top -ge $minComposerY) {
          if ($r.Top -gt $bestTop) {
            $bestTop = $r.Top
            $composeBox = $ed
          }
        }
      }
    }

    if ($readySendBtn -or ($composeBox -and $attempt -ge 2)) { break }
  }

  Start-Sleep -Milliseconds 450
}

if (-not $hubWin) {
  Write-Output '{"sent":false,"reason":"Main Teams Chat Hub window not found (call window safely skipped)."}'
  exit 0
}

if ($readySendBtn) {
  # Stage A: &message= already pre-filled the compose box and enabled the Send button — click Send directly!
  Click-UiaCenter $readySendBtn | Out-Null
  Start-Sleep -Milliseconds 350
} elseif ($composeBox) {
  # Stage B: Fallback — click inside CKEditor compose box, check if Send became enabled, otherwise paste & send!
  try { $composeBox.SetFocus() } catch { }
  Click-UiaCenter $composeBox | Out-Null
  Start-Sleep -Milliseconds 320

  [AtlasTeamsSelfDmWin32]::WakeAllChildren($hwnd)
  $alreadyPrefilledBtn = $null
  $chkBtns = $hubWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
  foreach ($sb in $chkBtns) {
    $sbn = ""; $sba = ""; $sbe = $false
    try { $sbn = [string]$sb.Current.Name; $sba = [string]$sb.Current.AutomationId; $sbe = [bool]$sb.Current.IsEnabled } catch { continue }
    if ($sbe -and ($sba -match "(?i)(send-message|sendMessage)" -or $sbn -match "^Send(\s|$|\()")) {
      $alreadyPrefilledBtn = $sb
      break
    }
  }

  if ($alreadyPrefilledBtn) {
    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
    Start-Sleep -Milliseconds 250
    Click-UiaCenter $alreadyPrefilledBtn | Out-Null
  } else {
    $savedClip = $null
    try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $savedClip = [System.Windows.Forms.Clipboard]::GetText() } } catch { }
    try {
      [System.Windows.Forms.Clipboard]::SetText($msgText)
    } catch {
      Set-Clipboard -Value $msgText
    }
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.SendKeys]::SendWait("^v")
    Start-Sleep -Milliseconds 350
    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
    Start-Sleep -Milliseconds 280

    [AtlasTeamsSelfDmWin32]::WakeAllChildren($hwnd)
    $postBtns = $hubWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($sb in $postBtns) {
      $sbn = ""; $sba = ""; $sbe = $false
      try { $sbn = [string]$sb.Current.Name; $sba = [string]$sb.Current.AutomationId; $sbe = [bool]$sb.Current.IsEnabled } catch { continue }
      if ($sbe -and ($sba -match "(?i)(send-message|sendMessage)" -or $sbn -match "^Send(\s|$|\()")) {
        Click-UiaCenter $sb | Out-Null
        Start-Sleep -Milliseconds 250
        break
      }
    }

    try {
      if ($null -ne $savedClip) { [System.Windows.Forms.Clipboard]::SetText($savedClip) }
    } catch { }
  }
} else {
  if ($prevHwnd -ne [IntPtr]::Zero) { [AtlasTeamsSelfDmWin32]::SetForegroundWindow($prevHwnd) | Out-Null }
  Write-Output '{"sent":false,"reason":"Teams self-chat compose box did not become ready in time."}'
  exit 0
}

Start-Sleep -Milliseconds 250

if ($prevHwnd -ne [IntPtr]::Zero -and $prevHwnd -ne $hwnd) {
  [AtlasTeamsSelfDmWin32]::SetForegroundWindow($prevHwnd) | Out-Null
}

Write-Output '{"sent":true,"channel":"teams_desktop_self_chat"}'
`;
    const desktopRes = await new Promise<{ sent: boolean; reason?: string }>((resolve) => {
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-STA", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        {
          windowsHide: true,
          env: {
            ...process.env,
            ATLAS_TEAMS_OWNER_EMAIL: ownerEmail,
            ATLAS_TEAMS_OWNER_FIRST: ownerFirstName,
            ATLAS_TEAMS_ALERT_MSG: plainMessage,
          },
        },
      );
      let out = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ sent: false, reason: "Teams desktop self-chat timed out" });
      }, 18000);
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.on("close", () => {
        clearTimeout(timer);
        try {
          const lastJsonLine = out
            .trim()
            .split(/\r?\n/)
            .reverse()
            .find((l) => l.trim().startsWith("{"));
          const parsed = lastJsonLine ? JSON.parse(lastJsonLine) : { sent: false };
          resolve({ sent: Boolean(parsed.sent), reason: parsed.reason });
        } catch {
          resolve({ sent: false, reason: "Could not parse Teams desktop response" });
        }
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ sent: false, reason: e?.message });
      });
    });

    if (desktopRes.sent) {
      return { delivered: true, channelTag: `teams_desktop_dm:${ownerEmail}` };
    }
    return {
      delivered: false,
      error: `Microsoft Teams Message: ${desktopRes.reason || "Ensure Microsoft Teams is open (or paste a Teams Webhook URL)."}`,
    };
  }

  return {
    delivered: false,
    error: "Microsoft Teams Message: Connect MS Graph OAuth, open Teams Desktop on workstation, or paste a Teams Incoming Webhook URL.",
  };
}

async function dispatchTwilioAlerts(params: {
  cfg: StoredScreenShareAlertConfig;
  ownerFirstName: string;
  requestId: string;
  rawToken: string;
  meetingTitle: string;
  requestedBy: string;
  targetLabel: string;
  approveUrl: string;
  denyUrl: string;
}): Promise<{ delivered: string[]; errors: string[] }> {
  const { cfg, ownerFirstName, requestId, rawToken, meetingTitle, requestedBy, targetLabel, approveUrl, denyUrl } = params;
  const delivered: string[] = [];
  const errors: string[] = [];
  const sid = (cfg.twilioAccountSid || "").trim();
  const authToken = resolveTwilioAuthToken(cfg);
  const toPhone = normalizeE164Phone(cfg.ownerPhone);
  const fromPhone = normalizeE164Phone(cfg.twilioFromPhone);

  const anyTwilioEnabled = Boolean(cfg.enableTwilioVoiceCall || cfg.enableTwilioSms || cfg.enableTwilioWhatsapp);
  if (!anyTwilioEnabled) {
    return { delivered, errors };
  }

  if (!sid || !authToken || !toPhone) {
    const missing = [
      !sid ? "Twilio Account SID" : null,
      !authToken ? "Twilio Auth Token" : null,
      !toPhone ? "Your Mobile Number (+E.164)" : null,
    ].filter(Boolean);
    errors.push(`Twilio: Missing ${missing.join(", ")}.`);
    return { delivered, errors };
  }

  const authHeader = "Basic " + Buffer.from(`${sid}:${authToken}`).toString("base64");
  const relayBase = (cfg.cloudRelayBaseUrl || "https://digital-twin-suite.onrender.com").replace(/\/$/, "");

  // 1. Outbound Automated Voice Call (Press 1 to Approve, Press 2 to Deny)
  if (cfg.enableTwilioVoiceCall) {
    if (!fromPhone) {
      errors.push("Twilio Voice Call: Missing Twilio Caller / SMS Number.");
    } else {
      try {
        const gatherUrl = `${relayBase}/api/atlas/screen-share/twilio-gather?requestId=${encodeURIComponent(requestId)}&token=${encodeURIComponent(rawToken)}`;
        const twiml = `<Response><Gather numDigits="1" timeout="18" action="${escapeXml(gatherUrl)}" method="POST"><Say voice="Polly.Matthew">Project Atlas urgent meeting alert for ${escapeXml(ownerFirstName)}. ${escapeXml(requestedBy)} in the meeting ${escapeXml(meetingTitle)} has requested screen sharing of ${escapeXml(targetLabel)}. Press 1 to approve sharing this window now, or press 2 to deny.</Say></Gather><Say voice="Polly.Matthew">No keypad selection received. You may still approve within 3 minutes from your Teams, Outlook, WhatsApp, or SMS link.</Say></Response>`;

        const body = new URLSearchParams({
          To: toPhone,
          From: fromPhone,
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
        const callJson = (await callRes.json().catch(() => ({}))) as { code?: number; message?: string };
        if (callRes.ok) {
          delivered.push(`twilio_call:${toPhone}`);
        } else {
          const friendly = formatFriendlyTwilioError("Twilio Phone Call", callJson.code, callJson.message || `HTTP ${callRes.status}`, fromPhone);
          errors.push(friendly);
          logger.warn({ status: callRes.status, code: callJson.code, msg: callJson.message }, "Twilio voice call warning");
        }
      } catch (err: any) {
        errors.push(`Twilio Phone Call: ${err?.message || "Network error contacting Twilio"}`);
      }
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
  if (cfg.enableTwilioSms) {
    if (!fromPhone) {
      errors.push("Twilio SMS: Missing Twilio Caller / SMS Number.");
    } else {
      try {
        const smsParams = new URLSearchParams({
          To: toPhone,
          From: fromPhone,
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
        const smsJson = (await smsRes.json().catch(() => ({}))) as { code?: number; message?: string };
        if (smsRes.ok) {
          delivered.push(`twilio_sms:${toPhone}`);
        } else {
          errors.push(formatFriendlyTwilioError("Twilio SMS", smsJson.code, smsJson.message || `HTTP ${smsRes.status}`, fromPhone));
        }
      } catch (err: any) {
        errors.push(`Twilio SMS: ${err?.message || "Network error"}`);
      }
    }
  }

  // 3. Outbound WhatsApp Message
  if (cfg.enableTwilioWhatsapp) {
    const rawWaSender = (cfg.twilioWhatsappFrom || "whatsapp:+14155238886").trim();
    const waFromNum = normalizeE164Phone(rawWaSender);
    const waFrom = waFromNum ? `whatsapp:${waFromNum}` : "whatsapp:+14155238886";
    const waTo = `whatsapp:${toPhone}`;
    try {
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
      const waJson = (await waRes.json().catch(() => ({}))) as { code?: number; message?: string };
      if (waRes.ok) {
        delivered.push(`twilio_whatsapp:${waTo}`);
      } else {
        errors.push(formatFriendlyTwilioError("Twilio WhatsApp", waJson.code, waJson.message || `HTTP ${waRes.status}`, waFrom));
      }
    } catch (err: any) {
      errors.push(`Twilio WhatsApp: ${err?.message || "Network error"}`);
    }
  }

  return { delivered, errors };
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
  awaitAlerts?: boolean;
}): Promise<{
  created: boolean;
  reason?: string;
  requestId?: string;
  rawToken?: string;
  targetLabel?: string;
  expiresAt?: string;
  alertSummary?: string[];
  channelErrors?: string[];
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

  const wsOwnerEmail =
    (prefRow?.ownerEmail && prefRow.ownerEmail.includes("@") ? prefRow.ownerEmail : null) ||
    (meeting.botDisplayName && meeting.botDisplayName.includes("@") ? meeting.botDisplayName : null) ||
    "deepak.paranjape@kentplc.com";
  const ownerLocalPart = wsOwnerEmail.split("@")[0] || "Owner";
  const ownerFirstRaw = ownerLocalPart.split(/[._-]/)[0] || "Owner";
  const ownerFirstName = ownerFirstRaw.charAt(0).toUpperCase() + ownerFirstRaw.slice(1);

  const alertCfg = readStoredAlertConfig(params.workspaceId, wsOwnerEmail);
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
  const channelErrors: string[] = [];

  if (!params.skipExternalAlerts) {
    // 1. Register pending approval token on Cloud Relay so the owner can tap Approve on their phone over 4G/5G!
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

    const toEmail = (alertCfg.ownerEmail || wsOwnerEmail).trim();

    // 2. High-Importance Outlook Mobile Email (1-Click Approve / Deny / Stop Buttons)
    const runEmailAlert = async () => {
      if (alertCfg.enableEmailAlert === false) return;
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

      try {
        let sent = false;
        let lastErr = "";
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
          if (!sent && olRes.error) lastErr = olRes.error;
        }
        if (!sent) {
          const gRes = await sendOutlookEmailViaGraph({
            workspaceId: params.workspaceId,
            toEmail,
            subject,
            bodyHtml,
            bodyText,
          });
          sent = gRes.success;
          if (!sent && gRes.error) lastErr = gRes.error;
        }
        if (sent) {
          alertSummary.push(`outlook_email:${toEmail}`);
        } else if (lastErr) {
          channelErrors.push(`Outlook Email: ${lastErr}`);
        }
      } catch (e: any) {
        channelErrors.push(`Outlook Email: ${e?.message || "Failed"}`);
      }
    };

    // 3. Immediate Microsoft Teams Direct Approval Message to the Bot User (NEW!)
    const runTeamsAlert = async () => {
      if (alertCfg.enableTeamsAlert === false) return;
      const tRes = await dispatchTeamsScreenShareAlert({
        workspaceId: params.workspaceId,
        ownerEmail: toEmail,
        ownerFirstName,
        webhookUrl: alertCfg.teamsWebhookUrl,
        meetingTitle: meeting.meetingTitle,
        requestedBy: params.requestedBy,
        requestText: params.requestText,
        targetLabel,
        approveUrl,
        denyUrl,
        stopUrl,
      });
      if (tRes.delivered && tRes.channelTag) {
        alertSummary.push(tRes.channelTag);
      } else if (tRes.error) {
        channelErrors.push(tRes.error);
      }
    };

    // 4. Outbound Twilio Voice Call + SMS + WhatsApp (runs independently whether Email is on or off!)
    const runTwilioAlert = async () => {
      const twRes = await dispatchTwilioAlerts({
        cfg: alertCfg,
        ownerFirstName,
        requestId,
        rawToken,
        meetingTitle: meeting.meetingTitle,
        requestedBy: params.requestedBy,
        targetLabel,
        approveUrl,
        denyUrl,
      });
      alertSummary.push(...twRes.delivered);
      channelErrors.push(...twRes.errors);
    };

    if (params.awaitAlerts) {
      await Promise.all([runEmailAlert(), runTeamsAlert(), runTwilioAlert()]);
    } else {
      // During live meeting voice/chat triggers, dispatch all channels in parallel background so bot replies in <200ms!
      if (alertCfg.enableEmailAlert !== false) alertSummary.push(`outlook_email:${toEmail}`);
      if (alertCfg.enableTeamsAlert !== false) alertSummary.push(`teams_dm:${toEmail}`);
      void Promise.all([runEmailAlert(), runTeamsAlert(), runTwilioAlert()]).catch((err) => {
        logger.warn({ err: err?.message }, "Background multi-channel screen-share alert warning");
      });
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
    channelErrors,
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
      const alertCfg = readStoredAlertConfig(workspaceId);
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

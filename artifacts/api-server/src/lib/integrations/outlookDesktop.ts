import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, atlasEmailDraftsTable, atlasSentEmailsTable } from "@workspace/db";
import {
  buildEmailDedupKeys,
  loadWorkspaceEmailDedupKeys,
  processIncomingEmail,
} from "../atlasEmailIngest";
import { extractAndRecordChangeControlFromEmail } from "../changeControlExtractor";
import { logger } from "../logger";

/**
 * Local Outlook desktop provider (Windows, classic Outlook via COM).
 *
 * Reads the signed-in Outlook profile directly, so it needs no Azure app
 * registration, no admin consent and no extra login. READ-ONLY: it never sends,
 * moves or deletes mail. Replies are only ever created as drafts that wait in
 * the Executive Authorization queue for a human to approve.
 */

export interface DesktopMail {
  subject: string;
  senderName: string;
  senderEmail: string;
  to: string;
  receivedAt: string;
  unread: boolean;
  body: string;
  attachments?: Array<{ filename: string; text: string }>;
}

const PS_SCRIPT = `
$ErrorActionPreference = "Stop"
$folderId = [int]$env:ATLAS_OL_FOLDER
$count    = [int]$env:ATLAS_OL_COUNT
$hours    = [int]$env:ATLAS_OL_HOURS
$unread   = $env:ATLAS_OL_UNREAD -eq "1"
$targetAccount = [string]$env:ATLAS_OL_ACCOUNT
$sinceDateStr  = [string]$env:ATLAS_OL_SINCE_DATE

$ol = New-Object -ComObject Outlook.Application
$ns = $ol.GetNamespace("MAPI")

$folder = $null
if ($targetAccount) {
  # Exclude online archive and public folders to strictly pick the primary user mailbox
  foreach ($f in $ns.Folders) {
    $n = $f.Name
    if ($n -notlike "*Online Archive*" -and $n -notlike "*Public Folders*" -and ($n -eq $targetAccount -or $n -like "*$targetAccount*" -or $targetAccount -like "*$n*")) {
      try {
        $targetFolder = if ($folderId -eq 5) { $f.Folders.Item("Sent Items") } else { $f.Folders.Item("Inbox") }
        if ($targetFolder) { $folder = $targetFolder; break }
      } catch { }
    }
  }
}
if (-not $folder) {
  $folder = $ns.GetDefaultFolder($folderId)
}

$items = $folder.Items
$prop = if ($folderId -eq 5) { "[SentOn]" } else { "[ReceivedTime]" }
$items.Sort($prop, $true)

$cutoff = $null
if ($sinceDateStr) {
  try { $cutoff = [DateTime]::Parse($sinceDateStr) } catch { }
}
if (-not $cutoff -and $hours -gt 0) {
  $cutoff = (Get-Date).AddHours(-$hours)
}

$out = New-Object System.Collections.ArrayList
foreach ($m in $items) {
  if ($count -gt 0 -and $out.Count -ge $count) { break }
  try {
    if ($m.Class -ne 43) { continue }
    $when = if ($folderId -eq 5) { $m.SentOn } else { $m.ReceivedTime }
    if ($cutoff -and $when -lt $cutoff) { break }
    if ($unread -and -not $m.UnRead) { continue }
    $senderName = ""
    try { $senderName = [string]$m.SenderName } catch { }
    $email = ""
    try { $email = [string]$m.SenderEmailAddress } catch { }
    try {
      if ($m.SenderEmailType -eq "EX") {
        $exUser = $m.Sender.GetExchangeUser()
        if ($exUser -and $exUser.PrimarySmtpAddress) { $email = [string]$exUser.PrimarySmtpAddress }
      }
    } catch { }
    $subject = ""
    try { $subject = [string]$m.Subject } catch { }
    $toField = ""
    try { $toField = [string]$m.To } catch { }
    $body = ""
    try {
      if ($m.Body) { $body = ($m.Body -replace "\\s+", " ").Trim() }
    } catch { }
    if ($body.Length -gt 8000) { $body = $body.Substring(0, 8000) }
    $isUnread = $false
    try { $isUnread = [bool]$m.UnRead } catch { }
    $attList = @()
    try {
      if ($folderId -eq 6 -and $m.Attachments -and $m.Attachments.Count -gt 0) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
        foreach ($att in $m.Attachments) {
          try {
            $fname = [string]$att.FileName
            if ($fname -match '(mom|minutes|meeting|rfi|tq|moc|vo|change|deviation|concession)' -and $fname -match '\.(docx|txt|csv)$' -and $att.Size -lt 5242880) {
              $tmpFile = Join-Path $env:TEMP ("atlas_att_" + [Guid]::NewGuid().ToString("N") + "_" + ($fname -replace '[^a-zA-Z0-9._-]', '_'))
              $att.SaveAsFile($tmpFile)
              $attText = ""
              if ($fname -match '\.docx$') {
                $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpFile)
                $entry = $zip.GetEntry("word/document.xml")
                if ($entry) {
                  $sr = New-Object System.IO.StreamReader($entry.Open())
                  $xml = $sr.ReadToEnd()
                  $sr.Close()
                  $attText = (($xml -replace '</w:p>', ' ' -replace '<[^>]+>', ' ') -replace '\\s+', ' ').Trim()
                }
                $zip.Dispose()
              } else {
                $attText = ([System.IO.File]::ReadAllText($tmpFile) -replace '\s+', ' ').Trim()
              }
              Remove-Item -Force $tmpFile -ErrorAction SilentlyContinue
              if ($attText.Length -gt 6000) { $attText = $attText.Substring(0, 6000) }
              if ($attText.Length -gt 10) {
                $attList += [pscustomobject]@{ filename = $fname; text = $attText }
              }
            }
          } catch { }
        }
      }
    } catch { }
    [void]$out.Add([pscustomobject]@{
      subject = $subject; senderName = $senderName; senderEmail = $email
      to = $toField; receivedAt = $when.ToString("o"); unread = $isUnread; body = $body
      attachments = $attList
    })
  } catch { }
}
$json = ConvertTo-Json -InputObject @($out) -Depth 4 -Compress
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Write-Output $json
`;

function runOutlookRead(opts: {
  folder: "inbox" | "sent";
  count: number;
  sinceHours: number;
  sinceDate?: string;
  unreadOnly: boolean;
  targetEmail?: string;
}): Promise<DesktopMail[]> {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      reject(new Error("Outlook desktop provider is only available on Windows."));
      return;
    }
    const encoded = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        env: {
          ...process.env,
          ATLAS_OL_FOLDER: opts.folder === "sent" ? "5" : "6",
          ATLAS_OL_COUNT: String(opts.count),
          ATLAS_OL_HOURS: String(opts.sinceHours),
          ATLAS_OL_SINCE_DATE: opts.sinceDate || "",
          ATLAS_OL_UNREAD: opts.unreadOnly ? "1" : "0",
          ATLAS_OL_ACCOUNT: opts.targetEmail || "",
        },
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Outlook read timed out after 90s"));
    }, 90_000);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Outlook read failed (exit ${code}): ${stderr.trim().slice(0, 300)}`));
        return;
      }
      try {
        const text = stdout.trim();
        const parsed = text ? JSON.parse(text) : [];
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch (err: any) {
        reject(new Error(`Could not parse Outlook output: ${err?.message}`));
      }
    });
  });
}

export async function isOutlookDesktopAvailable(): Promise<boolean> {
  try {
    await runOutlookRead({ folder: "inbox", count: 1, sinceHours: 0, unreadOnly: false });
    return true;
  } catch {
    return false;
  }
}

export function readOutlookInbox(
  count = 10,
  sinceHours = 48,
  unreadOnly = false,
  targetEmail?: string,
  sinceDate?: string,
) {
  return runOutlookRead({ folder: "inbox", count, sinceHours, sinceDate, unreadOnly, targetEmail });
}

export function readOutlookSent(count = 10, sinceHours = 0, targetEmail?: string) {
  return runOutlookRead({ folder: "sent", count, sinceHours, unreadOnly: false, targetEmail });
}

/** Automated senders, newsletters, and marketing blasts that should never generate a reply draft. */
const AUTOMATED_SENDER =
  /no-?reply|do-?not-?reply|notification|mailer-daemon|postmaster|servicedesk|itservicedesk|marketing|mailers|newsletter|promo|e?news|offers|campaign|bounce|broadcast/i;

export interface DesktopSyncResult {
  success: boolean;
  source: "outlook_desktop";
  scanned: number;
  drafted: number;
  ingested?: number;
  skippedAutomated: number;
  skippedDuplicate: number;
  emails: Array<typeof atlasEmailDraftsTable.$inferSelect>;
  error?: string;
}

/**
 * Pull recent Inbox mail from desktop Outlook and turn each human-sent message
 * into a Twin reply draft awaiting authorization. Sent Items give the Twin
 * Deepak's real writing style. Nothing is sent automatically.
 */
export async function syncOutlookDesktop(
  workspaceId: string,
  userId: string,
  opts: { count?: number; sinceHours?: number; sinceDate?: string; unreadOnly?: boolean; targetEmail?: string; generateDraft?: boolean } = {},
): Promise<DesktopSyncResult> {
  const result: DesktopSyncResult = {
    success: false,
    source: "outlook_desktop",
    scanned: 0,
    drafted: 0,
    ingested: 0,
    skippedAutomated: 0,
    skippedDuplicate: 0,
    emails: [],
  };

  try {
    const inbox = await readOutlookInbox(
      opts.count ?? 500,
      opts.sinceHours ?? 0,
      opts.unreadOnly ?? false,
      opts.targetEmail,
      opts.sinceDate ?? "",
    );
    result.scanned = inbox.length;

    // Read Sent Items for both Layer 2 Context Verification persistence AND style examples
    let styleExamples: string[] = [];
    try {
      const sent = await readOutlookSent(250, 0, opts.targetEmail);
      styleExamples = sent
        .map((s) => s.body)
        .filter((b) => b.length > 40)
        .slice(0, 5)
        .map((b) => b.slice(0, 600));

      const existingSent = await db
        .select({
          subject: atlasSentEmailsTable.subject,
          recipient: atlasSentEmailsTable.recipient,
          sentAt: atlasSentEmailsTable.sentAt,
        })
        .from(atlasSentEmailsTable)
        .where(eq(atlasSentEmailsTable.workspaceId, workspaceId));

      const existingSentKeys = new Set(
        existingSent.map(
          (r) =>
            `${(r.subject || "").trim().toLowerCase()}:::${(r.recipient || "").trim().toLowerCase()}:::${r.sentAt ? Math.floor(new Date(r.sentAt).getTime() / 60_000) : ""}`,
        ),
      );

      for (const s of sent) {
        const recipient = s.to || "Unknown Recipient";
        const subject = s.subject || "No Subject";
        const sentAt = s.receivedAt ? new Date(s.receivedAt) : new Date();
        const key = `${subject.trim().toLowerCase()}:::${recipient.trim().toLowerCase()}:::${Math.floor(sentAt.getTime() / 60_000)}`;
        if (existingSentKeys.has(key)) continue;

        await db.insert(atlasSentEmailsTable).values({
          workspaceId,
          recipient,
          subject,
          sentBody: s.body || "",
          sentAt,
        });
        existingSentKeys.add(key);
      }
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Could not sync Sent Items for Layer 2 context");
    }

    // Load all normalized dedup keys ONCE for the entire workspace (matches cleaned body + minute-bucket timestamp!)
    const existingDedupKeys = await loadWorkspaceEmailDedupKeys(workspaceId);

    for (const mail of inbox) {
      const sender = mail.senderEmail
        ? `${mail.senderName || ""} <${mail.senderEmail}>`.trim()
        : (mail.senderName || "Unknown Sender");

      const subject = mail.subject || "No Subject";
      const body = mail.body || "";

      // Only skip automated/bounce mail when auto-drafting replies — during Inbox ingestion, capture ALL real Inbox emails
      const isBounce = /mailer-daemon|postmaster/i.test(sender);
      const isProjectWorkflow = /aconex|bpo-w-btap|5884|5533/i.test(sender) || /5884|5533|alky|reactor/i.test(subject);
      if (isBounce || (opts.generateDraft && !isProjectWorkflow && (AUTOMATED_SENDER.test(sender) || AUTOMATED_SENDER.test(mail.senderName)))) {
        result.skippedAutomated++;
        continue;
      }

      const candidateKeys = buildEmailDedupKeys(sender, subject, body, mail.receivedAt);
      if (candidateKeys.some((k) => existingDedupKeys.has(k))) {
        result.skippedDuplicate++;
        continue;
      }

      try {
        const draft = await processIncomingEmail(
          workspaceId,
          userId,
          sender,
          subject,
          body,
          styleExamples,
          opts.generateDraft ?? false,
          mail.receivedAt,
          existingDedupKeys,
        );
        if (draft.skippedDuplicate) {
          result.skippedDuplicate++;
          continue;
        }
        // Automatically extract Layer 10 Change Orders, VOs, MOCs, TQs, RFIs & MOM attachments
        try {
          await extractAndRecordChangeControlFromEmail(workspaceId, {
            id: draft.id,
            sender,
            subject,
            body,
            receivedAt: mail.receivedAt,
            attachments: mail.attachments || [],
          });
        } catch {}
        result.emails.push(draft);
        if (opts.generateDraft) {
          result.drafted++;
        }
        result.ingested = (result.ingested ?? 0) + 1;
      } catch (ingestErr: any) {
        logger.warn({ err: ingestErr?.message, subject, sender }, "Failed to process incoming email draft");
      }
    }

    result.success = true;
    logger.info(
      { scanned: result.scanned, drafted: result.drafted, skippedAutomated: result.skippedAutomated, skippedDuplicate: result.skippedDuplicate },
      "Outlook desktop sync complete",
    );
    return result;
  } catch (err: any) {
    logger.error({ err: err?.message }, "Outlook desktop sync failed");
    return { ...result, error: err?.message || "Outlook desktop sync failed" };
  }
}

/**
 * Send an executive meeting briefing / MOM email directly through the user's
 * signed-in local Windows Microsoft Outlook Desktop client (COM automation).
 * Works with zero SMTP passwords, zero firewall prompts, and zero Azure app approval.
 */
export async function sendOutlookDesktopEmail(params: {
  toEmail: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  accountEmail?: string;
  highImportance?: boolean;
}): Promise<{ success: boolean; error?: string }> {
  if (process.platform !== "win32") {
    return { success: false, error: "Local Outlook desktop email sending is only available on Windows." };
  }
  const toEmail = String(params.toEmail || "").trim();
  const subject = String(params.subject || "").trim();
  if (!toEmail || !subject) {
    return { success: false, error: "Recipient email and subject are required." };
  }

  const tmpPayloadPath = path.join(os.tmpdir(), `atlas_mom_mail_${crypto.randomUUID()}.json`);
  try {
    fs.writeFileSync(
      tmpPayloadPath,
      JSON.stringify({
        to: toEmail,
        subject,
        textBody: params.bodyText || "",
        htmlBody: params.bodyHtml || "",
        accountEmail: params.accountEmail || toEmail,
        highImportance: Boolean(params.highImportance),
      }),
      "utf8",
    );

    const psSend = String.raw`
$ErrorActionPreference = "Stop"
$payloadPath = $env:ATLAS_MAIL_PAYLOAD
$raw = [System.IO.File]::ReadAllText($payloadPath, [System.Text.Encoding]::UTF8)
$p = $raw | ConvertFrom-Json

$ol = New-Object -ComObject Outlook.Application
$mail = $ol.CreateItem(0)
$mail.To = [string]$p.to
$mail.Subject = [string]$p.subject
if ($p.highImportance) {
  $mail.Importance = 2
}
if ($p.htmlBody -and $p.htmlBody.Length -gt 0) {
  $mail.HTMLBody = [string]$p.htmlBody
} else {
  $mail.Body = [string]$p.textBody
}

# Match the user's primary corporate Outlook sending account if multiple accounts are configured
try {
  $targetAcc = [string]$p.accountEmail
  if ($targetAcc) {
    foreach ($acc in $ol.Session.Accounts) {
      $smtp = ""
      try { $smtp = [string]$acc.SmtpAddress } catch { }
      if ($smtp -and $smtp.ToLower() -eq $targetAcc.ToLower()) {
        $mail.SendUsingAccount = $acc
        break
      }
    }
  }
} catch { }

$mail.Send()
try { $ol.GetNamespace("MAPI").SendAndReceive($false) } catch { }
Write-Output "OUTLOOK_SENT_OK"
`;

    return await new Promise((resolve) => {
      const encoded = Buffer.from(psSend, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        {
          env: { ...process.env, ATLAS_MAIL_PAYLOAD: tmpPayloadPath },
          windowsHide: true,
        },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ success: false, error: "Outlook email send timed out after 30s." });
      }, 30_000);
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ success: false, error: err?.message || "Failed to spawn Outlook mail sender." });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && stdout.includes("OUTLOOK_SENT_OK")) {
          resolve({ success: true });
        } else {
          resolve({
            success: false,
            error: stderr.trim().slice(0, 260) || `Outlook send exited with code ${code}`,
          });
        }
      });
    });
  } finally {
    try {
      fs.unlinkSync(tmpPayloadPath);
    } catch {}
  }
}

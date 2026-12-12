import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";

const requireDb = createRequire(new URL("../lib/db/package.json", import.meta.url));
const requireRoot = createRequire(new URL("../package.json", import.meta.url));
const { Pool } = requireDb("pg");

const pool = new Pool({
  host: "aws-0-ap-northeast-1.pooler.supabase.com",
  port: 6543,
  user: "postgres.fiqjwkaoowcfqbenqnxa",
  password: "Ripeace1976#",
  database: "postgres",
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
});

const PROFILE_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  "ProjectAtlas",
  "TeamsAuthProfile",
);

const DISCLOSURE_MESSAGE =
  "Hi everyone — Atlas AI assistant is active on Deepak's Teams account to capture meeting notes and action items (mic muted).";

const WAKE_KEYWORDS = [
  "deepak",
  "mr. deepak",
  "piping sme",
  "deepak, what",
  "deepak, can you",
  "deepak's opinion",
];

async function updateMeetingState(meetingId, fields) {
  if (!meetingId) return;
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const setClauses = keys.map((k, idx) => `"${k}" = $${idx + 2}`);
  const values = [meetingId, ...keys.map((k) => fields[k])];
  let client = null;
  try {
    client = await pool.connect();
    await client.query(
      `UPDATE atlas_live_meetings SET ${setClauses.join(", ")} WHERE id = $1`,
      values,
    );
  } catch (err) {
    console.warn("[TeamsJoiner] Failed to update DB status:", err?.message || err);
  } finally {
    if (client) {
      try {
        client.release();
      } catch {}
    }
  }
}

async function recordCaptionTrigger(workspaceId, meetingId, speaker, text) {
  if (!workspaceId || !meetingId || !text) return;
  let client = null;
  try {
    client = await pool.connect();
    await client.query(
      `INSERT INTO atlas_meeting_triggers (id, workspace_id, live_meeting_id, speaker_name, trigger_phrase, question_asked, twin_proposed_response, output_mode, human_alert_status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'chat', 'notified', NOW())`,
      [
        crypto.randomUUID(),
        workspaceId,
        meetingId,
        speaker || "Meeting Participant",
        text.slice(0, 100),
        text,
        `[Captured live from authenticated Teams call] Please review & authorize response to ${speaker || "participant"}: "${text.slice(0, 220)}"`,
      ],
    );
  } catch (err) {
    console.warn("[TeamsJoiner] Failed to record caption trigger:", err?.message || err);
  } finally {
    if (client) {
      try {
        client.release();
      } catch {}
    }
  }
}

async function launchPersistentBrowser(headless = false) {
  const { chromium } = requireRoot("playwright");
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const commonOpts = {
    headless,
    viewport: { width: 1280, height: 800 },
    permissions: ["microphone", "camera"],
    args: [
      "--use-fake-ui-for-media-stream",
      "--disable-notifications",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };

  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      const ctx = await chromium.launchPersistentContext(
        PROFILE_DIR,
        channel ? { ...commonOpts, channel } : commonOpts,
      );
      console.log(`[TeamsJoiner] Launched persistent browser (${channel || "bundled-chromium"}) using profile: ${PROFILE_DIR}`);
      return ctx;
    } catch (err) {
      console.warn(`[TeamsJoiner] Browser channel ${channel || "bundled"} unavailable:`, err?.message || err);
    }
  }
  throw new Error("Could not launch Edge, Chrome, or Chromium via Playwright.");
}

async function runSetupLogin() {
  console.log("===============================================================");
  console.log("  PROJECT ATLAS - ONE-TIME AUTHENTICATED TEAMS WEB SIGN-IN     ");
  console.log("===============================================================");
  console.log("Opening Microsoft Teams Web in your dedicated persistent profile...");
  console.log("Sign in with deepak.paranjape@kentplc.com (+ MFA).");
  console.log("Once your Teams home/calendar loads, close the browser window.\n");

  const context = await launchPersistentBrowser(false);
  const page = context.pages()[0] || (await context.newPage());
  await page.goto("https://teams.microsoft.com/v2/", { waitUntil: "domcontentloaded", timeout: 60000 });

  await new Promise((resolve) => {
    context.on("close", resolve);
  });
  console.log("[TeamsJoiner] Persistent Teams Web profile saved successfully!");
  await pool.end();
}

async function joinViaAuthenticatedTeamsWeb({ meetingUrl, meetingId, workspaceId, ownerEmail, postDisclosure }) {
  console.log(`[TeamsJoiner] Mode: teams_web_auth | Account: ${ownerEmail} | Meeting: ${meetingUrl}`);
  await updateMeetingState(meetingId, {
    alarm_status: "joining",
    bot_display_name: ownerEmail,
    last_alarm_error: null,
  });

  const context = await launchPersistentBrowser(false);
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(meetingUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(3000);

    // If Teams launcher page asks to open desktop app vs browser, choose "Continue on this browser"
    const browserContinueSelectors = [
      'button:has-text("Continue on this browser")',
      'a:has-text("Continue on this browser")',
      '[data-tid="joinOnWeb"]',
      'button:has-text("Join on the web instead")',
    ];
    for (const sel of browserContinueSelectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await btn.click();
        console.log("[TeamsJoiner] Clicked 'Continue on this browser'");
        await page.waitForTimeout(4000);
        break;
      }
    }

    // Check if Microsoft SSO / MFA sign-in is required (never fall back to anonymous guest!)
    const currentUrl = page.url().toLowerCase();
    const needsLogin =
      currentUrl.includes("login.microsoftonline.com") ||
      currentUrl.includes("login.live.com") ||
      (await page.locator('input[type="email"], input[name="loginfmt"]').first().isVisible({ timeout: 2500 }).catch(() => false));

    if (needsLogin) {
      console.warn("[TeamsJoiner] Microsoft Teams Web session requires corporate sign-in / MFA.");
      // Pre-fill corporate email if input is visible so the user can complete MFA immediately if at PC
      try {
        const emailInput = page.locator('input[type="email"], input[name="loginfmt"]').first();
        if (await emailInput.isVisible({ timeout: 2000 })) {
          await emailInput.fill(ownerEmail);
        }
      } catch {}

      await updateMeetingState(meetingId, {
        alarm_status: "failed",
        last_alarm_error:
          "Authenticated Teams Web session expired or needs one-time sign-in. Run setup_teams_web_login.bat on your workstation (or switch to Native Teams Desktop App mode).",
      });

      // Wait up to 90s in case the user is right at the PC and completes MFA live
      let recovered = false;
      for (let i = 0; i < 18; i++) {
        await page.waitForTimeout(5000);
        const u = page.url().toLowerCase();
        if (u.includes("teams.microsoft.com") || u.includes("teams.live.com")) {
          recovered = true;
          break;
        }
      }
      if (!recovered) {
        await context.close();
        return;
      }
    }

    // Wait for pre-join screen and ensure Camera is OFF and Mic is MUTED
    await page.waitForTimeout(4000);

    const toggleOffIfOn = async (selectors, label) => {
      for (const sel of selectors) {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 1500 }).catch(() => false)) {
          const checked = await el.getAttribute("aria-checked").catch(() => null);
          const pressed = await el.getAttribute("aria-pressed").catch(() => null);
          const title = ((await el.getAttribute("title").catch(() => "")) || "").toLowerCase();
          const ariaLabel = ((await el.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
          const isCurrentlyOn =
            checked === "true" ||
            pressed === "true" ||
            title.includes("turn camera off") ||
            title.includes("mute") ||
            ariaLabel.includes("turn camera off") ||
            (ariaLabel.includes("mute") && !ariaLabel.includes("unmute"));
          if (isCurrentlyOn) {
            await el.click().catch(() => {});
            console.log(`[TeamsJoiner] Disabled ${label} before joining`);
          }
          return;
        }
      }
    };

    await toggleOffIfOn(
      [
        '[data-tid="toggle-video"]',
        'button[aria-label*="camera" i]',
        'input[data-tid="toggle-video"]',
      ],
      "camera",
    );
    await toggleOffIfOn(
      [
        '[data-tid="toggle-mute"]',
        'button[aria-label*="microphone" i]',
        'button[aria-label*="mute" i]',
      ],
      "microphone",
    );

    // Click "Join now" using the authenticated account (no guest name typing)
    const joinSelectors = [
      '[data-tid="prejoin-join-button"]',
      'button:has-text("Join now")',
      'button[aria-label*="Join now" i]',
    ];
    let clickedJoin = false;
    for (const sel of joinSelectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 10000 }).catch(() => false)) {
        await btn.click();
        clickedJoin = true;
        console.log("[TeamsJoiner] Clicked 'Join now' using authenticated corporate Teams account!");
        break;
      }
    }

    if (!clickedJoin) {
      await updateMeetingState(meetingId, {
        alarm_status: "failed",
        last_alarm_error:
          "Could not locate the 'Join now' button on Teams Web pre-join screen. Verify the meeting URL and Teams Web sign-in.",
      });
      await context.close();
      return;
    }

    await page.waitForTimeout(5000);
    await updateMeetingState(meetingId, {
      bot_status: "in_call",
      alarm_status: "joined",
      joined_at: new Date(),
      last_alarm_error: null,
    });

    // Optional disclosure note in meeting chat
    if (postDisclosure) {
      try {
        const chatBtn = page.locator('[data-tid="chat-button"], button[aria-label*="Chat" i], #chat-button').first();
        if (await chatBtn.isVisible({ timeout: 6000 }).catch(() => false)) {
          await chatBtn.click();
          await page.waitForTimeout(2000);
          const chatBox = page
            .locator('[data-tid="ckeditor"], [role="textbox"][aria-label*="message" i], div[contenteditable="true"]')
            .first();
          if (await chatBox.isVisible({ timeout: 5000 }).catch(() => false)) {
            await chatBox.click();
            await chatBox.fill(DISCLOSURE_MESSAGE);
            await page.keyboard.press("Enter");
            console.log("[TeamsJoiner] Posted disclosure message in meeting chat.");
          }
        }
      } catch (chatErr) {
        console.warn("[TeamsJoiner] Disclosure chat notice skipped:", chatErr?.message || chatErr);
      }
    }

    // Attempt to enable Live Captions so Atlas can listen for wake-up keywords
    try {
      const moreBtn = page.locator('[data-tid="more-options-button"], button[aria-label*="More" i]').first();
      if (await moreBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
        await moreBtn.click();
        await page.waitForTimeout(1000);
        const langItem = page.locator('button:has-text("Language and speech"), [role="menuitem"]:has-text("Language and speech")').first();
        if (await langItem.isVisible({ timeout: 2500 }).catch(() => false)) {
          await langItem.hover();
          await langItem.click().catch(() => {});
          await page.waitForTimeout(800);
        }
        const captionsItem = page.locator('[role="menuitem"]:has-text("Turn on live captions"), button:has-text("Turn on live captions")').first();
        if (await captionsItem.isVisible({ timeout: 2500 }).catch(() => false)) {
          await captionsItem.click();
          console.log("[TeamsJoiner] Enabled Live Captions.");
        } else {
          await page.keyboard.press("Escape").catch(() => {});
        }
      }
    } catch {}

    // Monitor live captions & call status until meeting ends (up to 3 hours safety cap)
    const seenCaptions = new Set();
    const maxEndMs = Date.now() + 3 * 60 * 60 * 1000;

    while (Date.now() < maxEndMs) {
      await page.waitForTimeout(5000);
      if (page.isClosed()) break;

      const ended = await page
        .locator('text=/You left the meeting|Call ended|Rejoin/i')
        .first()
        .isVisible({ timeout: 500 })
        .catch(() => false);
      if (ended) {
        console.log("[TeamsJoiner] Detected meeting ended.");
        break;
      }

      // Scrape any live caption rows
      try {
        const captionItems = await page
          .locator('[data-tid="closed-captions-renderer"] [data-tid="closed-caption-text"], [class*="caption" i]')
          .allTextContents()
          .catch(() => []);
        for (const raw of captionItems) {
          const text = (raw || "").replace(/\s+/g, " ").trim();
          if (text.length < 12 || seenCaptions.has(text)) continue;
          seenCaptions.add(text);
          const lower = text.toLowerCase();
          if (
            WAKE_KEYWORDS.some((kw) => lower.includes(kw)) ||
            lower.includes("action item") ||
            lower.includes("assigned to")
          ) {
            await recordCaptionTrigger(workspaceId, meetingId, "Meeting Speaker", text);
            console.log(`[TeamsJoiner] Recorded live caption trigger: ${text.slice(0, 80)}`);
          }
        }
      } catch {}
    }

    await updateMeetingState(meetingId, {
      bot_status: "left",
      left_at: new Date(),
    });
  } catch (err) {
    console.error("[TeamsJoiner] Authenticated Teams Web join error:", err?.message || err);
    await updateMeetingState(meetingId, {
      alarm_status: "failed",
      last_alarm_error: err?.message || "Authenticated Teams Web join failed",
    });
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

async function joinViaNativeTeamsDesktop({ meetingUrl, meetingId, ownerEmail, postDisclosure }) {
  console.log(`[TeamsJoiner] Mode: teams_desktop_app | Account: ${ownerEmail} | Meeting: ${meetingUrl}`);
  await updateMeetingState(meetingId, {
    alarm_status: "joining",
    bot_display_name: ownerEmail,
    last_alarm_error: null,
  });

  // Convert standard Teams web meetup link into native msteams:// deep link so ms-teams.exe opens it directly with the user's signed-in account
  const deepLink = meetingUrl.startsWith("msteams:")
    ? meetingUrl
    : meetingUrl.replace(/^https?:\/\//i, "msteams://");

  const psScript = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$deepLink = $env:ATLAS_TEAMS_DEEPLINK
$webUrl = $env:ATLAS_TEAMS_WEBURL
$postDisclosure = $env:ATLAS_POST_DISCLOSURE -eq "true"
$disclosureMsg = $env:ATLAS_DISCLOSURE_MSG

try {
  Start-Process $deepLink
} catch {
  Start-Process $webUrl
}

Start-Sleep -Seconds 6

$root = [System.Windows.Automation.AutomationElement]::RootElement
$joined = $false

for ($attempt = 0; $attempt -lt 15; $attempt++) {
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  foreach ($w in $windows) {
    $name = ""
    try { $name = [string]$w.Current.Name } catch { }
    if ($name -notmatch "Teams|Microsoft Teams") { continue }

    $btnCond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button
    )
    $buttons = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)

    # First ensure camera and mic are off/muted if toggle buttons are present
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -match "^(Turn camera off|Mute mic|Mute microphone)") {
        try {
          $inv = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $inv.Invoke()
          Start-Sleep -Milliseconds 400
        } catch { }
      }
    }

    # Click "Join now"
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -match "^Join now") {
        try {
          $inv = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $inv.Invoke()
          $joined = $true
          break
        } catch { }
      }
    }
    if ($joined) { break }
  }
  if ($joined) { break }
  Start-Sleep -Seconds 2
}

if ($joined) {
  Write-Output "JOINED_OK"
} else {
  Write-Output "OPENED_PREJOIN"
}
`;

  const result = await new Promise((resolve, reject) => {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: {
          ...process.env,
          ATLAS_TEAMS_DEEPLINK: deepLink,
          ATLAS_TEAMS_WEBURL: meetingUrl,
          ATLAS_POST_DISCLOSURE: String(postDisclosure),
          ATLAS_DISCLOSURE_MSG: DISCLOSURE_MESSAGE,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim().slice(0, 250) || `Exit code ${code}`));
      resolve(stdout.trim());
    });
  }).catch((err) => {
    return `ERROR:${err.message}`;
  });

  if (String(result).startsWith("ERROR:")) {
    await updateMeetingState(meetingId, {
      alarm_status: "failed",
      last_alarm_error: String(result).slice(6),
    });
    return;
  }

  const autoClickedJoin = String(result).includes("JOINED_OK");
  console.log(`[TeamsJoiner] Native Teams Desktop result: ${result}`);
  await updateMeetingState(meetingId, {
    bot_status: "in_call",
    alarm_status: "joined",
    joined_at: new Date(),
    last_alarm_error: autoClickedJoin
      ? null
      : "Opened meeting directly in your native Teams Desktop app (if screen was locked, click 'Join now' in Teams).",
  });
}

async function main() {
  if (process.argv.includes("--setup-login")) {
    await runSetupLogin();
    return;
  }

  const meetingUrl = process.env.TARGET_MEETING_URL || "";
  const meetingId = process.env.LIVE_MEETING_ID || "";
  const workspaceId = process.env.WORKSPACE_ID || "1a39970a-abf0-48c3-8b89-08b669e80bbe";
  const ownerEmail = process.env.OWNER_EMAIL || "deepak.paranjape@kentplc.com";
  const joinMode = process.env.JOIN_MODE === "teams_desktop_app" ? "teams_desktop_app" : "teams_web_auth";
  const postDisclosure = process.env.POST_DISCLOSURE !== "false";

  if (!meetingUrl) {
    console.error("[TeamsJoiner] Missing TARGET_MEETING_URL.");
    await updateMeetingState(meetingId, {
      alarm_status: "failed",
      last_alarm_error: "Meeting has no Teams/Zoom join URL in Outlook calendar.",
    });
    await pool.end();
    process.exit(1);
  }

  if (joinMode === "teams_desktop_app") {
    await joinViaNativeTeamsDesktop({ meetingUrl, meetingId, ownerEmail, postDisclosure });
  } else {
    await joinViaAuthenticatedTeamsWeb({ meetingUrl, meetingId, workspaceId, ownerEmail, postDisclosure });
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error("[TeamsJoiner] Fatal error:", err);
  try {
    await pool.end();
  } catch {}
  process.exit(1);
});

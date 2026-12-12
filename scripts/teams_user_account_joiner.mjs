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
      "--use-fake-device-for-media-stream",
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

/**
 * Helper: collect all active targets (all open tabs and all their frames).
 */
function getAllFrames(context) {
  const frames = [];
  for (const p of context.pages()) {
    if (p.isClosed()) continue;
    for (const f of p.frames()) {
      frames.push({ page: p, frame: f });
    }
  }
  return frames;
}

/**
 * Helper: find first visible locator across all open pages and iframes.
 * Uses count() + isVisible() inside a real polling loop (since isVisible() does NOT wait on its own).
 */
async function findVisibleAcrossFrames(context, selectors) {
  const targets = getAllFrames(context);
  for (const { page, frame } of targets) {
    for (const sel of selectors) {
      try {
        const loc = frame.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          return { page, frame, locator: loc, selector: sel };
        }
      } catch {}
    }
  }
  return null;
}

/**
 * Helper: robustly click a button (normal click -> force click -> DOM click fallback).
 */
async function robustClick(locator, label) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    await locator.click({ timeout: 4000 });
    console.log(`[TeamsJoiner] Clicked '${label}'`);
    return true;
  } catch {
    try {
      await locator.click({ force: true, timeout: 3000 });
      console.log(`[TeamsJoiner] Force-clicked '${label}'`);
      return true;
    } catch {
      try {
        await locator.evaluate((el) => el.click());
        console.log(`[TeamsJoiner] DOM-clicked '${label}'`);
        return true;
      } catch (err) {
        console.warn(`[TeamsJoiner] Failed to click '${label}':`, err?.message || err);
        return false;
      }
    }
  }
}

async function disableMediaBeforeJoin(frame) {
  const tryTurnOff = async (selectors, label) => {
    for (const sel of selectors) {
      try {
        const el = frame.locator(sel).first();
        if ((await el.count()) === 0 || !(await el.isVisible())) continue;
        const checked = await el.getAttribute("aria-checked").catch(() => null);
        const pressed = await el.getAttribute("aria-pressed").catch(() => null);
        const title = ((await el.getAttribute("title").catch(() => "")) || "").toLowerCase();
        const ariaLabel = ((await el.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
        const isCurrentlyOn =
          checked === "true" ||
          pressed === "true" ||
          title.includes("turn camera off") ||
          ariaLabel.includes("turn camera off") ||
          ((title.includes("mute") || ariaLabel.includes("mute")) &&
            !title.includes("unmute") &&
            !ariaLabel.includes("unmute"));
        if (isCurrentlyOn) {
          await robustClick(el, `disable ${label}`);
        }
        return;
      } catch {}
    }
  };

  await tryTurnOff(
    [
      '[data-tid="toggle-video"]',
      'input[data-tid="toggle-video"]',
      'button[aria-label*="camera" i]',
      '[role="switch"][aria-label*="camera" i]',
    ],
    "camera",
  );
  await tryTurnOff(
    [
      '[data-tid="toggle-mute"]',
      'input[data-tid="toggle-mute"]',
      'button[aria-label*="microphone" i]',
      'button[aria-label*="mute" i]',
      '[role="switch"][aria-label*="mic" i]',
    ],
    "microphone",
  );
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

    // Suppress external protocol prompts (e.g. "Open Microsoft Teams?") so browser stays on web
    await page.goto(meetingUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

    const continueBrowserSelectors = [
      'button:has-text("Continue on this browser")',
      'a:has-text("Continue on this browser")',
      '[data-tid="joinOnWeb"]',
      'button:has-text("Join on the web instead")',
      'a:has-text("Join on the web instead")',
    ];

    const dismissPromptSelectors = [
      'button:has-text("Continue without audio or video")',
      'button:has-text("Continue without audio")',
      'button:has-text("Dismiss")',
      'button:has-text("Got it")',
      'button[data-tid="join-without-audio-video"]',
    ];

    const joinSelectors = [
      '[data-tid="prejoin-join-button"]',
      'button[data-tid*="prejoin-join"]',
      'button[data-tid*="join-button"]',
      'button:has-text("Join now")',
      'button:has-text("Join meeting")',
      '[role="button"]:has-text("Join now")',
      'button[aria-label*="Join now" i]',
      'button[aria-label*="Join meeting" i]',
    ];

    const inCallOrLobbySelectors = [
      '[data-tid="hangup-button"]',
      '#hangup-button',
      'button[aria-label*="Leave" i]',
      'button:has-text("Leave")',
      'text=/Someone in the meeting should let you in|Waiting for others to join|We\'ve let people in the meeting know/i',
    ];

    let clickedJoin = false;
    let enteredCall = false;
    let activePage = page;
    let activeFrame = page.mainFrame();
    let loginNotified = false;
    let joinClickAttempts = 0;

    // Poll up to 90 seconds (Teams Web v2 SPA + SSO redirects can take 15-35s!)
    const deadlineMs = Date.now() + 90_000;
    while (Date.now() < deadlineMs) {
      await page.waitForTimeout(1500);

      // 1. Check if we are already inside the call or waiting in lobby
      const inCallHit = await findVisibleAcrossFrames(context, inCallOrLobbySelectors);
      if (inCallHit) {
        activePage = inCallHit.page;
        activeFrame = inCallHit.frame;
        enteredCall = true;
        console.log(`[TeamsJoiner] Confirmed in call / lobby (matched: ${inCallHit.selector})`);
        break;
      }

      // 2. Check if launcher page asks "Continue on this browser"
      const browserHit = await findVisibleAcrossFrames(context, continueBrowserSelectors);
      if (browserHit) {
        await robustClick(browserHit.locator, "Continue on this browser");
        await page.waitForTimeout(2500);
        continue;
      }

      // 3. Handle Microsoft SSO account picker / "Stay signed in?" automatically
      const anyLoginPage = context.pages().find((p) => {
        if (p.isClosed()) return false;
        const u = p.url().toLowerCase();
        return u.includes("login.microsoftonline.com") || u.includes("login.live.com");
      });
      if (anyLoginPage) {
        // Click saved account tile if shown ("Pick an account")
        const accountTile = anyLoginPage
          .locator(`[data-test-id="${ownerEmail}"], div[role="button"]:has-text("${ownerEmail}"), small:has-text("${ownerEmail}")`)
          .first();
        if ((await accountTile.count().catch(() => 0)) > 0 && (await accountTile.isVisible().catch(() => false))) {
          await robustClick(accountTile, `Microsoft account tile (${ownerEmail})`);
          await anyLoginPage.waitForTimeout(2500);
          continue;
        }

        // Click "Stay signed in? -> Yes"
        const staySignedInYes = anyLoginPage.locator('#idSIButton9[value="Yes"], button:has-text("Yes")').first();
        const kmsiHeading = anyLoginPage.locator('text=/Stay signed in/i').first();
        if (
          (await kmsiHeading.count().catch(() => 0)) > 0 &&
          (await staySignedInYes.count().catch(() => 0)) > 0 &&
          (await staySignedInYes.isVisible().catch(() => false))
        ) {
          await robustClick(staySignedInYes, "Stay signed in -> Yes");
          await anyLoginPage.waitForTimeout(2500);
          continue;
        }

        // If full login/MFA form is shown, prefill email and alert user once
        if (!loginNotified) {
          loginNotified = true;
          console.warn("[TeamsJoiner] Microsoft SSO / MFA sign-in required in persistent Teams Web profile.");
          try {
            const emailInput = anyLoginPage.locator('input[type="email"], input[name="loginfmt"]').first();
            if ((await emailInput.count()) > 0 && (await emailInput.isVisible())) {
              await emailInput.fill(ownerEmail);
              const nextBtn = anyLoginPage.locator('#idSIButton9, input[type="submit"]').first();
              if ((await nextBtn.count()) > 0 && (await nextBtn.isVisible())) {
                await nextBtn.click();
              }
            }
          } catch {}
          await updateMeetingState(meetingId, {
            alarm_status: "failed",
            last_alarm_error:
              "Authenticated Teams Web session needs sign-in/MFA. Run setup_teams_web_login.bat once on your workstation (or switch to Native Teams Desktop App mode).",
          });
        }
        continue;
      }

      // 4. Dismiss intermediate audio/video or coachmark prompts
      const promptHit = await findVisibleAcrossFrames(context, dismissPromptSelectors);
      if (promptHit) {
        await robustClick(promptHit.locator, promptHit.selector);
        await page.waitForTimeout(1500);
        continue;
      }

      // 5. Look for the pre-join "Join now" button across all open tabs and iframes!
      const joinHit = await findVisibleAcrossFrames(context, joinSelectors);
      if (joinHit) {
        activePage = joinHit.page;
        activeFrame = joinHit.frame;
        console.log(`[TeamsJoiner] Found Join button via '${joinHit.selector}' on ${activePage.url()}`);

        // Mute mic and turn off camera right before clicking Join now
        if (joinClickAttempts === 0) {
          await disableMediaBeforeJoin(activeFrame);
          await activePage.waitForTimeout(600);
        }

        // Re-locate and click Join now
        const clicked = await robustClick(joinHit.locator, "Join now");
        if (clicked) {
          clickedJoin = true;
          joinClickAttempts++;
          await activePage.waitForTimeout(3500);
        }

        // If button is still there after 3 attempts, try pressing Enter while focused
        if (joinClickAttempts >= 2) {
          try {
            await joinHit.locator.focus();
            await activePage.keyboard.press("Enter");
          } catch {}
        }
        continue;
      }

      // 6. If a "Sign in" button appears on a Teams guest pre-join screen (not signed in yet!), click it instead of joining as guest
      const signInBtn = await findVisibleAcrossFrames(context, [
        'button[data-tid="prejoin-signin-button"]',
        'a:has-text("Sign in")',
        'button:has-text("Sign in")',
      ]);
      if (signInBtn && !loginNotified) {
        console.log("[TeamsJoiner] Teams pre-join showed Sign in button — clicking to authenticate with corporate account...");
        await robustClick(signInBtn.locator, "Sign in");
        await page.waitForTimeout(2500);
      }
    }

    if (!enteredCall && !clickedJoin) {
      // Log diagnostic info about what buttons WERE visible so troubleshooting is instant
      const visibleButtons = [];
      for (const { page: p, frame: f } of getAllFrames(context)) {
        try {
          const texts = await f.locator('button, [role="button"]').allInnerTexts();
          for (const t of texts) {
            const clean = (t || "").replace(/\s+/g, " ").trim();
            if (clean && clean.length < 60 && visibleButtons.length < 25) {
              visibleButtons.push(clean);
            }
          }
          console.warn(`[TeamsJoiner] Diagnostic URL: ${p.url()} | Frame: ${f.url()}`);
        } catch {}
      }
      console.warn(`[TeamsJoiner] Visible buttons at timeout: ${JSON.stringify(visibleButtons)}`);
      await updateMeetingState(meetingId, {
        alarm_status: "failed",
        last_alarm_error:
          "Timed out waiting for Teams Web 'Join now' button. Check %TEMP%\\atlas_teams_joiner.log or run setup_teams_web_login.bat.",
      });
      await context.close();
      return;
    }

    await updateMeetingState(meetingId, {
      bot_status: "in_call",
      alarm_status: "joined",
      joined_at: new Date(),
      last_alarm_error: null,
    });
    console.log("[TeamsJoiner] Meeting status updated to IN_CALL in database!");

    // Optional disclosure note in meeting chat
    if (postDisclosure) {
      try {
        const chatHit = await findVisibleAcrossFrames(context, [
          '[data-tid="chat-button"]',
          '#chat-button',
          'button[aria-label*="Chat" i]',
          'button:has-text("Chat")',
        ]);
        if (chatHit) {
          await robustClick(chatHit.locator, "Chat button");
          await activePage.waitForTimeout(2500);
          const boxHit = await findVisibleAcrossFrames(context, [
            '[data-tid="ckeditor"]',
            '[role="textbox"][aria-label*="message" i]',
            '[role="textbox"][contenteditable="true"]',
            'div[contenteditable="true"]',
          ]);
          if (boxHit) {
            await boxHit.locator.click();
            await boxHit.locator.fill(DISCLOSURE_MESSAGE);
            await boxHit.page.keyboard.press("Enter");
            console.log("[TeamsJoiner] Posted disclosure message in meeting chat.");
          }
        }
      } catch (chatErr) {
        console.warn("[TeamsJoiner] Disclosure chat notice skipped:", chatErr?.message || chatErr);
      }
    }

    // Attempt to enable Live Captions
    try {
      const moreHit = await findVisibleAcrossFrames(context, [
        '[data-tid="more-options-button"]',
        '#callingButtons-showMoreBtn',
        'button[aria-label*="More" i]',
      ]);
      if (moreHit) {
        await robustClick(moreHit.locator, "More options");
        await activePage.waitForTimeout(1000);
        const langHit = await findVisibleAcrossFrames(context, [
          'button:has-text("Language and speech")',
          '[role="menuitem"]:has-text("Language and speech")',
        ]);
        if (langHit) {
          await langHit.locator.hover().catch(() => {});
          await langHit.locator.click().catch(() => {});
          await activePage.waitForTimeout(800);
        }
        const capHit = await findVisibleAcrossFrames(context, [
          '[role="menuitem"]:has-text("Turn on live captions")',
          'button:has-text("Turn on live captions")',
          '[role="menuitem"]:has-text("Show live captions")',
        ]);
        if (capHit) {
          await robustClick(capHit.locator, "Turn on live captions");
        } else {
          await activePage.keyboard.press("Escape").catch(() => {});
        }
      }
    } catch {}

    // Monitor live captions & call status until meeting ends (up to 3 hours)
    const seenCaptions = new Set();
    const maxEndMs = Date.now() + 3 * 60 * 60 * 1000;

    while (Date.now() < maxEndMs) {
      await activePage.waitForTimeout(5000);
      if (context.pages().every((p) => p.isClosed())) break;

      const endedHit = await findVisibleAcrossFrames(context, [
        'text=/You left the meeting|Call ended|Rejoin/i',
      ]);
      if (endedHit) {
        console.log("[TeamsJoiner] Detected meeting ended.");
        break;
      }

      // Scrape live captions across all frames
      for (const { frame } of getAllFrames(context)) {
        try {
          const captionItems = await frame
            .locator('[data-tid="closed-captions-renderer"] [data-tid="closed-caption-text"], [data-tid*="caption" i]')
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

  const deepLink = meetingUrl.startsWith("msteams:")
    ? meetingUrl
    : meetingUrl.replace(/^https?:\/\//i, "msteams://");

  const psScript = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AtlasWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, uint dwExtraInfo);
}
"@

function Click-Element($el) {
  try {
    $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke()
    return $true
  } catch { }
  try {
    $rect = $el.Current.BoundingRectangle
    if (-not $rect.IsEmpty -and $rect.Width -gt 2 -and $rect.Height -gt 2) {
      $cx = [int]($rect.Left + $rect.Width / 2)
      $cy = [int]($rect.Top + $rect.Height / 2)
      [AtlasWin32]::SetCursorPos($cx, $cy) | Out-Null
      Start-Sleep -Milliseconds 120
      [AtlasWin32]::mouse_event(0x0002, 0, 0, 0, 0)
      Start-Sleep -Milliseconds 60
      [AtlasWin32]::mouse_event(0x0004, 0, 0, 0, 0)
      return $true
    }
  } catch { }
  return $false
}

$deepLink = $env:ATLAS_TEAMS_DEEPLINK
$webUrl = $env:ATLAS_TEAMS_WEBURL

try {
  Start-Process $deepLink
} catch {
  Start-Process $webUrl
}

Start-Sleep -Seconds 5

$root = [System.Windows.Automation.AutomationElement]::RootElement
$joined = $false

for ($attempt = 0; $attempt -lt 22; $attempt++) {
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  foreach ($w in $windows) {
    $name = ""
    try { $name = [string]$w.Current.Name } catch { }
    if ($name -notmatch "Teams|Microsoft Teams") { continue }

    try {
      $hwnd = [IntPtr]$w.Current.NativeWindowHandle
      if ($hwnd -ne [IntPtr]::Zero) {
        [AtlasWin32]::ShowWindow($hwnd, 9) | Out-Null
        [AtlasWin32]::SetForegroundWindow($hwnd) | Out-Null
      }
    } catch { }

    $btnCond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button
    )
    $buttons = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)

    # Disable camera and mute mic first
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -match "^(Turn camera off|Mute mic|Mute microphone)") {
        Click-Element $b | Out-Null
        Start-Sleep -Milliseconds 350
      }
    }

    # Click "Join now" or "Join meeting"
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -match "^(Join now|Join meeting)$" -or $bn -match "^Join now") {
        if (Click-Element $b) {
          $joined = $true
          break
        }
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

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { speakText, listAudioOutputDevices } from "./tts_voice_engine.mjs";

const ATLAS_API_BASE = (process.env.ATLAS_API_BASE_URL || process.env.ATLAS_API_BASE || "https://digital-twin-suite.onrender.com").replace(/\/$/, "");
const LOCAL_API_ONLY = process.env.ATLAS_LOCAL_API_ONLY === "true";

let pool = null;
if (!LOCAL_API_ONLY) {
  try {
    const requireDb = createRequire(new URL("../lib/db/package.json", import.meta.url));
    const { Pool } = requireDb("pg");
    pool = new Pool({
      host: "aws-0-ap-northeast-1.pooler.supabase.com",
      port: 6543,
      user: "postgres.fiqjwkaoowcfqbenqnxa",
      password: "Ripeace1976#",
      database: "postgres",
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 15000,
    });
  } catch {}
}
const requireRoot = (() => {
  try {
    return createRequire(new URL("../package.json", import.meta.url));
  } catch {
    return createRequire(import.meta.url);
  }
})();

const PROFILE_DIR = path.join(
  process.env.LOCALAPPDATA || os.tmpdir(),
  "ProjectAtlas",
  "TeamsAuthProfile",
);

const RESOLVED_OWNER_EMAIL = (process.env.OWNER_EMAIL || "deepak.paranjape@kentplc.com").trim();
const RESOLVED_OWNER_FIRST = (() => {
  const local = RESOLVED_OWNER_EMAIL.split("@")[0] || "deepak";
  const first = local.split(/[._-]/)[0] || "deepak";
  return first.charAt(0).toUpperCase() + first.slice(1);
})();
const RESOLVED_OWNER_FIRST_LOWER = RESOLVED_OWNER_FIRST.toLowerCase();

const DISCLOSURE_MESSAGE = `Hello everyone — ${RESOLVED_OWNER_FIRST}'s AI Representative is attending on ${RESOLVED_OWNER_FIRST}'s behalf to capture meeting notes, action items, and assist with any questions directed to ${RESOLVED_OWNER_FIRST}.`;

const SPOKEN_INTRO_MESSAGE = `Hello everyone. This is ${RESOLVED_OWNER_FIRST}'s AI Representative attending on ${RESOLVED_OWNER_FIRST}'s behalf to capture meeting notes and assist with any questions directed to ${RESOLVED_OWNER_FIRST}.`;

const QUESTION_FILLER_WORDS = new Set([
  "deepak",
  "paranjape",
  RESOLVED_OWNER_FIRST_LOWER,
  "mr",
  "sir",
  "ji",
  "hi",
  "hello",
  "hey",
  "dear",
  "please",
  "kindly",
  "can",
  "could",
  "would",
  "will",
  "you",
  "tell",
  "me",
  "us",
  "let",
  "know",
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "with",
  "and",
  "or",
  "sme",
]);

function buildLocalQuestionSignature(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^message\s+from\s+[a-z .'-]{2,45}[:.]\s*/i, "")
    .replace(/\s+by\s+[a-z .'-]{2,45}$/i, "")
    .replace(/\b(today|yesterday)\s+at\s+\d{1,2}:\d{2}(\s*(am|pm))?\.?$/i, "")
    .replace(/^[a-z][a-z .'-]{1,35}:\s+/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const allWords = cleaned.split(" ").filter(Boolean);
  const coreTokens = allWords.filter((w) => (w.length >= 2 || /\d/.test(w)) && !QUESTION_FILLER_WORDS.has(w));
  const tokens = coreTokens.length > 0 ? coreTokens : allWords;
  return { key: tokens.join(" "), tokens };
}

function isQuestionAlreadyAnsweredLocally(sig, answeredList) {
  if (!sig?.key || !Array.isArray(answeredList)) return false;
  const sigSet = new Set(sig.tokens);
  for (const rec of answeredList) {
    if (!rec?.key) continue;
    if (rec.key === sig.key) return true;
    const recTokens = rec.tokens || rec.key.split(" ").filter(Boolean);
    if (recTokens.length === 0 || sig.tokens.length === 0) continue;
    let shared = 0;
    for (const t of recTokens) {
      if (sigSet.has(t)) shared++;
    }
    const maxLen = Math.max(sig.tokens.length, recTokens.length);
    if (maxLen >= 3 && shared / maxLen >= 0.8) {
      return true;
    }
  }
  return false;
}

function recordQuestionAnsweredLocally(sig, answeredList) {
  if (!sig?.key || !Array.isArray(answeredList)) return;
  if (!isQuestionAlreadyAnsweredLocally(sig, answeredList)) {
    answeredList.push({ key: sig.key, tokens: sig.tokens });
  }
}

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

  if (LOCAL_API_ONLY || !pool) {
    try {
      await fetch(`${ATLAS_API_BASE}/api/atlas/integrations/companion/meeting-state`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meetingId, fields }),
      });
    } catch (err) {
      console.warn("[TeamsJoiner] Failed to update local API meeting state:", err?.message || err);
    }
    return;
  }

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

async function evaluateUtteranceWithAtlas({
  workspaceId,
  liveMeetingId,
  speakerName,
  text,
  sourceChannel = "voice",
  roomActive = false,
  deferMarkAnswered = true,
}) {
  if (!workspaceId || !liveMeetingId || !text) return null;
  try {
    const res = await fetch(`${ATLAS_API_BASE}/api/atlas/integrations/companion/live-evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        liveMeetingId,
        speakerName,
        text,
        sourceChannel,
        roomActive,
        deferMarkAnswered,
      }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.warn("[TeamsJoiner] Cloud live-evaluate notice:", err?.message || err);
    return null;
  }
}

async function loadMeetingSessionState(workspaceId, liveMeetingId) {
  if (workspaceId && liveMeetingId) {
    try {
      const res = await fetch(
        `${ATLAS_API_BASE}/api/atlas/integrations/companion/meeting-questions?workspaceId=${encodeURIComponent(workspaceId)}&liveMeetingId=${encodeURIComponent(liveMeetingId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data === "object") return data;
      }
    } catch {}
  }
  const fallbackPolicy = await loadWorkspaceMeetingPolicy(workspaceId);
  return {
    found: false,
    effectiveMode: fallbackPolicy.defaultMode || "smart_auto",
    postDisclosure: true,
    botIntroducedAt: null,
    introSpokenText: SPOKEN_INTRO_MESSAGE,
    introChatText: DISCLOSURE_MESSAGE,
    answeredQuestions: [],
    policy: fallbackPolicy,
  };
}

async function markQuestionAnsweredWithAtlas({
  workspaceId,
  liveMeetingId,
  questionId,
  questionKey,
  questionText,
  triggerId,
  deliveryChannel,
  status = "answered",
  replyPreview,
}) {
  if (!workspaceId || !liveMeetingId) return;
  try {
    await fetch(`${ATLAS_API_BASE}/api/atlas/integrations/companion/mark-question-answered`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        liveMeetingId,
        questionId,
        questionKey,
        questionText,
        triggerId,
        deliveryChannel,
        status,
        replyPreview,
      }),
    });
  } catch (err) {
    console.warn("[TeamsJoiner] Failed to mark question answered:", err?.message || err);
  }
}

async function markBotIntroducedWithAtlas({ workspaceId, liveMeetingId, introText, deliveryChannel }) {
  if (!workspaceId || !liveMeetingId) return;
  try {
    await fetch(`${ATLAS_API_BASE}/api/atlas/integrations/companion/mark-introduced`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        liveMeetingId,
        introText,
        deliveryChannel,
      }),
    });
  } catch (err) {
    console.warn("[TeamsJoiner] Failed to record bot introduction:", err?.message || err);
  }
}

async function pollScreenShareStateWithAtlas(workspaceId, liveMeetingId) {
  if (!workspaceId || !liveMeetingId) return null;
  try {
    const res = await fetch(
      `${ATLAS_API_BASE}/api/atlas/integrations/companion/screen-share-state?workspaceId=${encodeURIComponent(workspaceId)}&liveMeetingId=${encodeURIComponent(liveMeetingId)}`,
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function ackScreenShareStateWithAtlas(workspaceId, liveMeetingId, fields) {
  if (!workspaceId || !liveMeetingId) return;
  try {
    await fetch(`${ATLAS_API_BASE}/api/atlas/integrations/companion/screen-share-ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        liveMeetingId,
        ...fields,
      }),
    });
  } catch {}
}

async function loadWorkspaceMeetingPolicy(workspaceId) {
  if (LOCAL_API_ONLY || !pool) {
    try {
      const res = await fetch(
        `${ATLAS_API_BASE}/api/atlas/integrations/companion/policy?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        return data?.policy || {};
      }
    } catch {}
    return {};
  }
  let client = null;
  try {
    client = await pool.connect();
    const res = await client.query(
      "SELECT meeting_interaction_policy FROM atlas_twin_preferences WHERE workspace_id = $1 LIMIT 1",
      [workspaceId],
    );
    return res.rows[0]?.meeting_interaction_policy || {};
  } catch {
    return {};
  } finally {
    if (client) {
      try { client.release(); } catch {}
    }
  }
}

async function recordCaptionTrigger(workspaceId, meetingId, speaker, text) {
  if (!workspaceId || !meetingId || !text || LOCAL_API_ONLY || !pool) return;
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

/**
 * Patch Chromium/Edge profile Preferences BEFORE launch so the browser NEVER pops up
 * "This site is trying to open Microsoft Teams" or silently hands off to ms-teams.exe.
 */
function disableExternalTeamsProtocolInProfile() {
  try {
    const defaultDir = path.join(PROFILE_DIR, "Default");
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, "Preferences");
    let prefs = {};
    if (fs.existsSync(prefPath)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefPath, "utf8"));
      } catch {
        prefs = {};
      }
    }

    if (!prefs.protocol_handler || typeof prefs.protocol_handler !== "object") {
      prefs.protocol_handler = {};
    }
    if (!prefs.protocol_handler.excluded_schemes || typeof prefs.protocol_handler.excluded_schemes !== "object") {
      prefs.protocol_handler.excluded_schemes = {};
    }

    // Block all Teams desktop URI schemes inside this web profile
    prefs.protocol_handler.excluded_schemes["msteams"] = true;
    prefs.protocol_handler.excluded_schemes["web+msteams"] = true;
    prefs.protocol_handler.excluded_schemes["ms-teams"] = true;
    prefs.protocol_handler.excluded_schemes["msteams-live"] = true;

    // Remove any previously saved "Always allow teams.microsoft.com to open links of this type"
    if (prefs.protocol_handler.allowed_origin_protocol_pairs) {
      delete prefs.protocol_handler.allowed_origin_protocol_pairs["https://teams.microsoft.com"];
      delete prefs.protocol_handler.allowed_origin_protocol_pairs["https://teams.live.com"];
    }

    fs.writeFileSync(prefPath, JSON.stringify(prefs), "utf8");
    console.log("[TeamsJoiner] Sanitized Edge/Chrome profile protocol_handler to suppress 'Open Microsoft Teams' dialog.");
  } catch (err) {
    console.warn("[TeamsJoiner] Could not update browser protocol preferences:", err?.message || err);
  }
}

/**
 * Fallback Windows UIA guard: if Edge/Chrome STILL displays a native OS modal dialog
 * ("This site is trying to open Microsoft Teams [Open] [Cancel]"), click Cancel immediately
 * so Playwright is never blocked.
 */
function dismissNativeBrowserProtocolDialog() {
  if (process.platform !== "win32") return Promise.resolve(false);
  const ps = String.raw`
$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$pids = @(Get-Process -Name msedge, chrome, chromium | Select-Object -ExpandProperty Id)
if ($pids.Count -eq 0) { Write-Output "NO_BROWSER"; exit 0 }

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
foreach ($w in $windows) {
  if ($pids -notcontains $w.Current.ProcessId) { continue }
  $paneCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $textCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Text
  )
  $texts = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
  $hasProtocolPrompt = $false
  foreach ($t in $texts) {
    $tn = ""
    try { $tn = [string]$t.Current.Name } catch { }
    if ($tn -match "trying to open Microsoft Teams|wants to open this application|open links of this type") {
      $hasProtocolPrompt = $true
      break
    }
  }
  if ($hasProtocolPrompt) {
    $buttons = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $paneCond)
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -eq "Cancel") {
        try {
          $inv = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $inv.Invoke()
          Write-Output "DISMISSED_CANCEL"
          exit 0
        } catch { }
      }
    }
  }
}
Write-Output "NONE"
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
      resolve(false);
    }, 6000);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("close", () => {
      clearTimeout(timer);
      const dismissed = out.includes("DISMISSED_CANCEL");
      if (dismissed) {
        console.log("[TeamsJoiner] Auto-dismissed native browser 'Open Microsoft Teams' dialog via Cancel.");
      }
      resolve(dismissed);
    });
  });
}

function loadPlaywrightChromium() {
  const candidates = [
    new URL("./node_modules/playwright-core/package.json", import.meta.url),
    new URL("../api-server/node_modules/playwright-core/package.json", import.meta.url),
    new URL("../api-server/node_modules/playwright/package.json", import.meta.url),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        const req = createRequire(cand);
        const mod = req(".");
        if (mod?.chromium) return mod.chromium;
      }
    } catch {}
  }
  for (const pkg of ["playwright-core", "playwright"]) {
    try {
      const mod = requireRoot(pkg);
      if (mod?.chromium) return mod.chromium;
    } catch {}
  }
  throw new Error(
    "Playwright browser engine (playwright-core) not found in Desktop App resources. Please ensure resources/scripts/node_modules/playwright-core is bundled.",
  );
}

async function launchPersistentBrowser(headless = false, { useRealMicrophone = false } = {}) {
  const chromium = loadPlaywrightChromium();
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  disableExternalTeamsProtocolInProfile();

  const launchArgs = [
    "--use-fake-ui-for-media-stream",
    "--disable-notifications",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=ExternalProtocolDialog",
  ];
  // Only inject a fake audio device when no real/virtual mic (e.g. VB-Cable) is configured;
  // when useRealMicrophone=true, Edge passes real VB-Cable ("CABLE Output") voice straight into Teams!
  if (!useRealMicrophone) {
    launchArgs.push("--use-fake-device-for-media-stream");
  } else {
    console.log("[TeamsJoiner] Real/Virtual Microphone routing ENABLED for Teams Web (VB-Cable / system mic active).");
  }

  const commonOpts = {
    headless,
    viewport: { width: 1280, height: 800 },
    permissions: ["microphone", "camera"],
    ignoreDefaultArgs: ["--enable-automation"],
    args: launchArgs,
  };

  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      const ctx = await chromium.launchPersistentContext(
        PROFILE_DIR,
        channel ? { ...commonOpts, channel } : commonOpts,
      );

      // Neutralize any JS attempt by teams.microsoft.com to invoke msteams:// or web+msteams://
      await ctx.addInitScript(() => {
        const isTeamsProto = (val) =>
          typeof val === "string" && /^\s*(web\+)?ms-?teams/i.test(val);

        const origOpen = window.open;
        window.open = function (url, ...rest) {
          if (isTeamsProto(url)) return null;
          return origOpen.call(this, url, ...rest);
        };

        const origSetAttr = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name, value) {
          if ((name === "src" || name === "href") && isTeamsProto(String(value))) {
            return;
          }
          return origSetAttr.call(this, name, value);
        };

        const iframeSrcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src");
        if (iframeSrcDesc && iframeSrcDesc.set) {
          Object.defineProperty(HTMLIFrameElement.prototype, "src", {
            get: iframeSrcDesc.get,
            set(v) {
              if (isTeamsProto(String(v))) return;
              return iframeSrcDesc.set.call(this, v);
            },
            configurable: true,
          });
        }

        const origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (isTeamsProto(this.href || this.getAttribute("href") || "")) return;
          return origAnchorClick.call(this);
        };
      });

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

  const prePolicy = await loadWorkspaceMeetingPolicy(workspaceId).catch(() => ({}));
  const useRealMicrophone = Boolean(
    prePolicy?.audioOutputDevice && String(prePolicy.audioOutputDevice).trim().length > 0,
  );
  const context = await launchPersistentBrowser(false, { useRealMicrophone });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto("https://teams.microsoft.com/v2/", { waitUntil: "domcontentloaded", timeout: 60000 });

  await new Promise((resolve) => {
    context.on("close", resolve);
  });
  console.log("[TeamsJoiner] Persistent Teams Web profile saved successfully!");
  await pool.end();
}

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

async function findVisibleAcrossFrames(context, selectors) {
  const targets = getAllFrames(context).filter(({ frame }) => !frame.isDetached());
  if (targets.length === 0) return null;

  const checks = [];
  for (let fi = 0; fi < targets.length; fi++) {
    const { page, frame } = targets[fi];
    for (let si = 0; si < selectors.length; si++) {
      const sel = selectors[si];
      checks.push(
        (async () => {
          try {
            const loc = frame.locator(sel).first();
            const cnt = await Promise.race([
              loc.count().catch(() => 0),
              new Promise((r) => setTimeout(() => r(0), 400)),
            ]);
            if (cnt > 0) {
              const vis = await Promise.race([
                loc.isVisible().catch(() => false),
                new Promise((r) => setTimeout(() => r(false), 400)),
              ]);
              if (vis) return { priority: si * 100 + fi, page, frame, locator: loc, selector: sel };
            }
          } catch {}
          return null;
        })(),
      );
    }
  }

  const results = await Promise.all(checks);
  const hits = results.filter(Boolean).sort((a, b) => a.priority - b.priority);
  return hits[0] || null;
}

async function inspectTeamsWebState(context) {
  const state = {
    url: "",
    title: "",
    bodySnippet: "",
    inCall: false,
    inCallSelector: null,
    hasContinueBrowser: false,
    hasDismissPrompt: false,
    hasSignIn: false,
    hasJoinNow: false,
    joinNowDisabled: false,
    hasGuestNameBox: false,
    hasErrorRetry: false,
    onLoginPage: null,
  };

  for (const p of context.pages()) {
    if (p.isClosed()) continue;
    const u = p.url();
    const uLower = u.toLowerCase();
    if (uLower.includes("login.microsoftonline.com") || uLower.includes("login.live.com")) {
      state.onLoginPage = p;
    }
    if (!state.url || uLower.includes("teams.microsoft.com")) {
      state.url = u;
      state.title = await Promise.race([
        p.title().catch(() => ""),
        new Promise((r) => setTimeout(() => r(""), 800)),
      ]);
    }
    for (const f of p.frames()) {
      if (f.isDetached()) continue;
      const res = await Promise.race([
        f
          .evaluate(() => {
            const isVis = (el) => {
              if (!el) return false;
              const style = window.getComputedStyle(el);
              if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
                return false;
              }
              const r = el.getBoundingClientRect();
              return r.width > 2 && r.height > 2;
            };
            const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 600);
            const hangup =
              document.querySelector('[data-tid="hangup-button"]') ||
              document.querySelector("#hangup-button") ||
              document.querySelector('button[aria-label*="Leave" i]');
            const inCall = Boolean(hangup && isVis(hangup));

            const joinEl =
              document.querySelector('[data-tid="prejoin-join-button"]') ||
              Array.from(document.querySelectorAll('button, [role="button"]')).find((b) =>
                /^(Join now|Join meeting)$/i.test((b.textContent || "").trim()) && isVis(b),
              );
            const hasJoinNow = Boolean(joinEl && isVis(joinEl));
            const joinNowDisabled = Boolean(
              joinEl && (joinEl.disabled || joinEl.getAttribute("aria-disabled") === "true"),
            );

            const btns = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(isVis);
            const txtList = btns.map((b) => (b.textContent || "").replace(/\s+/g, " ").trim());
            const hasContinueBrowser = txtList.some((t) => /continue on this browser|join on the web instead/i.test(t));
            const hasDismissPrompt = txtList.some((t) =>
              /^(Continue without audio or video|Continue without audio|Dismiss|Got it)$/i.test(t),
            );
            const hasSignIn = txtList.some((t) => /^Sign in$/i.test(t));
            const hasErrorRetry = txtList.some((t) => /^(Clear cache and retry|Retry)$/i.test(t));
            const guestBox = document.querySelector(
              'input[data-tid="prejoin-display-name-input"], input[placeholder*="Type your name" i]',
            );
            const hasGuestNameBox = Boolean(guestBox && isVis(guestBox));

            return {
              body,
              inCall,
              hasJoinNow,
              joinNowDisabled,
              hasContinueBrowser,
              hasDismissPrompt,
              hasSignIn,
              hasErrorRetry,
              hasGuestNameBox,
            };
          })
          .catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 1000)),
      ]);
      if (!res) continue;
      if (res.body && res.body.length > state.bodySnippet.length) state.bodySnippet = res.body;
      if (res.inCall) state.inCall = true;
      if (res.hasJoinNow) {
        state.hasJoinNow = true;
        state.joinNowDisabled = res.joinNowDisabled;
      }
      if (res.hasContinueBrowser) state.hasContinueBrowser = true;
      if (res.hasDismissPrompt) state.hasDismissPrompt = true;
      if (res.hasSignIn) state.hasSignIn = true;
      if (res.hasErrorRetry) state.hasErrorRetry = true;
      if (res.hasGuestNameBox) state.hasGuestNameBox = true;
    }
  }
  return state;
}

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

        const state = await el
          .evaluate((node) => {
            const input = node.tagName === "INPUT" ? node : node.querySelector('input[type="checkbox"]');
            const checkedProp = input ? Boolean(input.checked) : null;
            const ariaChecked = node.getAttribute("aria-checked") || (input && input.getAttribute("aria-checked"));
            const ariaPressed = node.getAttribute("aria-pressed");
            const title = (node.getAttribute("title") || "").toLowerCase();
            const ariaLabel = (node.getAttribute("aria-label") || "").toLowerCase();
            return { checkedProp, ariaChecked, ariaPressed, title, ariaLabel };
          })
          .catch(() => null);

        if (!state) continue;

        const isCurrentlyOn =
          state.checkedProp === true ||
          state.ariaChecked === "true" ||
          state.ariaPressed === "true" ||
          state.title.includes("turn camera off") ||
          state.ariaLabel.includes("turn camera off") ||
          ((state.title.includes("mute") || state.ariaLabel.includes("mute")) &&
            !state.title.includes("unmute") &&
            !state.ariaLabel.includes("unmute"));

        if (isCurrentlyOn) {
          await robustClick(el, `disable ${label}`);
        } else {
          console.log(`[TeamsJoiner] ${label} already off/muted.`);
        }
        return;
      } catch {}
    }
  };

  await tryTurnOff(
    [
      '[data-tid="toggle-video"]',
      'input[data-tid="toggle-video"]',
      '[role="switch"][aria-label*="camera" i]',
      'button[aria-label*="camera" i]',
    ],
    "camera",
  );
  await tryTurnOff(
    [
      '[data-tid="toggle-mute"]',
      'input[data-tid="toggle-mute"]',
      '[role="switch"][aria-label*="mic" i]',
      '[role="switch"][aria-label*="microphone" i]',
      'input[type="checkbox"][aria-label*="mic" i]',
      'button[aria-label*="microphone" i]',
      'button[aria-label*="mute" i]',
    ],
    "microphone",
  );
}

function addWebJoinHint(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes("teams.microsoft.com") && u.pathname.includes("/l/meetup-join/")) {
      if (!u.searchParams.has("webjoin")) {
        u.searchParams.set("webjoin", "true");
      }
      return u.toString();
    }
  } catch {}
  return url;
}

async function joinViaAuthenticatedTeamsWeb({
  meetingUrl,
  meetingId,
  workspaceId,
  ownerEmail,
  postDisclosure,
  allowDesktopFallback = true,
}) {
  const targetUrl = addWebJoinHint(meetingUrl);
  console.log(`[TeamsJoiner] Mode: teams_web_auth | Account: ${ownerEmail} | Meeting: ${targetUrl}`);
  await updateMeetingState(meetingId, {
    alarm_status: "joining",
    bot_display_name: ownerEmail,
    last_alarm_error: null,
  });

  const prePolicy = await loadWorkspaceMeetingPolicy(workspaceId).catch(() => ({}));
  const useRealMicrophone = Boolean(
    prePolicy?.audioOutputDevice && String(prePolicy.audioOutputDevice).trim().length > 0,
  );
  const context = await launchPersistentBrowser(false, { useRealMicrophone });
  try {
    const page = context.pages()[0] || (await context.newPage());
    console.log("[TeamsJoiner] Navigating Edge to Teams meeting URL...");
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch((e) => {
      console.warn("[TeamsJoiner] Initial goto notice (continuing):", e?.message || e);
    });
    console.log(`[TeamsJoiner] Loaded initial page: ${page.url()}`);

    // Immediately check & dismiss any native external protocol prompt just in case
    await page.waitForTimeout(1200);
    await dismissNativeBrowserProtocolDialog();
    console.log("[TeamsJoiner] Starting pre-join & meeting-entry monitor loop...");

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
      'button[data-tid*="hangup"]',
      'button:has-text("Leave")',
    ];

    let clickedJoin = false;
    let enteredCall = false;
    let activePage = page;
    let activeFrame = page.mainFrame();
    let loginNotified = false;
    let joinClickAttempts = 0;
    let continueBrowserClicks = 0;
    let retryClicks = 0;
    let reNavAttempts = 0;
    let loopIter = 0;
    const loopStartMs = Date.now();

    // Poll up to 120 seconds with a single lightweight DOM inspection per tick (zero CDP flood while Teams hydrates!)
    const deadlineMs = Date.now() + 120_000;
    while (Date.now() < deadlineMs) {
      await page.waitForTimeout(2500);
      loopIter++;
      const snap = await inspectTeamsWebState(context);
      if (loopIter === 1 || loopIter % 3 === 0) {
        console.log(
          `[TeamsJoiner] Poll #${loopIter} | Title: "${snap.title}" | URL: ${snap.url} | join=${snap.hasJoinNow} inCall=${snap.inCall}`,
        );
      }

      // 1. Confirm if we already entered the call or lobby
      if (snap.inCall) {
        const inCallHit = await findVisibleAcrossFrames(context, inCallOrLobbySelectors);
        activePage = inCallHit?.page || page;
        activeFrame = inCallHit?.frame || page.mainFrame();
        enteredCall = true;
        console.log(`[TeamsJoiner] Confirmed in call / lobby (matched: ${inCallHit?.selector || "hangup-button"})`);
        break;
      }
      if (
        clickedJoin &&
        /Someone in the meeting should let you in|Waiting for others to join|We've let people in the meeting know|When the meeting starts, we'll let people know you're waiting/i.test(
          snap.bodySnippet,
        )
      ) {
        activePage = page;
        activeFrame = page.mainFrame();
        enteredCall = true;
        console.log("[TeamsJoiner] Confirmed in meeting lobby / waiting room via page text.");
        break;
      }

      // 1a. Recover automatically if browser briefly hit offline/sleep error (chrome-error:// or about:blank)
      if (/^(chrome-error:|about:blank)/i.test(snap.url) && loopIter % 2 === 0 && reNavAttempts < 5) {
        reNavAttempts++;
        console.log(`[TeamsJoiner] Browser on ${snap.url} (network/sleep recovery) — retrying meeting URL (attempt ${reNavAttempts})...`);
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
        await page.waitForTimeout(2000);
        continue;
      }

      // 1b. Handle genuine Microsoft Teams Web v2 fatal error screen (NEVER click hidden background Retry buttons while booting!)
      const isGenuineTeamsError =
        snap.hasErrorRetry &&
        !snap.hasJoinNow &&
        /something went wrong|we ran into a problem|couldn't load|oops|try again later|clear cache/i.test(
          snap.bodySnippet,
        ) &&
        !/meeting join|join now|setting things up/i.test(snap.title + " " + snap.bodySnippet);
      if (isGenuineTeamsError && retryClicks < 2) {
        const clearCacheBtn = await findVisibleAcrossFrames(context, [
          'button:has-text("Clear cache and retry")',
          'button:has-text("Retry")',
        ]);
        if (clearCacheBtn) {
          console.log(`[TeamsJoiner] Teams Web v2 showed genuine error screen — clicking '${clearCacheBtn.selector}' (attempt ${retryClicks + 1})...`);
          await robustClick(clearCacheBtn.locator, "Clear cache and retry / Retry");
          retryClicks++;
          await page.waitForTimeout(4500);
          continue;
        }
      }

      // 1c. Only if >75s have elapsed stuck on plain Teams home (NOT 'Meeting join' and NOT 'setting things up'), re-navigate once
      if (
        Date.now() - loopStartMs > 75_000 &&
        /^https:\/\/teams\.microsoft\.com\/v2\/?(#\/?)?$/i.test(snap.url) &&
        !snap.hasJoinNow &&
        !/meeting join|join now|setting things up/i.test(snap.title + " " + snap.bodySnippet) &&
        !clickedJoin &&
        reNavAttempts < 2
      ) {
        reNavAttempts++;
        console.log(`[TeamsJoiner] Teams Web stayed on home >75s without opening meeting — re-navigating to meeting URL (attempt ${reNavAttempts})...`);
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
        await page.waitForTimeout(3000);
        continue;
      }

      // 2. If launcher page shows "Continue on this browser", dismiss any native dialog first then click it
      if (snap.hasContinueBrowser) {
        const browserHit = await findVisibleAcrossFrames(context, continueBrowserSelectors);
        if (browserHit) {
          if (continueBrowserClicks > 0) {
            await dismissNativeBrowserProtocolDialog();
          }
          await robustClick(browserHit.locator, "Continue on this browser");
          continueBrowserClicks++;
          await page.waitForTimeout(2500);
          continue;
        }
      }

      // 3. Handle Microsoft SSO account picker / "Stay signed in?" automatically
      const anyLoginPage = snap.onLoginPage;
      if (anyLoginPage) {
        const accountTile = anyLoginPage
          .locator(`[data-test-id="${ownerEmail}"], div[role="button"]:has-text("${ownerEmail}"), small:has-text("${ownerEmail}")`)
          .first();
        if ((await accountTile.count().catch(() => 0)) > 0 && (await accountTile.isVisible().catch(() => false))) {
          await robustClick(accountTile, `Microsoft account tile (${ownerEmail})`);
          await anyLoginPage.waitForTimeout(2500);
          continue;
        }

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

          // Wait briefly (8s) for silent corporate SSO redirect; if still on login page and ms-teams.exe is open, automatically hand off to signed-in Native Teams Desktop App so the meeting is NEVER missed!
          await anyLoginPage.waitForTimeout(8000);
          const stillOnLogin = context.pages().some((p) => {
            if (p.isClosed()) return false;
            const u = p.url().toLowerCase();
            return u.includes("login.microsoftonline.com") || u.includes("login.live.com");
          });
          if (stillOnLogin) {
            console.warn("[TeamsJoiner] Teams Web requires manual MFA/password — falling back automatically to signed-in Native Teams Desktop app!");
            await context.close().catch(() => {});
            const fallbackOk = allowDesktopFallback
              ? await tryFallbackToNativeTeamsDesktop({
                  meetingUrl,
                  meetingId,
                  workspaceId,
                  ownerEmail,
                  postDisclosure,
                  reason: "Teams Web profile needs one-time sign-in — automatically joined via your signed-in Native Teams Desktop app.",
                })
              : false;
            if (fallbackOk) return;

            await updateMeetingState(meetingId, {
              alarm_status: "failed",
              last_alarm_error:
                "Authenticated Teams Web session needs sign-in/MFA. Run setup_teams_web_login.bat once on your workstation (or keep ms-teams.exe open).",
            });
            return;
          }
        }
        continue;
      }

      // 4. Dismiss intermediate audio/video or coachmark prompts
      if (snap.hasDismissPrompt) {
        const promptHit = await findVisibleAcrossFrames(context, dismissPromptSelectors);
        if (promptHit) {
          await robustClick(promptHit.locator, promptHit.selector);
          await page.waitForTimeout(1500);
          continue;
        }
      }

      // 5. If Teams Web opened the anonymous light-meetings page ("Sign in" button visible + Join now disabled), click Sign in
      if (snap.hasSignIn && !snap.hasJoinNow && !loginNotified) {
        const signInBtn = await findVisibleAcrossFrames(context, [
          'button[data-tid="prejoin-signin-button"]',
          'button:has-text("Sign in")',
          'a:has-text("Sign in")',
        ]);
        if (signInBtn) {
          console.log("[TeamsJoiner] Teams Web opened unauthenticated pre-join ('Sign in' visible) — clicking Sign in to use corporate account...");
          await robustClick(signInBtn.locator, "Sign in");
          await page.waitForTimeout(3000);
          continue;
        }
      }

      // 6. Click pre-join "Join now" button once detected!
      if (snap.hasJoinNow) {
        if (snap.joinNowDisabled) {
          if (snap.hasGuestNameBox && !loginNotified) {
            console.warn("[TeamsJoiner] Teams Web profile is not signed in (guest name prompt shown). Checking for signed-in Teams Desktop app fallback...");
            await context.close().catch(() => {});
            const fallbackOk = allowDesktopFallback
              ? await tryFallbackToNativeTeamsDesktop({
                  meetingUrl,
                  meetingId,
                  workspaceId,
                  ownerEmail,
                  postDisclosure,
                  reason: "Teams Web profile not signed in yet — automatically switched to your signed-in Native Teams Desktop app.",
                })
              : false;
            if (fallbackOk) return;
            await updateMeetingState(meetingId, {
              alarm_status: "failed",
              last_alarm_error:
                "Teams Web profile is not signed in yet. Run setup_teams_web_login.bat once (or open ms-teams.exe and use Native Teams Desktop App mode).",
            });
            return;
          }
          console.log("[TeamsJoiner] 'Join now' visible but initializing (disabled) — waiting...");
          continue;
        }

        const joinHit = await findVisibleAcrossFrames(context, joinSelectors);
        if (!joinHit) continue;
        activePage = joinHit.page;
        activeFrame = joinHit.frame;

        console.log(`[TeamsJoiner] Found enabled Join button via '${joinHit.selector}' on ${activePage.url()}`);

        if (joinClickAttempts === 0) {
          await disableMediaBeforeJoin(activeFrame);
          await activePage.waitForTimeout(400);
        }

        await activePage.bringToFront().catch(() => {});
        const clicked = await robustClick(joinHit.locator, "Join now");
        if (clicked) {
          clickedJoin = true;
          joinClickAttempts++;
          await activePage.waitForTimeout(3000);
        }

        if (joinClickAttempts >= 2) {
          try {
            await joinHit.locator.focus();
            await activePage.keyboard.press("Enter");
          } catch {}
        }
        continue;
      }
    }

    if (!enteredCall && !clickedJoin) {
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
    console.log("[TeamsJoiner] Entered meeting room! Status updated to IN_CALL in database.");

    // If running in automated verification test mode, confirm entry and cleanly leave without spamming chat
    if (process.env.ATLAS_TEST_AUTO_LEAVE === "true") {
      await activePage.waitForTimeout(1500);
      const hangupHit = await findVisibleAcrossFrames(context, [
        '[data-tid="hangup-button"]',
        '#hangup-button',
        'button[aria-label*="Leave" i]',
        'button:has-text("Leave")',
      ]);
      if (hangupHit) {
        await robustClick(hangupHit.locator, "Leave meeting (test auto-leave)");
        await activePage.waitForTimeout(1000);
      }
      console.log("[TeamsJoiner] TEST_WEB_LEFT_CALL_CLEANLY");
      await updateMeetingState(meetingId, { bot_status: "left", left_at: new Date() });
      return;
    }

    // Ensure Chat pane is open in Teams Web (actual self-introduction is delivered once participants join!)
    try {
      const chatHit = await findVisibleAcrossFrames(context, [
        '[data-tid="chat-button"]',
        '#chat-button',
        'button[aria-label*="Chat" i]',
        'button:has-text("Chat")',
      ]);
      if (chatHit) {
        await robustClick(chatHit.locator, "Chat button");
        await activePage.waitForTimeout(1800);
      }
    } catch {}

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

    // Monitor live captions & call status until meeting ends (up to 3 hours, or auto-leave after inactivity timeout)
    const seenCaptions = new Set();
    const webSeenStems = [];
    const webBotReplyWordSets = [];
    const webPendingCaptions = new Map();
    const extractWebSigWords = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !["that", "this", "with", "from", "have", "will", "your", "what", "about", "deepak"].includes(w));
    const isWebBotEcho = (raw) => {
      const cleanRaw = String(raw || "").replace(/^[^:]{1,36}:\s+/, "").trim();
      if (/^\s*(hi\s+|hello\s+|hey\s+|dear\s+)?(mr\.?\s+)?deepak\b/i.test(cleanRaw)) return false;
      const words = extractWebSigWords(cleanRaw);
      const minW = cleanRaw.includes("?") ? 6 : 4;
      const thresh = cleanRaw.includes("?") ? 0.72 : 0.55;
      if (words.length < minW) return false;
      return webBotReplyWordSets.some((set) => {
        let hits = 0;
        for (const w of words) if (set.has(w)) hits++;
        return hits / words.length >= thresh;
      });
    };
    const normWebStem = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/^message\s+from\s+[a-z .'-]{2,40}[:.]\s*/i, "")
        .replace(/\s+by\s+[a-z .'-]{2,40}$/i, "")
        .replace(/\b(today|yesterday)\s+at\s+\d{1,2}:\d{2}\.?$/i, "")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const isWebDuplicate = (raw) => {
      const st = normWebStem(raw);
      if (!st || st.length < 8) return true;
      if (seenCaptions.has(st)) return true;
      for (const prev of webSeenStems) {
        if (prev === st) return true;
        const shorter = prev.length <= st.length ? prev : st;
        const longer = prev.length <= st.length ? st : prev;
        if (shorter.length >= 16 && longer.includes(shorter) && shorter.length >= longer.length * 0.82) {
          return true;
        }
      }
      return false;
    };
    const markWebSeen = (raw) => {
      const st = normWebStem(raw);
      if (!st || st.length < 6) return;
      seenCaptions.add(st);
      if (!webSeenStems.includes(st)) {
        webSeenStems.push(st);
        if (webSeenStems.length > 400) webSeenStems.shift();
      }
    };
    let webBaselineSeeded = false;
    let webLivePollsAfterBaseline = 0;
    const maxEndMs = Date.now() + 3 * 60 * 60 * 1000;
    const webSession = await loadMeetingSessionState(workspaceId, meetingId);
    const policy = webSession.policy || (await loadWorkspaceMeetingPolicy(workspaceId));
    const webEffectiveMode = webSession.effectiveMode || policy.defaultMode || "smart_auto";
    const webEffectiveDisclosure = webSession.found ? webSession.postDisclosure !== false : Boolean(postDisclosure);
    let webHasIntroduced = Boolean(webSession.botIntroducedAt);
    let webWaitingIntroLogged = false;
    const webAnsweredQuestions = [];
    const webLoggedSkippedAnswered = new Set();
    for (const q of webSession.answeredQuestions || []) {
      if (q && (q.status === "answered" || q.status === "deferred")) {
        const sig = buildLocalQuestionSignature(q.questionText || q.questionKey || "");
        recordQuestionAnsweredLocally(sig, webAnsweredQuestions);
      }
    }
    let resolvedWebAudioDevice = String(policy.audioOutputDevice || "").trim();
    if (!resolvedWebAudioDevice) {
      try {
        const devs = await listAudioOutputDevices();
        if (devs.some((d) => /cable input/i.test(d.name))) {
          resolvedWebAudioDevice = "CABLE Input";
          console.log("[TeamsJoiner] Auto-detected VB-Audio Virtual Cable for Teams Web -> routing cloned voice into CABLE Input.");
        }
      } catch {}
    }
    const cooldownMs = Math.max(5, Number(policy.cooldownSeconds || 15)) * 1000;
    const silenceWaitMs = Math.max(0.5, Number(policy.silencePauseSeconds || 2)) * 1000;
    const inactivityMins = policy.inactivityTimeoutMinutes === 0 ? 0 : Math.max(1, Number(policy.inactivityTimeoutMinutes ?? 10));
    const envOverrideSecs = Number(process.env.ATLAS_INACTIVITY_TIMEOUT_SECONDS || 0);
    const inactivityTimeoutMs = envOverrideSecs > 0 ? envOverrideSecs * 1000 : inactivityMins * 60 * 1000;
    let lastAutoReplyMs = 0;
    let lastCaptionActivityMs = 0;
    let lastRoomActivityMs = Date.now();
    let autoLeftDueToInactivity = false;

    const sendWebChatMessage = async (msgText) => {
      try {
        const chatHit = await findVisibleAcrossFrames(context, [
          '[data-tid="chat-button"]',
          '#chat-button',
          'button[aria-label*="Chat" i]',
        ]);
        if (chatHit) {
          const boxExisting = await findVisibleAcrossFrames(context, [
            '[data-tid="ckeditor"]',
            '[role="textbox"][aria-label*="message" i]',
            '[role="textbox"][contenteditable="true"]',
          ]);
          if (!boxExisting) {
            await robustClick(chatHit.locator, "Chat button");
            await activePage.waitForTimeout(1500);
          }
        }
        const boxHit = await findVisibleAcrossFrames(context, [
          '[data-tid="ckeditor"]',
          '[role="textbox"][aria-label*="message" i]',
          '[role="textbox"][contenteditable="true"]',
          'div[contenteditable="true"]',
        ]);
        if (boxHit) {
          await boxHit.locator.click();
          await boxHit.locator.fill(msgText);
          await boxHit.page.keyboard.press("Enter");
          console.log(`[TeamsJoiner] Sent autonomous Teams Web chat reply: ${msgText.slice(0, 80)}`);
        }
      } catch (err) {
        console.warn("[TeamsJoiner] Web chat send error:", err?.message || err);
      }
    };

    const toggleWebMute = async (wantMuted) => {
      const muteHit = await findVisibleAcrossFrames(context, [
        '[data-tid="toggle-mute"]',
        '#microphone-button',
        'button[aria-label*="Mute" i]',
        'button[aria-label*="Unmute" i]',
      ]);
      if (!muteHit) return;
      const label = ((await muteHit.locator.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
      const isCurrentlyMuted = label.includes("unmute");
      if ((wantMuted && !isCurrentlyMuted) || (!wantMuted && isCurrentlyMuted)) {
        await robustClick(muteHit.locator, wantMuted ? "Mute mic" : "Unmute mic");
      }
    };

    while (Date.now() < maxEndMs) {
      await activePage.waitForTimeout(3000);
      if (context.pages().every((p) => p.isClosed())) break;

      const endedHit = await findVisibleAcrossFrames(context, [
        'text=/You left the meeting|Call ended|Rejoin/i',
      ]);
      if (endedHit) {
        console.log("[TeamsJoiner] Detected meeting ended.");
        break;
      }

      if (inactivityTimeoutMs > 0 && Date.now() - lastRoomActivityMs >= inactivityTimeoutMs) {
        const label = envOverrideSecs > 0 ? `${envOverrideSecs} second(s)` : `${inactivityMins} minute(s)`;
        console.log(`[TeamsJoiner] No meeting activity for ${label} — auto-leaving Teams Web call cleanly.`);
        await sendWebChatMessage(
          `No meeting activity detected for ${label} — Deepak's AI Representative is leaving the call.`,
        );
        await activePage.waitForTimeout(500);
        const hangupHit = await findVisibleAcrossFrames(context, [
          '[data-tid="hangup-button"]',
          '#hangup-button',
          'button[aria-label*="Leave" i]',
          'button[aria-label*="Hang up" i]',
        ]);
        if (hangupHit) {
          await robustClick(hangupHit.locator, "Leave meeting (inactivity)");
          await activePage.waitForTimeout(1000);
        }
        autoLeftDueToInactivity = true;
        break;
      }

      const allWebCaps = [];
      const allWebChats = [];
      let webParticipantCount = 0;
      let webParticipantJoinedBanner = false;
      for (const { frame } of getAllFrames(context)) {
        try {
          const captionItems = await frame
            .locator('[data-tid="closed-captions-renderer"] [data-tid="closed-caption-text"], [data-tid*="caption" i]')
            .allTextContents()
            .catch(() => []);
          const chatItems = await frame
            .locator('[data-tid="chat-pane-message"], [data-tid="message-body"]')
            .allTextContents()
            .catch(() => []);
          allWebCaps.push(...captionItems);
          allWebChats.push(...chatItems);
          const pInfo = await frame
            .evaluate(() => {
              let count = 0;
              const rosterBtn =
                document.querySelector('[data-tid="roster-button"]') ||
                document.querySelector("#roster-button") ||
                document.querySelector('button[aria-label*="People" i], button[aria-label*="participant" i]');
              if (rosterBtn) {
                const raw = `${rosterBtn.getAttribute("aria-label") || ""} ${rosterBtn.textContent || ""}`;
                const m = raw.match(/(\d+)/);
                if (m) count = Math.max(count, Number(m[1]));
              }
              const tiles = document.querySelectorAll('[data-tid*="video-tile"], [data-tid*="participant-tile"]');
              if (tiles.length > count) count = tiles.length;
              const bodyTxt = (document.body?.innerText || "").slice(0, 2000);
              const joined = /joined the meeting/i.test(bodyTxt);
              return { count, joined };
            })
            .catch(() => ({ count: 0, joined: false }));
          if (pInfo.count > webParticipantCount) webParticipantCount = pInfo.count;
          if (pInfo.joined) webParticipantJoinedBanner = true;
        } catch {}
      }

      if (!webBaselineSeeded) {
        webBaselineSeeded = true;
        for (const c of allWebChats) markWebSeen(c);
        for (const c of allWebCaps) markWebSeen(c);
        console.log(`[TeamsJoiner] Teams Web baseline seeded (${allWebChats.length} pre-join chats, ${allWebCaps.length} captions ignored, preAnswered=${webAnsweredQuestions.length}). Monitoring for participants & NEW questions...`);
        continue;
      }
      webLivePollsAfterBaseline++;

      // Introduce the bot ONCE as soon as at least 1 other participant has joined the meeting room
      if (!webHasIntroduced) {
        const othersPresent =
          webParticipantCount >= 2 ||
          webParticipantJoinedBanner ||
          (webParticipantCount === 0 && webLivePollsAfterBaseline >= 2);
        if (!othersPresent) {
          if (!webWaitingIntroLogged) {
            webWaitingIntroLogged = true;
            console.log(
              `[TeamsJoiner] Waiting for participants to join before introducing bot (participantCount=${webParticipantCount})...`,
            );
          }
        } else {
          webHasIntroduced = true;
          const spokenIntro = webSession.introSpokenText || SPOKEN_INTRO_MESSAGE;
          const chatIntro = webSession.introChatText || DISCLOSURE_MESSAGE;
          const doVoiceIntro =
            webEffectiveMode === "voice_only" ||
            webEffectiveMode === "voice_and_chat" ||
            webEffectiveMode === "smart_auto";
          const doChatIntro =
            webEffectiveMode === "chat_only" ||
            ((webEffectiveMode === "voice_and_chat" ||
              webEffectiveMode === "smart_auto" ||
              webEffectiveMode === "listen_only") &&
              webEffectiveDisclosure);

          markWebSeen(spokenIntro);
          markWebSeen(chatIntro);
          const introWords = new Set(extractWebSigWords(`${spokenIntro} ${chatIntro}`));
          if (introWords.size >= 4) webBotReplyWordSets.push(introWords);

          console.log(
            `[TeamsJoiner] Participants present (count=${webParticipantCount}) — delivering bot self-introduction (mode=${webEffectiveMode}, voice=${doVoiceIntro}, chat=${doChatIntro})...`,
          );
          if (doChatIntro) {
            await sendWebChatMessage(chatIntro);
          }
          if (doVoiceIntro) {
            const introVoiceCfg = {
              ...policy,
              audioOutputDevice: resolvedWebAudioDevice,
            };
            await toggleWebMute(false);
            await activePage.waitForTimeout(350);
            try {
              const sp = await speakText(spokenIntro, introVoiceCfg);
              console.log(`[TeamsJoiner] Teams Web intro voice playback: ${JSON.stringify(sp)}`);
            } catch (spErr) {
              console.warn(`[TeamsJoiner] Teams Web intro voice playback notice: ${spErr?.message || spErr}`);
            }
            await activePage.waitForTimeout(250);
            await toggleWebMute(true);
            await activePage.waitForTimeout(1600);
            webPendingCaptions.clear();
            lastAutoReplyMs = Date.now();
          }
          if (doVoiceIntro || doChatIntro) {
            await markBotIntroducedWithAtlas({
              workspaceId,
              liveMeetingId: meetingId,
              introText: doVoiceIntro ? spokenIntro : chatIntro,
              deliveryChannel: doVoiceIntro && doChatIntro ? "voice_and_chat" : doVoiceIntro ? "voice" : "chat",
            });
          }
        }
      }

      // Debounce live web captions until they stabilize for 1 poll (~3s) or end with sentence punctuation
      const readyWebVoice = [];
      const seenCapKeys = new Set();
      for (const rawCap of allWebCaps) {
        const capText = (rawCap || "").replace(/\s+/g, " ").trim();
        if (capText.length < 10 || isWebDuplicate(capText)) continue;
        const k = normWebStem(capText).slice(0, 18);
        seenCapKeys.add(k);
        const prev = webPendingCaptions.get(k);
        if (!prev) {
          if (/[.?!]$/.test(capText) && capText.length >= 16) {
            readyWebVoice.push({ raw: capText, sourceChannel: "voice" });
          } else {
            webPendingCaptions.set(k, capText);
          }
        } else if (capText.length > prev.length) {
          webPendingCaptions.set(k, capText);
        } else {
          webPendingCaptions.delete(k);
          readyWebVoice.push({ raw: prev, sourceChannel: "voice" });
        }
      }
      for (const [k, v] of webPendingCaptions.entries()) {
        if (!seenCapKeys.has(k)) {
          webPendingCaptions.delete(k);
          if (!isWebDuplicate(v)) readyWebVoice.push({ raw: v, sourceChannel: "voice" });
        }
      }

      const combinedItems = [
        ...readyWebVoice,
        ...allWebChats.map((raw) => ({ raw, sourceChannel: "chat" })),
      ];
      for (const { raw, sourceChannel } of combinedItems) {
        try {
            const text = (raw || "").replace(/\s+/g, " ").trim();
            if (text.length < 10 || isWebBotEcho(text)) continue;
            const lower = text.toLowerCase();
            if (
              lower.includes("atlas ai assistant is active") ||
              lower.includes("deepak's ai representative") ||
              lower.includes("attending on deepak's behalf")
            ) {
              markWebSeen(text);
              continue;
            }
            const qSig = buildLocalQuestionSignature(text);
            if (isQuestionAlreadyAnsweredLocally(qSig, webAnsweredQuestions)) {
              markWebSeen(text);
              if (!webLoggedSkippedAnswered.has(qSig.key)) {
                webLoggedSkippedAnswered.add(qSig.key);
                console.log(`[TeamsJoiner] Skipping already-answered question: "${text.slice(0, 100)}"`);
              }
              continue;
            }
            if (isWebDuplicate(text)) continue;

            const roomActive = Date.now() - lastCaptionActivityMs < silenceWaitMs;
            lastCaptionActivityMs = Date.now();
            lastRoomActivityMs = Date.now();

            const evalRes = await evaluateUtteranceWithAtlas({
              workspaceId,
              liveMeetingId: meetingId,
              speakerName: sourceChannel === "chat" ? "Meeting Chat Participant" : "Meeting Speaker",
              text,
              sourceChannel,
              roomActive,
              deferMarkAnswered: true,
            });

            if (evalRes?.alreadyAnswered) {
              recordQuestionAnsweredLocally(qSig, webAnsweredQuestions);
              markWebSeen(text);
              continue;
            }

            if (evalRes?.triggerDetected && evalRes.replyText) {
              const gapWaitMs = Math.max(0, 2500 - (Date.now() - lastAutoReplyMs));
              if (gapWaitMs > 0) {
                await activePage.waitForTimeout(gapWaitMs);
              }
              markWebSeen(evalRes.replyText);
              const replyWords = new Set(extractWebSigWords(`${evalRes.replyText} ${evalRes.spokenText || ""}`));
              if (replyWords.size >= 4) webBotReplyWordSets.push(replyWords);
              for (const ln of String(evalRes.replyText || "").split(/\r?\n+/)) {
                if (ln.trim().length >= 16) markWebSeen(ln);
              }
              console.log(
                `[TeamsJoiner] Answering UNANSWERED question -> ${evalRes.actionDecision?.toUpperCase()} (${evalRes.decisionReason || ""})`,
              );

              const webVoiceCfg = {
                ...(evalRes.voiceConfig || policy),
                audioOutputDevice: (evalRes.voiceConfig?.audioOutputDevice || "").trim() || resolvedWebAudioDevice,
              };
              const rawWebSpoken = String(evalRes.spokenText || evalRes.replyText || "").replace(/\s+/g, " ").trim();
              const webSpoken = rawWebSpoken.length <= 700 ? rawWebSpoken : (rawWebSpoken.slice(0, 700).replace(/[^.!?]*$/, "").trim() || rawWebSpoken.slice(0, 700));

              if (evalRes.actionDecision === "speak") {
                await activePage.waitForTimeout(silenceWaitMs);
                await toggleWebMute(false);
                await activePage.waitForTimeout(350);
                try {
                  const sp = await speakText(webSpoken, webVoiceCfg);
                  console.log(`[TeamsJoiner] Teams Web voice playback result: ${JSON.stringify(sp)}`);
                } catch (spErr) {
                  console.warn(`[TeamsJoiner] Teams Web voice playback error: ${spErr?.message || spErr}`);
                }
                await activePage.waitForTimeout(250);
                await toggleWebMute(true);
                await activePage.waitForTimeout(1600);
                webPendingCaptions.clear();
                lastAutoReplyMs = Date.now();
              } else if (evalRes.actionDecision === "both") {
                await sendWebChatMessage(evalRes.replyText);
                await activePage.waitForTimeout(silenceWaitMs);
                await toggleWebMute(false);
                await activePage.waitForTimeout(350);
                try {
                  const sp = await speakText(webSpoken, webVoiceCfg);
                  console.log(`[TeamsJoiner] Teams Web voice playback result: ${JSON.stringify(sp)}`);
                } catch (spErr) {
                  console.warn(`[TeamsJoiner] Teams Web voice playback error: ${spErr?.message || spErr}`);
                }
                await activePage.waitForTimeout(250);
                await toggleWebMute(true);
                await activePage.waitForTimeout(1600);
                webPendingCaptions.clear();
                lastAutoReplyMs = Date.now();
              } else if (evalRes.actionDecision === "chat" || evalRes.actionDecision === "defer") {
                await sendWebChatMessage(evalRes.replyText);
                lastAutoReplyMs = Date.now();
              }

              // Mark question as ANSWERED only after delivery completes!
              recordQuestionAnsweredLocally(qSig, webAnsweredQuestions);
              markWebSeen(text);
              await markQuestionAnsweredWithAtlas({
                workspaceId,
                liveMeetingId: meetingId,
                questionId: evalRes.questionId,
                questionKey: evalRes.questionKey || qSig.key,
                questionText: text,
                triggerId: evalRes.triggeredAlert?.id,
                deliveryChannel:
                  evalRes.actionDecision === "speak"
                    ? "voice"
                    : evalRes.actionDecision === "both"
                      ? "voice_and_chat"
                      : evalRes.actionDecision === "defer"
                        ? "defer"
                        : "chat",
                status: evalRes.actionDecision === "defer" ? "deferred" : "answered",
                replyPreview: evalRes.replyText,
              });
              console.log(
                `[TeamsJoiner] Marked question as ${evalRes.actionDecision === "defer" ? "DEFERRED" : "ANSWERED"}: "${text.slice(0, 100)}"`,
              );
            } else {
              markWebSeen(text);
              if (!evalRes) {
                if (
                  WAKE_KEYWORDS.some((kw) => lower.includes(kw)) ||
                  lower.includes("action item") ||
                  lower.includes("assigned to")
                ) {
                  await recordCaptionTrigger(workspaceId, meetingId, "Meeting Speaker", text);
                }
              }
            }
        } catch {}
      }
    }

    await updateMeetingState(meetingId, {
      bot_status: "left",
      left_at: new Date(),
      ...(autoLeftDueToInactivity
        ? { last_alarm_error: `Auto-left call after ${inactivityMins} minute(s) of meeting inactivity.` }
        : {}),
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

async function isNativeTeamsRunning() {
  if (process.platform !== "win32") return false;
  return new Promise((resolve) => {
    const child = spawn("tasklist", ["/FO", "CSV", "/NH"], { windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("close", () => {
      const lower = out.toLowerCase();
      resolve(lower.includes("ms-teams.exe") || lower.includes("teams.exe"));
    });
    child.on("error", () => resolve(false));
  });
}

async function tryFallbackToNativeTeamsDesktop({ meetingUrl, meetingId, workspaceId, ownerEmail, postDisclosure, reason }) {
  const teamsOpen = await isNativeTeamsRunning();
  if (!teamsOpen) {
    console.warn("[TeamsJoiner] Native Teams Desktop fallback skipped: ms-teams.exe is not running.");
    return false;
  }
  console.log(`[TeamsJoiner] ${reason}`);
  await joinViaNativeTeamsDesktop({
    meetingUrl,
    meetingId,
    workspaceId,
    ownerEmail,
    postDisclosure,
    allowWebFallback: false,
  });
  return true;
}

let nativeUiaWorker = null;
let nativeUiaReqSeq = 0;

function shutdownNativeTeamsWorker() {
  if (!nativeUiaWorker) return;
  const w = nativeUiaWorker;
  nativeUiaWorker = null;
  try {
    w.child.stdin.end();
  } catch {}
  try {
    w.child.kill();
  } catch {}
}

function buildNativeTeamsWorkerScript() {
  return String.raw`
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$uiaRefs = @(
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location
)
Add-Type -ReferencedAssemblies $uiaRefs -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Automation;

public class FastPollData {
  public bool HasLocalComposer = false;
  public int ParticipantCount = 0;
  public bool ParticipantJoinedEvent = false;
  public int TotalScanned = 0;
  public List<string> Captions = new List<string>();
  public List<string> Chats = new List<string>();
  public List<string> DebugNodes = new List<string>();
}

public class AtlasCallWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, uint dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr dpiContext);

  private static readonly Regex WsRe = new Regex(@"\s+", RegexOptions.Compiled);
  private static readonly Regex DigitsRe = new Regex(@"(\d+)", RegexOptions.Compiled);
  private static readonly Regex PureDigitsRe = new Regex(@"^\d+$", RegexOptions.Compiled);
  private static readonly Regex SpeakerTitleRe = new Regex(@"^[A-Z][a-z.'-]+(\s+[A-Z][a-z.'-]+){0,2}$", RegexOptions.Compiled);
  private static readonly Regex PunctRe = new Regex(@"[.?!,:]", RegexOptions.Compiled);
  private static readonly Regex ChromeRe = new Regex(@"^(Chat|People|Raise|React|View|More|Camera|Mic|Share|Leave|Send|Close|Minimize|Maximize|Meeting chat|Last read|Type a message|Replying to external participants\.?|Turn on live captions|Show live captions|Hide live captions|Closed captions overflow menu|Live captions|Closed captions|Captions|Mute|Unmute|External|Guest|\d{1,2}:\d{2}(:\d{2})?(\s*(AM|PM))?|\d+|DP|Today|Yesterday|Deepak Paranjape|Elapsed time.*|Pinned|Recent|Unread|Draft|New chat|Search|Activity|Calendar|Calls|Files|Apps|English.*|Captions will be shown in.*)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
  private static readonly Regex IgnoreBannerRe = new Regex(@"Microsoft Teams|Kentech Group|@kentplc|Replying to external|You're muted|Your mic is muted|Press Ctrl|Ctrl\+|Alt\+|Shift\+|Atlas AI assistant is active|Deepak's AI Representative|attending on Deepak's behalf|noted that question for Deepak|Elapsed time \d|External unfamiliar|Context menu is available|Has control of production tools|video tile|camera is off|mic is off|is muted|\bis typing\.{0,3}\b|\bare typing\.{0,3}\b|,\s*(Organis[ez]er|Presenter|Attendee|Guest)[\s,]|,\s*(Muted|Unmuted)$|Closed captions overflow|Hide live captions|^Chat\s+|\(You\)$|Unread message|Message preview|Chat list|^Meeting started|^Meeting ended|were invited to the meeting|was invited to the meeting|joined the meeting|left the meeting|Recording has|Transcription has|Live captions are turned on|Spoken language|^Captions will be shown|-\s*Outlook$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
  private static readonly Regex BubbleWrapperTailRe = new Regex(@"\b(Today|Yesterday)\s+at\s+\d{1,2}:\d{2}\.?$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
  private static readonly Regex TruncPreviewRe = new Regex(@"\.\.\.(\s+by\s+[A-Za-z].*)?$", RegexOptions.Compiled);
  private static readonly Regex DomainChatFallbackRe = new Regex(@"\b(deepak|sme|piping|r6|r9|r10|5884|5333|alky|flange|valve|stress|emulsion|emulson|reactor|model|review|points|script|list|listed|update|updates|status|discuss|action item|todo|assigned to|hastelloy|hastealloy|nozzle|pump|psv|line|pipe|gasket|isometric|spec)\b|\?", RegexOptions.IgnoreCase | RegexOptions.Compiled);

  public static void WakeAllChildren(IntPtr parent) {
    UIntPtr res;
    SendMessageTimeout(parent, 0x003D, UIntPtr.Zero, (IntPtr)(-4), 2, 200, out res);
    EnumChildWindows(parent, (child, lp) => {
      UIntPtr r2;
      SendMessageTimeout(child, 0x003D, UIntPtr.Zero, (IntPtr)(-4), 2, 100, out r2);
      return true;
    }, IntPtr.Zero);
  }

  public static FastPollData FastScanElements(AutomationElement win, AutomationElementCollection callBtns, bool wantDebug) {
    var data = new FastPollData();
    if (win == null) return data;

    // 1. Extract participant count from already-fetched toolbar buttons
    if (callBtns != null) {
      var textCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text);
      for (int bi = 0; bi < callBtns.Count; bi++) {
        string bn = "";
        string ba = "";
        try {
          bn = callBtns[bi].Current.Name ?? "";
          ba = callBtns[bi].Current.AutomationId ?? "";
        } catch { continue; }
        if (ba == "roster-button" || Regex.IsMatch(bn, @"^(People|Participants|Show participants|Roster)(\s|$|\(|\d)", RegexOptions.IgnoreCase)) {
          Match m = DigitsRe.Match(bn);
          if (m.Success) {
            int n;
            if (int.TryParse(m.Groups[1].Value, out n) && n > data.ParticipantCount && n < 500) data.ParticipantCount = n;
          }
          try {
            var bKids = callBtns[bi].FindAll(TreeScope.Descendants, textCond);
            for (int ki = 0; ki < bKids.Count; ki++) {
              string kn = (bKids[ki].Current.Name ?? "").Trim();
              if (PureDigitsRe.IsMatch(kn)) {
                int n2;
                if (int.TryParse(kn, out n2) && n2 > data.ParticipantCount && n2 < 500) data.ParticipantCount = n2;
              }
            }
          } catch { }
          break;
        }
      }
    }

    // 2. Flat element CacheRequest (TreeScope.Element + AutomationElementMode.None — NEVER TreeScope.Subtree!)
    // Fetches all matching elements + 4 properties in ONE flat bulk call with zero UIAutomationCore Subtree crash risk!
    var cr = new CacheRequest();
    cr.AutomationElementMode = AutomationElementMode.None;
    cr.TreeFilter = Automation.ControlViewCondition;
    cr.TreeScope = TreeScope.Element;
    cr.Add(AutomationElement.NameProperty);
    cr.Add(AutomationElement.AutomationIdProperty);
    cr.Add(AutomationElement.ClassNameProperty);
    cr.Add(AutomationElement.ControlTypeProperty);

    var targetCond = new OrCondition(
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Custom),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document)
    );

    // Also capture Live Captions container texts cleanly using live element FindAll on caption containers first
    var capTextsSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    try {
      var capBoxCond = new OrCondition(
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Pane)
      );
      var capCr = new CacheRequest();
      capCr.AutomationElementMode = AutomationElementMode.Full;
      capCr.TreeScope = TreeScope.Element;
      capCr.Add(AutomationElement.NameProperty);
      capCr.Add(AutomationElement.AutomationIdProperty);
      capCr.Add(AutomationElement.ClassNameProperty);

      AutomationElementCollection boxes = null;
      using (capCr.Activate()) {
        boxes = win.FindAll(TreeScope.Descendants, capBoxCond);
      }
      if (boxes != null) {
        var txtOnlyCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text);
        for (int i = 0; i < boxes.Count; i++) {
          string ca = ""; string cn = ""; string cc = "";
          try {
            ca = boxes[i].Cached.AutomationId ?? "";
            cn = boxes[i].Cached.Name ?? "";
            cc = boxes[i].Cached.ClassName ?? "";
          } catch { continue; }
          if (Regex.IsMatch(ca, @"closed-caption|caption|transcript", RegexOptions.IgnoreCase) ||
              Regex.IsMatch(cn, @"^(Live captions|Closed captions|Captions)$", RegexOptions.IgnoreCase) ||
              Regex.IsMatch(cc, @"caption", RegexOptions.IgnoreCase)) {
            AutomationElementCollection cTexts = null;
            using (cr.Activate()) {
              cTexts = boxes[i].FindAll(TreeScope.Descendants, txtOnlyCond);
            }
            if (cTexts != null) {
              string curSpeaker = "";
              for (int j = 0; j < cTexts.Count; j++) {
                string ctn = ""; string cta = "";
                try {
                  ctn = WsRe.Replace(cTexts[j].Cached.Name ?? "", " ").Trim();
                  cta = cTexts[j].Cached.AutomationId ?? "";
                } catch { continue; }
                if (ctn.Length == 0 || ChromeRe.IsMatch(ctn) || IgnoreBannerRe.IsMatch(ctn)) continue;
                capTextsSeen.Add(ctn);
                if (Regex.IsMatch(cta, @"author|speaker", RegexOptions.IgnoreCase) ||
                    (!PunctRe.IsMatch(ctn) && SpeakerTitleRe.IsMatch(ctn))) {
                  curSpeaker = ctn;
                  continue;
                }
                if (ctn.Length >= 6) {
                  string lineOut = curSpeaker.Length > 0 ? (curSpeaker + ": " + ctn) : ctn;
                  if (!data.Captions.Contains(lineOut)) data.Captions.Add(lineOut);
                }
              }
            }
          }
        }
      }
    } catch { }

    AutomationElementCollection els = null;
    try {
      using (cr.Activate()) {
        els = win.FindAll(TreeScope.Descendants, targetCond);
      }
    } catch {
      return data;
    }
    if (els == null) return data;
    data.TotalScanned = els.Count;

    for (int i = 0; i < els.Count; i++) {
      string rawName = ""; string aid = ""; string cls = ""; string ctProg = "";
      ControlType ct = null;
      try {
        rawName = els[i].Cached.Name ?? "";
        aid = els[i].Cached.AutomationId ?? "";
        cls = els[i].Cached.ClassName ?? "";
        ct = els[i].Cached.ControlType;
        if (ct != null) ctProg = ct.ProgrammaticName ?? "";
      } catch { continue; }

      if (aid.Length > 0 && Regex.IsMatch(aid, @"chat-list-item|rail-|nav-|sidebar|search-box", RegexOptions.IgnoreCase)) continue;
      string name = WsRe.Replace(rawName, " ").Trim();

      if ((ct == ControlType.Edit || ct == ControlType.Document) &&
          (Regex.IsMatch(name, @"Type a message|message|chat", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(aid, @"^new-message-|ckeditor", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(cls, @"ck-editor|ckeditor", RegexOptions.IgnoreCase))) {
        data.HasLocalComposer = true;
      }

      if (name.Length == 0 || capTextsSeen.Contains(name)) continue;

      if (Regex.IsMatch(name, @"\bjoined the meeting\b", RegexOptions.IgnoreCase)) {
        data.ParticipantJoinedEvent = true;
      }
      if (data.ParticipantCount < 2 && aid.Length > 0 && Regex.IsMatch(aid, @"^(video-tile|participant-tile|calling-participant)", RegexOptions.IgnoreCase)) {
        data.ParticipantCount++;
      }
      if (wantDebug && data.DebugNodes.Count < 30 && name.Length >= 6) {
        string sub = name.Length > 100 ? name.Substring(0, 100) : name;
        data.DebugNodes.Add(ctProg + "|" + aid + "|" + cls + "|" + sub);
      }

      if (name.Length < 8 || ChromeRe.IsMatch(name) || IgnoreBannerRe.IsMatch(name) || TruncPreviewRe.IsMatch(name)) continue;
      if (ct != ControlType.Text && BubbleWrapperTailRe.IsMatch(name)) continue;

      if (Regex.IsMatch(aid, @"caption|closed-caption|transcript", RegexOptions.IgnoreCase) ||
          Regex.IsMatch(cls, @"caption", RegexOptions.IgnoreCase)) {
        if (!data.Captions.Contains(name)) data.Captions.Add(name);
      } else if (Regex.IsMatch(aid, @"message-body|chat-pane-message|content-\d|chat-message|toast", RegexOptions.IgnoreCase) ||
                 Regex.IsMatch(cls, @"message-body|chat-message", RegexOptions.IgnoreCase) ||
                 name.StartsWith("Message from ", StringComparison.OrdinalIgnoreCase)) {
        if (!data.Chats.Contains(name)) data.Chats.Add(name);
      } else if ((ct == ControlType.Text || ct == ControlType.Group) && name.Length <= 500 && DomainChatFallbackRe.IsMatch(name)) {
        if (name.IndexOf(' ') > 0 && !data.Chats.Contains(name)) {
          data.Chats.Add(name);
        }
      }
    }

    return data;
  }
}
"@
try { [AtlasCallWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { }

function Wake-Win($w, $bringFront = $false) {
  try {
    $h = [IntPtr]$w.Current.NativeWindowHandle
    if ($h -ne [IntPtr]::Zero) {
      if ($bringFront) {
        [AtlasCallWin32]::ShowWindow($h, 9) | Out-Null
        [AtlasCallWin32]::SetForegroundWindow($h) | Out-Null
      }
      [AtlasCallWin32]::WakeAllChildren($h)
    }
  } catch { }
}

function Click-El($el, $useMouse = $false) {
  $ok = $false
  if (-not $useMouse) {
    try { $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $ok = $true } catch { }
    if (-not $ok) {
      try { $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); $ok = $true } catch { }
    }
  }
  if ($useMouse -or -not $ok) {
    try {
      $rect = $el.Current.BoundingRectangle
      if (-not $rect.IsEmpty -and $rect.Width -gt 2 -and $rect.Height -gt 2) {
        [AtlasCallWin32]::SetCursorPos([int]($rect.Left + $rect.Width/2), [int]($rect.Top + $rect.Height/2)) | Out-Null
        Start-Sleep -Milliseconds 100
        [AtlasCallWin32]::mouse_event(0x0002, 0, 0, 0, 0)
        Start-Sleep -Milliseconds 50
        [AtlasCallWin32]::mouse_event(0x0004, 0, 0, 0, 0)
        $ok = $true
      }
    } catch { }
  }
  return $ok
}

$script:winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$script:btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$script:confirmedCallHwnd = [IntPtr]::Zero

function Wake-CallToolbar($win) {
  try {
    $rect = $win.Current.BoundingRectangle
    if (-not $rect.IsEmpty -and $rect.Width -gt 200 -and $rect.Height -gt 150) {
      $tx = [int]($rect.Left + ($rect.Width / 2))
      $ty = [int]($rect.Top + 68)
      [AtlasCallWin32]::SetCursorPos($tx, $ty) | Out-Null
      Start-Sleep -Milliseconds 120
      [AtlasCallWin32]::SetCursorPos($tx + 6, $ty) | Out-Null
      Start-Sleep -Milliseconds 220
    }
  } catch { }
}

function Find-ChatComposer($win) {
  $composerCond = New-Object System.Windows.Automation.OrCondition(
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document))
  )
  $eds = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $composerCond)
  foreach ($ed in $eds) {
    $en = ""; $ea = ""; $ec = ""
    try { $en = [string]$ed.Current.Name; $ea = [string]$ed.Current.AutomationId; $ec = [string]$ed.Current.ClassName } catch { }
    if ($en -match "Type a message|message|chat" -or $ea -match "^new-message-|ckeditor" -or $ec -match "ck-editor|ckeditor") {
      return $ed
    }
  }
  return $null
}

function Is-ChatButtonOpen($btns) {
  foreach ($b in $btns) {
    $bn = ""; $ba = ""
    try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
    if ($ba -eq "chat-button" -or $bn -match "^Chat(\s|$|\()") {
      try {
        $tp = $b.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        if ($tp.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) { return $true }
      } catch { }
      try {
        $sp = $b.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        if ($sp.Current.IsSelected) { return $true }
      } catch { }
      if ($bn -match "Hide conversation|Close chat") { return $true }
      return $false
    }
  }
  return $false
}

function Invoke-AtlasAction($action, $payload, $wantDebug) {
  $ErrorActionPreference = "SilentlyContinue"
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $teamsPids = @(Get-Process -Name "ms-teams", "Teams" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  if ($teamsPids.Count -eq 0) {
    return [pscustomobject]@{ inCall = $false; captions = @(); chats = @(); seenWins = @() }
  }

  # Prioritize pop-out meeting windows BEFORE the main Teams Chat/Calendar window so we find hangup-button immediately!
  $candidateWins = New-Object System.Collections.ArrayList
  $mainShellWins = New-Object System.Collections.ArrayList
  $popoutCandidate = $null
  $seenTeamsWins = @()

  foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $script:winCond)) {
    $wp = 0
    try { $wp = $w.Current.ProcessId } catch { continue }
    if ($teamsPids -notcontains $wp) { continue }
    $wn = ""
    try { $wn = [string]$w.Current.Name } catch { }
    if ($wn) { $seenTeamsWins += $wn }
    if ($wn -match "Microsoft Teams" -and $wn -notmatch "^(Chat|Activity|Calendar|Calls|Teams|Files|Meet|Meeting join|Settings)\s*\|") {
      $popoutCandidate = $w
      [void]$candidateWins.Add($w)
    } else {
      [void]$mainShellWins.Add($w)
    }
  }
  foreach ($mw in $mainShellWins) { [void]$candidateWins.Add($mw) }

  $callWin = $null
  $callWinTitle = ""
  $callBtns = $null
  $confirmedAliveWin = $null
  $btnCr = New-Object System.Windows.Automation.CacheRequest
  $btnCr.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
  $btnCr.TreeScope = [System.Windows.Automation.TreeScope]::Element
  $btnCr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $btnCr.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)

  foreach ($w in $candidateWins) {
    $wh = [IntPtr]::Zero
    $wn = ""
    try { $wh = [IntPtr]$w.Current.NativeWindowHandle; $wn = [string]$w.Current.Name } catch { }
    if ($script:confirmedCallHwnd -ne [IntPtr]::Zero -and $wh -eq $script:confirmedCallHwnd) {
      $confirmedAliveWin = $w
    }
    Wake-Win $w ($action -ne "poll")
    $btns = $null
    $scope = $btnCr.Activate()
    try {
      $btns = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
    } finally {
      if ($scope) { $scope.Dispose() }
    }
    if ($btns) {
      foreach ($b in $btns) {
        $bn = ""; $ba = ""
        try { $bn = [string]$b.Cached.Name; $ba = [string]$b.Cached.AutomationId } catch { }
        if ($ba -eq "hangup-button" -or $bn -match "^Leave(\s|$|\()") {
          $callWin = $w
          $callWinTitle = $wn
          $callBtns = $btns
          if ($wh -ne [IntPtr]::Zero) { $script:confirmedCallHwnd = $wh }
          break
        }
      }
    }
    if ($callWin) { break }
  }

  # Only use backgrounded/minimized pop-out window fallback when that exact HWND was previously confirmed to have Leave/hangup-button!
  if (-not $callWin -and $confirmedAliveWin) {
    try {
      $ph = [IntPtr]$confirmedAliveWin.Current.NativeWindowHandle
      if ($ph -ne [IntPtr]::Zero -and [AtlasCallWin32]::IsIconic($ph)) {
        [AtlasCallWin32]::ShowWindow($ph, 4) | Out-Null
        Start-Sleep -Milliseconds 250
      }
      $callWinTitle = [string]$confirmedAliveWin.Current.Name
    } catch { }
    Wake-Win $confirmedAliveWin ($action -ne "poll")
    if ($action -ne "poll") {
      Wake-CallToolbar $confirmedAliveWin
    }
    Start-Sleep -Milliseconds 200
    $callWin = $confirmedAliveWin
    $callBtns = $confirmedAliveWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
  }

  if (-not $callWin) {
    $script:confirmedCallHwnd = [IntPtr]::Zero
    return [pscustomobject]@{
      inCall = $false
      captions = @()
      chats = @()
      seenWins = @($seenTeamsWins)
    }
  }

  if ($action -eq "enable_captions") {
    Wake-Win $callWin $true
    Start-Sleep -Milliseconds 300
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "callingButtons-showMoreBtn" -or $bn -match "^More(\s|$)") {
        Click-El $b $true | Out-Null
        Start-Sleep -Milliseconds 1200
        $all = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $all) {
          $en = ""; $ea = ""
          try { $en = [string]$el.Current.Name; $ea = [string]$el.Current.AutomationId } catch { }
          if ($ea -eq "LanguageSpeechMenuControl-id" -or $en -match "Language and speech") {
            Click-El $el $true | Out-Null
            Start-Sleep -Milliseconds 900
            break
          }
        }
        $all2 = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el2 in $all2) {
          $en2 = ""; $ea2 = ""
          try { $en2 = [string]$el2.Current.Name; $ea2 = [string]$el2.Current.AutomationId } catch { }
          if ($ea2 -eq "closed-captions-button" -or $en2 -match "Show live captions|Turn on live captions") {
            $alreadyOn = $false
            try {
              $tp = $el2.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
              if ($tp.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) { $alreadyOn = $true }
            } catch { }
            if (-not $alreadyOn) { Click-El $el2 $true | Out-Null }
            return [pscustomobject]@{ captionsEnabled = $true }
          }
        }
        break
      }
    }
    return [pscustomobject]@{ captionsEnabled = $false }
  }

  if ($action -eq "leave") {
    Wake-Win $callWin $true
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "hangup-button" -or $bn -match "^Leave(\s|$|\()" -or $bn -match "Hang up") {
        Click-El $b $true | Out-Null
        return [pscustomobject]@{ left = $true }
      }
    }
    return [pscustomobject]@{ left = $false }
  }

  if ($action -eq "unmute" -or $action -eq "mute") {
    Wake-Win $callWin $true
    Start-Sleep -Milliseconds 150
    $hasMicBtn = $false
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "microphone-button" -or $bn -match "^(Mute|Unmute)") { $hasMicBtn = $true; break }
    }
    if (-not $hasMicBtn) {
      # Teams auto-hid its floating call toolbar — wake toolbar with gentle cursor hover and refresh buttons!
      Wake-CallToolbar $callWin
      $callBtns = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
    }
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($action -eq "unmute" -and (($ba -eq "microphone-button" -and $bn -match "^Unmute") -or $bn -match "^Unmute")) {
        Click-El $b $true | Out-Null
        Start-Sleep -Milliseconds 250
        $afterName = ""
        try { $afterName = [string]$b.Current.Name } catch { }
        if ($afterName -match "^Unmute") {
          [System.Windows.Forms.SendKeys]::SendWait("^+m")
          Start-Sleep -Milliseconds 250
          try { $afterName = [string]$b.Current.Name } catch { }
        }
        return [pscustomobject]@{ ok = $true; action = "unmute"; after = $afterName }
      }
      if ($action -eq "mute" -and (($ba -eq "microphone-button" -and $bn -match "^Mute") -or $bn -match "^Mute")) {
        Click-El $b $true | Out-Null
        Start-Sleep -Milliseconds 250
        $afterName = ""
        try { $afterName = [string]$b.Current.Name } catch { }
        if ($afterName -match "^Mute") {
          [System.Windows.Forms.SendKeys]::SendWait("^+m")
          Start-Sleep -Milliseconds 250
          try { $afterName = [string]$b.Current.Name } catch { }
        }
        return [pscustomobject]@{ ok = $true; action = "mute"; after = $afterName }
      }
    }
    return [pscustomobject]@{ ok = $false; reason = "already_in_target_state_or_missing_btn" }
  }

  if ($action -eq "ensure_chat_open") {
    Wake-Win $callWin $true
    Start-Sleep -Milliseconds 300
    $composer = Find-ChatComposer $callWin
    $btnOpen = Is-ChatButtonOpen $callBtns
    if ($composer -or $btnOpen) {
      return [pscustomobject]@{ chatOpened = $true; alreadyOpen = $true; hasComposer = ($null -ne $composer); btnOpen = $btnOpen }
    }
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "chat-button" -or $bn -match "^Chat(\s|$|\()") {
        Click-El $b $true | Out-Null
        Start-Sleep -Milliseconds 1800
        Wake-Win $callWin $false
        $compAfter = Find-ChatComposer $callWin
        return [pscustomobject]@{ chatOpened = $true; alreadyOpen = $false; hasComposer = ($null -ne $compAfter) }
      }
    }
    return [pscustomobject]@{ chatOpened = $false; alreadyOpen = $false }
  }

  if ($action -eq "select_mic" -and $payload) {
    Wake-Win $callWin $true
    Start-Sleep -Milliseconds 200
    $audioOptBtn = $null
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "audio-button-configure" -or $bn -match "Open audio options|Audio settings|More audio") {
        $audioOptBtn = $b
        break
      }
    }
    if (-not $audioOptBtn) {
      Wake-CallToolbar $callWin
      $callBtns = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
      foreach ($b in $callBtns) {
        $bn = ""; $ba = ""
        try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
        if ($ba -eq "audio-button-configure" -or $bn -match "Open audio options|Audio settings|More audio") {
          $audioOptBtn = $b
          break
        }
      }
    }
    if (-not $audioOptBtn) {
      return [pscustomobject]@{ switched = $false; reason = "no_audio_options_btn" }
    }
    Click-El $audioOptBtn $true | Out-Null
    Start-Sleep -Milliseconds 850
    $allOpt = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $picked = $false
    $pickedName = ""
    foreach ($el in $allOpt) {
      $en = ""; $ct = ""
      try { $en = [string]$el.Current.Name; $ct = [string]$el.Current.ControlType.ProgrammaticName } catch { continue }
      if ($en -and $en -match [regex]::Escape($payload) -and $ct -match "MenuItem|RadioButton|ListItem|Button|CheckBox") {
        Click-El $el $true | Out-Null
        $picked = $true
        $pickedName = $en
        Start-Sleep -Milliseconds 300
        break
      }
    }
    [System.Windows.Forms.SendKeys]::SendWait("{ESC}")
    Start-Sleep -Milliseconds 120
    return [pscustomobject]@{ switched = $picked; selected = $pickedName }
  }

  if ($action -eq "stop_share") {
    # Scan all Teams windows (including floating compact Presenter bar at top of screen!) ONLY for explicit "Stop sharing" / "Stop presenting" button
    foreach ($tw in $candidateWins) {
      Wake-Win $tw $true
      $tBtns = $tw.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
      foreach ($tb in $tBtns) {
        $tbn = ""; $tba = ""
        try { $tbn = [string]$tb.Current.Name; $tba = [string]$tb.Current.AutomationId } catch { }
        if ($tbn -match "^(Stop sharing|Stop presenting)" -or $tba -match "stop-sharing|stopSharing|presenter-toolbar-stop") {
          Click-El $tb $true | Out-Null
          Start-Sleep -Milliseconds 400
          return [pscustomobject]@{ stopped = $true; button = $tbn }
        }
      }
    }
    Wake-CallToolbar $callWin
    $refBtns = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
    foreach ($rb in $refBtns) {
      $rbn = ""; $rba = ""
      try { $rbn = [string]$rb.Current.Name; $rba = [string]$rb.Current.AutomationId } catch { }
      if ($rbn -match "^(Stop sharing|Stop presenting)" -or $rba -match "stop-sharing|stopSharing|presenter-toolbar-stop") {
        Click-El $rb $true | Out-Null
        Start-Sleep -Milliseconds 400
        return [pscustomobject]@{ stopped = $true; button = $rbn }
      }
    }
    return [pscustomobject]@{ stopped = $false; reason = "not_currently_sharing" }
  }

  if ($action -eq "start_window_share" -and $payload) {
    $cfg = $payload | ConvertFrom-Json
    $targetType = [string]$cfg.targetType
    $filePath = [string]$cfg.filePath
    $winMatch = [string]$cfg.windowTitleMatch

    $checkStr = "$filePath $winMatch"
    if ($checkStr -match "(?i)(outlook|project atlas|1password|bitwarden|keepass)") {
      return [pscustomobject]@{ shared = $false; reason = "Blocked by privacy guard (Outlook / Project Atlas cannot be shared)" }
    }

    $matchTitle = $winMatch
    if ($targetType -eq "file" -and $filePath) {
      if (-not (Test-Path -LiteralPath $filePath)) {
        return [pscustomobject]@{ shared = $false; reason = "Pre-selected file not found on workstation: $filePath" }
      }
      $baseName = [System.IO.Path]::GetFileNameWithoutExtension($filePath)
      $existingProc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.MainWindowTitle -match [regex]::Escape($baseName) -and $_.ProcessName -notmatch "^(OUTLOOK|ms-teams|Project Atlas)" } | Select-Object -First 1
      if (-not $existingProc) {
        Start-Process -FilePath $filePath | Out-Null
        for ($wi = 0; $wi -lt 10; $wi++) {
          Start-Sleep -Milliseconds 450
          $existingProc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.MainWindowTitle -match [regex]::Escape($baseName) -and $_.ProcessName -notmatch "^(OUTLOOK|ms-teams|Project Atlas)" } | Select-Object -First 1
          if ($existingProc) { break }
        }
      }
      if ($existingProc) {
        try { [AtlasCallWin32]::ShowWindow([IntPtr]$existingProc.MainWindowHandle, 4) | Out-Null } catch { }
        if (-not $matchTitle) { $matchTitle = [string]$existingProc.MainWindowTitle }
      } elseif (-not $matchTitle) {
        $matchTitle = $baseName
      }
    } elseif ($matchTitle) {
      $winProc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.MainWindowTitle -match [regex]::Escape($matchTitle) -and $_.ProcessName -notmatch "^(OUTLOOK|ms-teams|Project Atlas)" } | Select-Object -First 1
      if ($winProc) {
        try { [AtlasCallWin32]::ShowWindow([IntPtr]$winProc.MainWindowHandle, 4) | Out-Null } catch { }
      }
    }

    if (-not $matchTitle) {
      # When Screen-Sharing Approval is active without a pre-typed file path, pick the topmost open safe window (strictly excluding Outlook, Teams, Atlas, and password managers)
      $safeWinProc = Get-Process | Where-Object {
        $_.MainWindowHandle -ne 0 -and
        $_.MainWindowTitle -and
        ([string]$_.MainWindowTitle).Trim().Length -ge 3 -and
        $_.ProcessName -notmatch "^(OUTLOOK|ms-teams|Teams|Project Atlas Workstation|TextInputHost|ApplicationFrameHost|SystemSettings|SearchHost|ShellExperienceHost|LockApp)$" -and
        $_.MainWindowTitle -notmatch "(?i)(outlook|project atlas|microsoft teams|1password|bitwarden|keepass)"
      } | Select-Object -First 1
      if ($safeWinProc) {
        try { [AtlasCallWin32]::ShowWindow([IntPtr]$safeWinProc.MainWindowHandle, 4) | Out-Null } catch { }
        $matchTitle = ([string]$safeWinProc.MainWindowTitle).Trim()
      }
    }

    if (-not $matchTitle) {
      return [pscustomobject]@{ shared = $false; reason = "No open safe application/document window found to share (Full Desktop & Outlook remain blocked)" }
    }

    # Bring Teams call window forward and open the Share Tray
    Wake-Win $callWin $true
    Wake-CallToolbar $callWin
    $callBtns = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
    $shareBtn = $null
    foreach ($b in $callBtns) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($bn -match "^(Stop sharing|Stop presenting)") {
        return [pscustomobject]@{ shared = $true; alreadySharing = $true; windowShared = $matchTitle }
      }
      if ($ba -eq "share-button" -or $bn -match "^Share(\s|$|\()") {
        $shareBtn = $b
        break
      }
    }
    if (-not $shareBtn) {
      return [pscustomobject]@{ shared = $false; reason = "Teams Share button not found on call toolbar" }
    }

    Click-El $shareBtn $true | Out-Null
    Start-Sleep -Milliseconds 1400
    Wake-Win $callWin $true

    # STRICT WINDOW-ONLY SELECTION: NEVER click Screen / Entire screen / Desktop / Outlook!
    $forbiddenShareRe = "(?i)(^Screen$|^Screen\s+\d|Entire screen|Desktop|Display\s+\d|Outlook|Project Atlas)"
    $escapedTarget = [regex]::Escape($matchTitle)

    function Find-SpecificShareWindowTile($winRoot, $pat, $forbidPat) {
      $all = $winRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($el in $all) {
        $en = ""; $ct = ""
        try { $en = ([string]$el.Current.Name).Trim(); $ct = [string]$el.Current.ControlType.ProgrammaticName } catch { continue }
        if (-not $en -or $en -match $forbidPat) { continue }
        if ($ct -match "Button|ListItem|MenuItem|Custom|Group|RadioButton|Image" -and $en -match $pat) {
          return $el
        }
      }
      return $null
    }

    $tile = Find-SpecificShareWindowTile $callWin $escapedTarget $forbiddenShareRe
    if (-not $tile) {
      # Click the "Window" category card inside New Teams v2 Share Tray to expand individual open windows
      $trayEls = $callWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($te in $trayEls) {
        $ten = ""; $tea = ""; $tct = ""
        try { $ten = ([string]$te.Current.Name).Trim(); $tea = [string]$te.Current.AutomationId; $tct = [string]$te.Current.ControlType.ProgrammaticName } catch { continue }
        if ($tct -match "Button|ListItem|TabItem|Group|Custom" -and ($tea -match "window" -or $ten -match "^Window(s)?(\s|$|\(|\d)")) {
          Click-El $te $true | Out-Null
          Start-Sleep -Milliseconds 1000
          Wake-Win $callWin $true
          break
        }
      }
      $tile = Find-SpecificShareWindowTile $callWin $escapedTarget $forbiddenShareRe
    }

    if ($tile) {
      $pickedLabel = ""
      try { $pickedLabel = [string]$tile.Current.Name } catch { $pickedLabel = $matchTitle }
      Click-El $tile $true | Out-Null
      Start-Sleep -Milliseconds 900
      return [pscustomobject]@{ shared = $true; windowShared = $pickedLabel }
    }

    # Close Share Tray safely without sharing anything if the pre-selected window isn't open
    [System.Windows.Forms.SendKeys]::SendWait("{ESC}")
    Start-Sleep -Milliseconds 200
    return [pscustomobject]@{ shared = $false; reason = "Target window '$matchTitle' was not found in Teams Window picker" }
  }

  if ($action -eq "send_chat" -and $payload) {
    Wake-Win $callWin $true
    Start-Sleep -Milliseconds 250
    $targetWin = $callWin
    $targetEdit = Find-ChatComposer $callWin
    if (-not $targetEdit) {
      foreach ($ow in $mainShellWins) {
        $own = ""
        try { $own = [string]$ow.Current.Name } catch { }
        if ($ow.Current.NativeWindowHandle -ne $callWin.Current.NativeWindowHandle -and $own -match "Chat|Microsoft Teams") {
          Wake-Win $ow $true
          Start-Sleep -Milliseconds 250
          $ed2 = Find-ChatComposer $ow
          if ($ed2) {
            $targetWin = $ow
            $targetEdit = $ed2
            break
          }
        }
      }
    }
    if (-not $targetEdit -and -not (Is-ChatButtonOpen $callBtns)) {
      Wake-Win $callWin $true
      foreach ($b in $callBtns) {
        $bn = ""; $ba = ""
        try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
        if ($ba -eq "chat-button" -or $bn -match "^Chat(\s|$|\()") {
          Click-El $b $true | Out-Null
          Start-Sleep -Milliseconds 1800
          break
        }
      }
      Wake-Win $callWin $true
      Start-Sleep -Milliseconds 350
      $targetWin = $callWin
      $targetEdit = Find-ChatComposer $callWin
    }
    if ($targetEdit) {
      try { $targetEdit.SetFocus() } catch { }
      Click-El $targetEdit $true | Out-Null
      Start-Sleep -Milliseconds 300
      try {
        [System.Windows.Forms.Clipboard]::SetText($payload)
      } catch {
        Set-Clipboard -Value $payload
      }
      Start-Sleep -Milliseconds 100
      [System.Windows.Forms.SendKeys]::SendWait("^v")
      Start-Sleep -Milliseconds 300
      [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
      Start-Sleep -Milliseconds 200
      $postBtns = $targetWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $script:btnCond)
      foreach ($sb in $postBtns) {
        $sbn = ""; $sba = ""; $sbe = $false
        try { $sbn = [string]$sb.Current.Name; $sba = [string]$sb.Current.AutomationId; $sbe = [bool]$sb.Current.IsEnabled } catch { }
        if ($sbe -and ($sba -match "send-message|sendMessage" -or $sbn -match "^Send(\s|$|\()")) {
          Click-El $sb $true | Out-Null
          break
        }
      }
      return [pscustomobject]@{ sent = $true }
    }
    return [pscustomobject]@{ sent = $false; reason = "no_edit_box" }
  }

  # Default action: fast flat-cached UIA poll (~150-300ms inside persistent worker!)
  $pollData = [AtlasCallWin32]::FastScanElements($callWin, $callBtns, $wantDebug)
  $otherWinNames = @()
  if (-not $pollData.HasLocalComposer) {
    foreach ($ow in $mainShellWins) {
      $own = ""
      try { $own = [string]$ow.Current.Name } catch { }
      if ($ow.Current.NativeWindowHandle -ne $callWin.Current.NativeWindowHandle -and $own -match "Chat|Microsoft Teams") {
        $otherWinNames += $own
        Wake-Win $ow $false
        $sibData = [AtlasCallWin32]::FastScanElements($ow, $null, $false)
        foreach ($sc in $sibData.Chats) {
          if (-not $pollData.Chats.Contains($sc)) { [void]$pollData.Chats.Add($sc) }
        }
        $pollData.TotalScanned += $sibData.TotalScanned
        break
      }
    }
  }

  $chatArr = @($pollData.Chats)
  if ($chatArr.Count -gt 30) {
    $chatArr = $chatArr[($chatArr.Count - 30)..($chatArr.Count - 1)]
  }

  return [pscustomobject]@{
    inCall = $true
    callWinTitle = $callWinTitle
    participantCount = $pollData.ParticipantCount
    participantJoinedEvent = $pollData.ParticipantJoinedEvent
    captions = @($pollData.Captions)
    chats = @($chatArr)
    totalScanned = $pollData.TotalScanned
    hasLocalComposer = $pollData.HasLocalComposer
    teamsWins = @($otherWinNames)
    debugNodes = @($pollData.DebugNodes)
  }
}

Write-Output "@@ATLAS_WORKER_READY@@"
while ($null -ne ($inLine = [Console]::In.ReadLine())) {
  $trimmed = $inLine.Trim()
  if (-not $trimmed) { continue }
  $reqId = 0
  try {
    $req = $trimmed | ConvertFrom-Json
    $reqId = [int]$req.id
    $res = Invoke-AtlasAction ([string]$req.action) ([string]$req.payload) ([bool]$req.debug)
    $jsonOut = $res | ConvertTo-Json -Depth 4 -Compress
    Write-Output ("@@ATLAS_RES@@" + $reqId + "@@" + $jsonOut)
  } catch {
    $em = ($_.Exception.Message -replace '["\r\n\\]', ' ')
    Write-Output ('@@ATLAS_RES@@' + $reqId + '@@{"inCall":false,"workerError":"' + $em + '"}')
  }
}
`;
}

function ensureNativeTeamsWorker() {
  if (nativeUiaWorker && !nativeUiaWorker.dead) {
    return nativeUiaWorker.readyPromise;
  }

  const psFile = path.join(os.tmpdir(), `atlas_native_teams_worker_${process.pid}.ps1`);
  fs.writeFileSync(psFile, "\uFEFF" + buildNativeTeamsWorkerScript(), "utf8");

  const child = spawn(
    "powershell.exe",
    ["-STA", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psFile],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  const pending = new Map();
  let stdoutBuf = "";
  let readyResolved = false;

  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const workerObj = {
    child,
    pending,
    dead: false,
    readyPromise,
  };
  nativeUiaWorker = workerObj;

  const readyTimer = setTimeout(() => {
    if (!readyResolved) {
      readyResolved = true;
      console.warn("[TeamsJoiner] Native UIA worker startup exceeded 22s — resetting worker.");
      workerObj.dead = true;
      try { child.kill(); } catch {}
      resolveReady(null);
    }
  }, 22000);

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let nlIdx;
    while ((nlIdx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      if (line.includes("@@ATLAS_WORKER_READY@@")) {
        if (!readyResolved) {
          readyResolved = true;
          clearTimeout(readyTimer);
          console.log(`[TeamsJoiner] Persistent Native UIA worker ready (pid=${child.pid}).`);
          resolveReady(workerObj);
        }
        continue;
      }
      if (line.startsWith("@@ATLAS_RES@@")) {
        const rest = line.slice("@@ATLAS_RES@@".length);
        const sep = rest.indexOf("@@");
        if (sep > 0) {
          const id = Number(rest.slice(0, sep));
          const jsonStr = rest.slice(sep + 2);
          const waiter = pending.get(id);
          if (waiter) {
            pending.delete(id);
            clearTimeout(waiter.timer);
            try {
              const parsed = JSON.parse(jsonStr);
              if (parsed?.workerError) {
                console.warn(`[TeamsJoiner] UIA worker error on "${waiter.action}": ${parsed.workerError}`);
              }
              waiter.resolve(parsed);
            } catch (e) {
              console.warn(`[TeamsJoiner] UIA worker JSON parse notice on "${waiter.action}": ${e?.message}`);
              waiter.resolve(null);
            }
          }
        }
      }
    }
  });

  child.stderr.on("data", (d) => {
    const msg = d.toString("utf8").trim();
    if (msg) {
      console.warn(`[TeamsJoiner] UIA worker stderr: ${msg.slice(0, 260)}`);
    }
  });

  child.on("close", (code) => {
    clearTimeout(readyTimer);
    workerObj.dead = true;
    if (nativeUiaWorker === workerObj) nativeUiaWorker = null;
    if (!readyResolved) {
      readyResolved = true;
      resolveReady(null);
    }
    for (const [id, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
      pending.delete(id);
    }
    console.warn(`[TeamsJoiner] Persistent UIA worker closed (exitCode=${code}).`);
  });

  child.on("error", (err) => {
    console.warn(`[TeamsJoiner] Persistent UIA worker spawn error: ${err?.message || err}`);
  });

  return readyPromise;
}

async function runNativeTeamsAction(action, textPayload = "", extraEnv = {}) {
  const worker = await ensureNativeTeamsWorker();
  if (!worker || worker.dead) {
    console.warn(`[TeamsJoiner] Native UIA worker unavailable for action "${action}".`);
    return null;
  }
  const id = ++nativeUiaReqSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      worker.pending.delete(id);
      console.warn(`[TeamsJoiner] Native action "${action}" timed out after 15s — recycling persistent UIA worker.`);
      worker.dead = true;
      if (nativeUiaWorker === worker) nativeUiaWorker = null;
      try { worker.child.kill(); } catch {}
      resolve(null);
    }, 15000);

    worker.pending.set(id, { action, resolve, timer });
    try {
      const line = JSON.stringify({
        id,
        action,
        payload: String(textPayload || ""),
        debug: Boolean(extraEnv?.debug),
      });
      worker.child.stdin.write(line + "\n", "utf8");
    } catch (err) {
      clearTimeout(timer);
      worker.pending.delete(id);
      console.warn(`[TeamsJoiner] Failed writing to UIA worker stdin: ${err?.message || err}`);
      worker.dead = true;
      resolve(null);
    }
  });
}

async function monitorNativeTeamsInCall({ workspaceId, meetingId, postDisclosure = true }) {
  console.log("[TeamsJoiner] Starting continuous live in-call monitoring (Voice + Text Smart Auto) in ms-teams.exe...");
  const sessionState = await loadMeetingSessionState(workspaceId, meetingId);
  const policy = sessionState.policy || (await loadWorkspaceMeetingPolicy(workspaceId));
  const effectiveMode = sessionState.effectiveMode || policy.defaultMode || "smart_auto";
  const effectivePostDisclosure = sessionState.found ? sessionState.postDisclosure !== false : Boolean(postDisclosure);
  // Auto-detect VB-Audio Virtual Cable ("CABLE Input") if installed and audioOutputDevice was left blank
  let resolvedAudioDevice = String(policy.audioOutputDevice || "").trim();
  if (!resolvedAudioDevice) {
    try {
      const devs = await listAudioOutputDevices();
      const vb = devs.find((d) => /cable input/i.test(d.name));
      if (vb) {
        resolvedAudioDevice = "CABLE Input";
        console.log(`[TeamsJoiner] Auto-detected VB-Audio Virtual Cable output device: "${vb.name}" -> routing cloned voice into Teams virtual mic.`);
      }
    } catch {}
  }
  console.log(
    `[TeamsJoiner] Active Policy: effectiveMode=${effectiveMode} | voiceProvider=${policy.voiceProvider || "windows_neural_tts"} | voiceName=${policy.voiceName || "(default)"} | audioOutputDevice=${resolvedAudioDevice || "(Default Speakers)"}`,
  );
  const cooldownMs = Math.max(5, Number(policy.cooldownSeconds || 15)) * 1000;
  const silenceWaitMs = Math.max(0.5, Number(policy.silencePauseSeconds || 2)) * 1000;
  const inactivityMins = policy.inactivityTimeoutMinutes === 0 ? 0 : Math.max(1, Number(policy.inactivityTimeoutMinutes ?? 10));
  const envOverrideSecs = Number(process.env.ATLAS_INACTIVITY_TIMEOUT_SECONDS || 0);
  const inactivityTimeoutMs = envOverrideSecs > 0 ? envOverrideSecs * 1000 : inactivityMins * 60 * 1000;

  const seenUtterances = new Set();
  const seenStems = []; // Normalized alphanumeric stems for already-processed lines
  const answeredQuestionsLocal = []; // Persistent question signatures marked as ANSWERED or DEFERRED in this meeting!
  const loggedSkippedAnswered = new Set();
  for (const q of sessionState.answeredQuestions || []) {
    if (q && (q.status === "answered" || q.status === "deferred")) {
      const sig = buildLocalQuestionSignature(q.questionText || q.questionKey || "");
      recordQuestionAnsweredLocally(sig, answeredQuestionsLocal);
    }
  }
  const recentBotReplyWordSets = []; // Word sets of every spoken/typed bot reply to block Teams Live Captions self-echo!
  const pendingCaptions = new Map(); // key -> { speaker, text, stablePolls }
  const botSentPrefixes = new Set([
    DISCLOSURE_MESSAGE.toLowerCase().slice(0, 48),
    SPOKEN_INTRO_MESSAGE.toLowerCase().slice(0, 48),
    "hello everyone — deepak's ai representative",
    "hello everyone. this is deepak's ai representative",
    "attending on deepak's behalf",
    "i've noted that question for deepak",
    "i have sent an approval alert to deepak to share",
    "deepak has approved screen sharing",
    "deepak is unable to authorize screen sharing",
    "i wasn't able to reach deepak within 3 minutes",
    "understood — stopping screen sharing now",
    "deepak has stopped screen sharing",
    "atlas ai assistant is active",
    "deepak's ai representative",
  ]);
  const extractSigWords = (str) =>
    String(str || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !["that", "this", "with", "from", "have", "will", "your", "what", "about", "deepak"].includes(w));

  const isBotSpeechEcho = (rawText) => {
    const cleanRaw = String(rawText || "").replace(/^[^:]{1,36}:\s+/, "").trim();
    if (/^\s*(hi\s+|hello\s+|hey\s+|dear\s+)?(mr\.?\s+)?deepak\b/i.test(cleanRaw)) return false;
    const words = extractSigWords(cleanRaw);
    const minW = cleanRaw.includes("?") ? 6 : 4;
    const thresh = cleanRaw.includes("?") ? 0.72 : 0.55;
    if (words.length < minW) return false;
    return recentBotReplyWordSets.some((replySet) => {
      let hits = 0;
      for (const w of words) {
        if (replySet.has(w)) hits++;
      }
      return hits / words.length >= thresh;
    });
  };

  const normalizeStem = (str) =>
    String(str || "")
      .toLowerCase()
      .replace(/^message\s+from\s+[a-z .'-]{2,40}[:.]\s*/i, "")
      .replace(/\s+by\s+[a-z .'-]{2,40}$/i, "")
      .replace(/\b(today|yesterday)\s+at\s+\d{1,2}:\d{2}\.?$/i, "")
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const isAlreadySeenOrDuplicate = (rawText) => {
    const stem = normalizeStem(rawText);
    if (!stem || stem.length < 8) return true;
    if (seenUtterances.has(stem)) return true;
    for (const prev of seenStems) {
      if (prev === stem) return true;
      // Only treat as UIA wrapper duplicate when the shorter string covers >= 82% of the longer string!
      // NEVER block a 2nd/3rd question from the same person ("Message from Mangesh...") or starting with "Deepak sir what is the..."!
      const shorter = prev.length <= stem.length ? prev : stem;
      const longer = prev.length <= stem.length ? stem : prev;
      if (shorter.length >= 16 && longer.includes(shorter) && shorter.length >= longer.length * 0.82) {
        return true;
      }
    }
    return false;
  };

  const markSeen = (rawText) => {
    const stem = normalizeStem(rawText);
    if (!stem || stem.length < 6) return;
    seenUtterances.add(stem);
    if (!seenStems.includes(stem)) {
      seenStems.push(stem);
      if (seenStems.length > 400) seenStems.shift();
    }
  };

  let lastAutoReplyMs = 0;
  let botJustSpokeUntilMs = 0;
  let lastActivityMs = 0;
  let lastRoomActivityMs = Date.now();
  let autoLeftDueToInactivity = false;
  let switchedTeamsMicToCable = false;
  let missedInCallPolls = 0;
  let everConfirmedInCall = false;
  let inCallSetupDone = false;
  let baselineSeeded = false;
  let hasIntroduced = Boolean(sessionState.botIntroducedAt);
  let waitingForParticipantsLogged = false;
  let livePollsAfterBaseline = 0;
  let isCurrentlyScreenSharing = false;
  let pollCount = 0;
  const maxEndMs = Date.now() + 3 * 60 * 60 * 1000;

  const announceScreenShareNotice = async (msgText) => {
    const cleanMsg = String(msgText || "").trim();
    if (!cleanMsg) return;
    markSeen(cleanMsg.toLowerCase());
    botSentPrefixes.add(cleanMsg.toLowerCase().slice(0, 48));
    const ws = new Set(extractSigWords(cleanMsg));
    if (ws.size >= 4) recentBotReplyWordSets.push(ws);

    const doChat =
      effectiveMode === "chat_only" ||
      effectiveMode === "voice_and_chat" ||
      effectiveMode === "smart_auto";
    const doVoice =
      effectiveMode === "voice_only" ||
      effectiveMode === "voice_and_chat" ||
      effectiveMode === "smart_auto";

    if (doChat) {
      await runNativeTeamsAction("send_chat", cleanMsg);
    }
    if (doVoice) {
      await runNativeTeamsAction("unmute");
      await new Promise((r) => setTimeout(r, 300));
      try {
        await speakText(cleanMsg, { ...policy, audioOutputDevice: resolvedAudioDevice });
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
      await runNativeTeamsAction("mute");
      await drainOwnSpeechCaptions();
      lastAutoReplyMs = Date.now();
    }
  };

  const checkScreenShareLifecycle = async () => {
    const ss = await pollScreenShareStateWithAtlas(workspaceId, meetingId);
    if (!ss?.found || !ss.state) return;
    const st = ss.state;
    const cfg = ss.config;
    const label = st.targetLabel || cfg?.displayLabel || cfg?.windowTitleMatch || "the approved window";

    if (st.status === "approved") {
      lastRoomActivityMs = Date.now();
      console.log(`[TeamsJoiner] Screen-share APPROVED by ${RESOLVED_OWNER_FIRST} (via ${st.respondedVia || "remote"}) -> sharing ONLY window "${label}"...`);
      const shareRes = await runNativeTeamsAction("start_window_share", JSON.stringify(cfg || {}));
      console.log(`[TeamsJoiner] start_window_share result: ${JSON.stringify(shareRes)}`);
      if (shareRes?.shared) {
        isCurrentlyScreenSharing = true;
        await ackScreenShareStateWithAtlas(workspaceId, meetingId, {
          status: "active_sharing",
          announcedDecision: true,
          lastError: null,
        });
        await announceScreenShareNotice(`${RESOLVED_OWNER_FIRST} has approved screen sharing — presenting "${label}" on screen now.`);
      } else {
        await ackScreenShareStateWithAtlas(workspaceId, meetingId, {
          status: "failed",
          announcedDecision: true,
          lastError: shareRes?.reason || "Window share failed",
        });
        await announceScreenShareNotice(
          `${RESOLVED_OWNER_FIRST} approved screen sharing, however the pre-selected window ("${label}") could not be found on the workstation.`,
        );
      }
    } else if (st.status === "denied" && !st.announcedDecision) {
      await ackScreenShareStateWithAtlas(workspaceId, meetingId, { announcedDecision: true });
      await announceScreenShareNotice(
        `${RESOLVED_OWNER_FIRST} is unable to authorize screen sharing at the moment and will follow up directly after the meeting.`,
      );
    } else if (st.status === "expired" && !st.announcedDecision) {
      await ackScreenShareStateWithAtlas(workspaceId, meetingId, { announcedDecision: true });
      await announceScreenShareNotice(
        `I wasn't able to reach ${RESOLVED_OWNER_FIRST} within 3 minutes to authorize screen sharing — I have logged this request in the meeting notes.`,
      );
    } else if (st.status === "stop_requested") {
      console.log(`[TeamsJoiner] Stopping screen share (requested via ${st.respondedVia || "remote"})...`);
      const stopRes = await runNativeTeamsAction("stop_share");
      console.log(`[TeamsJoiner] stop_share result: ${JSON.stringify(stopRes)}`);
      isCurrentlyScreenSharing = false;
      await ackScreenShareStateWithAtlas(workspaceId, meetingId, {
        status: "stopped",
        announcedDecision: true,
      });
      if (st.respondedVia !== "participant_stop") {
        await announceScreenShareNotice(`${RESOLVED_OWNER_FIRST} has stopped screen sharing.`);
      }
    }
  };

  const drainOwnSpeechCaptions = async () => {
    botJustSpokeUntilMs = Date.now() + 14000;
    await new Promise((r) => setTimeout(r, 1800));
    const drainSnap = await runNativeTeamsAction("poll");
    if (drainSnap && Array.isArray(drainSnap.captions)) {
      for (const dc of drainSnap.captions) {
        const cleanedDc = String(dc || "").replace(/^[^:]{1,36}:\s*/, "").trim();
        if (cleanedDc) markSeen(cleanedDc);
      }
      pendingCaptions.clear();
    }
  };

  while (Date.now() < maxEndMs) {
    await new Promise((r) => setTimeout(r, 3000));
    pollCount++;
    const snap = await runNativeTeamsAction("poll", "", { debug: !baselineSeeded });
    if (!snap) {
      // Transient UIA timeout or hiccup — do NOT falsely assume the call ended!
      continue;
    }
    if (!snap.inCall) {
      missedInCallPolls++;
      // Allow up to 8 consecutive polls (24s) of confirmed window-gone before exiting (10 polls = 30s during initial connect)
      const exitThreshold = everConfirmedInCall ? 8 : 10;
      if (missedInCallPolls === 1 || missedInCallPolls === exitThreshold) {
        console.log(`[TeamsJoiner] Poll missed inCall (${missedInCallPolls}/${exitThreshold}) | seenWins=${JSON.stringify(snap.seenWins || [])}`);
      }
      if (missedInCallPolls >= exitThreshold) {
        console.log("[TeamsJoiner] Native Teams call ended (meeting window & Leave button no longer present).");
        break;
      }
      continue;
    }
    missedInCallPolls = 0;
    everConfirmedInCall = true;
    if (baselineSeeded && pollCount % 10 === 0) {
      console.log(
        `[TeamsJoiner] Heartbeat (poll #${pollCount}): inCall=true participants=${snap.participantCount || 0} introduced=${hasIntroduced} answered=${answeredQuestionsLocal.length} scanned=${snap.totalScanned || 0} captions=${(snap.captions || []).length} chats=${(snap.chats || []).length}`,
      );
    }

    // Wait until Teams has ACTUALLY entered the meeting room (inCall=true) before opening Chat, enabling Live Captions, and selecting CABLE Output mic!
    if (!inCallSetupDone) {
      inCallSetupDone = true;
      console.log("[TeamsJoiner] Confirmed LIVE inside Teams Desktop call! Ensuring Chat pane, Live Captions & Virtual Mic...");
      if (/cable input/i.test(resolvedAudioDevice)) {
        const micRes = await runNativeTeamsAction("select_mic", "CABLE Output");
        console.log(`[TeamsJoiner] Teams mic auto-select (CABLE Output): ${JSON.stringify(micRes)}`);
        if (micRes?.switched) switchedTeamsMicToCable = true;
      }
      const chatOpenRes = await runNativeTeamsAction("ensure_chat_open");
      console.log(`[TeamsJoiner] Chat pane ensure result: ${JSON.stringify(chatOpenRes)}`);
      let capRes = await runNativeTeamsAction("enable_captions");
      if (!capRes?.captionsEnabled) {
        await new Promise((r) => setTimeout(r, 1500));
        capRes = await runNativeTeamsAction("enable_captions");
      }
      console.log(`[TeamsJoiner] Live captions enable result: ${JSON.stringify(capRes)}`);
      continue;
    }

    // CRITICAL: On the very first live poll, seed ALL historical pre-join chat messages as already-seen
    // so the bot NEVER replies to old questions/messages from earlier meetings!
    if (!baselineSeeded) {
      baselineSeeded = true;
      for (const oldChat of snap.chats || []) {
        markSeen(oldChat);
      }
      for (const oldCap of snap.captions || []) {
        markSeen(oldCap);
      }
      console.log(
        `[TeamsJoiner] Live Poll #1 baseline seeded (win="${snap.callWinTitle || ""}"; ignored ${(snap.chats || []).length} historical pre-join chat item(s) & ${(snap.captions || []).length} caption(s); preAnswered=${answeredQuestionsLocal.length}; participants=${snap.participantCount || 0}; hasLocalComposer=${snap.hasLocalComposer}). Monitoring for participants & NEW questions...`,
      );
      continue;
    }
    livePollsAfterBaseline++;

    // PARTICIPANT-JOIN BOT SELF-INTRODUCTION (strictly ONCE per meeting as soon as >=1 other participant is in the room!)
    if (!hasIntroduced) {
      const pCount = Number(snap.participantCount || 0);
      const othersJoined =
        pCount >= 2 ||
        Boolean(snap.participantJoinedEvent) ||
        (pCount === 0 && livePollsAfterBaseline >= 2);

      if (!othersJoined) {
        if (!waitingForParticipantsLogged) {
          waitingForParticipantsLogged = true;
          console.log(
            `[TeamsJoiner] Bot is alone in the meeting room (participantCount=${pCount}) — waiting for participants to join before introducing itself...`,
          );
        }
      } else {
        hasIntroduced = true;
        lastRoomActivityMs = Date.now();
        const spokenIntro = sessionState.introSpokenText || SPOKEN_INTRO_MESSAGE;
        const chatIntro = sessionState.introChatText || DISCLOSURE_MESSAGE;
        const doVoiceIntro =
          effectiveMode === "voice_only" ||
          effectiveMode === "voice_and_chat" ||
          effectiveMode === "smart_auto";
        const doChatIntro =
          effectiveMode === "chat_only" ||
          ((effectiveMode === "voice_and_chat" ||
            effectiveMode === "smart_auto" ||
            effectiveMode === "listen_only") &&
            effectivePostDisclosure);

        markSeen(spokenIntro.toLowerCase());
        markSeen(chatIntro.toLowerCase());
        botSentPrefixes.add(spokenIntro.toLowerCase().slice(0, 48));
        botSentPrefixes.add(chatIntro.toLowerCase().slice(0, 48));
        const introWordSet = new Set(extractSigWords(`${spokenIntro} ${chatIntro}`));
        if (introWordSet.size >= 4) {
          recentBotReplyWordSets.push(introWordSet);
        }

        console.log(
          `[TeamsJoiner] Participants joined (participantCount=${pCount}, joinedEvent=${Boolean(snap.participantJoinedEvent)}) — introducing bot once (mode=${effectiveMode}, voice=${doVoiceIntro}, chat=${doChatIntro})...`,
        );

        if (doChatIntro) {
          const introChatRes = await runNativeTeamsAction("send_chat", chatIntro);
          console.log(`[TeamsJoiner] Intro chat result: ${JSON.stringify(introChatRes)}`);
        }
        if (doVoiceIntro) {
          const introVoiceCfg = {
            ...policy,
            audioOutputDevice: resolvedAudioDevice,
          };
          const unmuteRes = await runNativeTeamsAction("unmute");
          console.log(`[TeamsJoiner] Intro unmute result: ${JSON.stringify(unmuteRes)}`);
          await new Promise((r) => setTimeout(r, 350));
          try {
            const sp = await speakText(spokenIntro, introVoiceCfg);
            console.log(`[TeamsJoiner] Intro voice playback result: ${JSON.stringify(sp)}`);
          } catch (spErr) {
            console.warn(`[TeamsJoiner] Intro voice playback error (non-fatal): ${spErr?.message || spErr}`);
          }
          await new Promise((r) => setTimeout(r, 250));
          const muteRes = await runNativeTeamsAction("mute");
          console.log(`[TeamsJoiner] Intro mute result: ${JSON.stringify(muteRes)}`);
          await drainOwnSpeechCaptions();
          lastAutoReplyMs = Date.now();
        }
        if (doVoiceIntro || doChatIntro) {
          await markBotIntroducedWithAtlas({
            workspaceId,
            liveMeetingId: meetingId,
            introText: doVoiceIntro ? spokenIntro : chatIntro,
            deliveryChannel: doVoiceIntro && doChatIntro ? "voice_and_chat" : doVoiceIntro ? "voice" : "chat",
          });
        }
      }
    }

    // Buffer live voice captions until they stop growing for 1 poll cycle (~3s) or end with sentence punctuation
    const readyVoiceItems = [];
    const seenCapKeysThisPoll = new Set();
    for (const rawCap of snap.captions || []) {
      let capSpeaker = "Meeting Speaker";
      let capText = String(rawCap || "").replace(/\s+/g, " ").trim();
      const colonIdx = capText.indexOf(":");
      if (colonIdx > 1 && colonIdx < 36 && /^[A-Za-z][A-Za-z .'-]+$/.test(capText.slice(0, colonIdx))) {
        capSpeaker = capText.slice(0, colonIdx).trim();
        capText = capText.slice(colonIdx + 1).trim();
      }
      if (capText.length < 8 || isAlreadySeenOrDuplicate(capText) || isBotSpeechEcho(capText)) {
        markSeen(capText);
        continue;
      }
      // If Teams Live Captions attributes this caption to Deepak's own Teams account right after the bot spoke over CABLE Output, ignore as self-echo!
      if (Date.now() < botJustSpokeUntilMs && capSpeaker.toLowerCase().includes("deepak")) {
        markSeen(capText);
        continue;
      }
      const capKey = `${capSpeaker.toLowerCase()}:::${normalizeStem(capText).slice(0, 18)}`;
      seenCapKeysThisPoll.add(capKey);
      const prev = pendingCaptions.get(capKey);
      if (!prev) {
        if (/[.?!]$/.test(capText) && capText.length >= 16) {
          readyVoiceItems.push({ speakerName: capSpeaker, text: capText, sourceChannel: "voice" });
        } else {
          pendingCaptions.set(capKey, { speakerName: capSpeaker, text: capText, stablePolls: 0 });
        }
      } else if (capText.length > prev.text.length) {
        // Still actively speaking — keep accumulating!
        pendingCaptions.set(capKey, { speakerName: capSpeaker, text: capText, stablePolls: 0 });
      } else {
        // Text stopped growing -> ready to evaluate!
        pendingCaptions.delete(capKey);
        readyVoiceItems.push({ speakerName: capSpeaker, text: prev.text, sourceChannel: "voice" });
      }
    }
    // Flush any pending caption that scrolled out of Teams's caption box
    for (const [k, v] of pendingCaptions.entries()) {
      if (!seenCapKeysThisPoll.has(k)) {
        pendingCaptions.delete(k);
        if (!isAlreadySeenOrDuplicate(v.text)) {
          readyVoiceItems.push({ speakerName: v.speakerName, text: v.text, sourceChannel: "voice" });
        }
      }
    }

    const incoming = [
      ...readyVoiceItems,
      ...(snap.chats || []).map((text) => ({ speakerName: null, text, sourceChannel: "chat" })),
    ];

    let callEndedMidLoop = false;
    for (const item of incoming) {
      let clean = String(item.text || "").replace(/\s+/g, " ").trim();
      let speakerName = item.speakerName || "Meeting Participant";
      const msgFromMatch = clean.match(/^Message\s+from\s+([A-Za-z][A-Za-z .'-]{1,40})[:.]\s+(.+)$/i);
      if (msgFromMatch) {
        speakerName = msgFromMatch[1].trim();
        clean = msgFromMatch[2].trim();
      }
      const byMatch = clean.match(/^(.+?)\s+by\s+([A-Za-z][A-Za-z .'-]{1,40})$/);
      if (byMatch) {
        clean = byMatch[1].trim();
        speakerName = byMatch[2].trim();
      }
      if (clean.length < 8) continue;
      // Reject live typing indicators ("Deepak Paranjape is typing"), stage roster tiles ("Deepak Paranjape, Organiser, Muted"), and caption menus
      if (
        /\b(is typing\.{0,3}|are typing\.{0,3}|closed captions overflow|hide live captions|show live captions)\b/i.test(clean) ||
        /,\s*(organis[ez]er|presenter|attendee|guest|external)[\s,]*(muted|unmuted)?$/i.test(clean) ||
        /,\s*(muted|unmuted)$/i.test(clean) ||
        /^calendar\s*-\s*.*-\s*outlook$/i.test(clean)
      ) {
        markSeen(clean);
        continue;
      }
      if (item.sourceChannel === "voice" && isBotSpeechEcho(clean)) {
        console.log(`[TeamsJoiner] Filtered bot's own Live Caption echo: "${clean.slice(0, 90)}"`);
        markSeen(clean);
        continue;
      }

      // Never reply to the bot's OWN previously sent messages / disclosure notes
      // Never use pfx.includes(shortQuestion), and never block human prompts directly addressing "Deepak..."!
      const cleanLower = clean.toLowerCase();
      const isHumanAddressingDeepak =
        /^\s*(hi\s+|hello\s+|hey\s+|dear\s+)?(mr\.?\s+)?deepak\b/i.test(clean) &&
        !cleanLower.includes("deepak's ai representative");
      let isOwnBotEcho = false;
      if (!isHumanAddressingDeepak) {
        for (const pfx of botSentPrefixes) {
          if (pfx && pfx.length >= 18 && cleanLower.includes(pfx)) {
            isOwnBotEcho = true;
            break;
          }
        }
      }
      if (isOwnBotEcho) {
        markSeen(clean);
        continue;
      }

      // 1. SKIP ALREADY-ANSWERED QUESTIONS: while checking messages, skip any question already marked as ANSWERED
      const qSig = buildLocalQuestionSignature(clean);
      if (isQuestionAlreadyAnsweredLocally(qSig, answeredQuestionsLocal)) {
        markSeen(clean);
        if (!loggedSkippedAnswered.has(qSig.key)) {
          loggedSkippedAnswered.add(qSig.key);
          console.log(`[TeamsJoiner] Skipping already-answered question: "${clean.slice(0, 110)}"`);
        }
        continue;
      }

      // 2. Skip non-question statements that were already logged to meeting notes on an earlier poll
      if (isAlreadySeenOrDuplicate(clean)) continue;

      // If a participant speaks or types before the roster badge refreshed from 1 -> 2, introduce once first!
      if (!hasIntroduced) {
        hasIntroduced = true;
        const spokenIntro = sessionState.introSpokenText || SPOKEN_INTRO_MESSAGE;
        const chatIntro = sessionState.introChatText || DISCLOSURE_MESSAGE;
        const doVoiceIntro =
          effectiveMode === "voice_only" ||
          effectiveMode === "voice_and_chat" ||
          effectiveMode === "smart_auto";
        const doChatIntro =
          effectiveMode === "chat_only" ||
          ((effectiveMode === "voice_and_chat" ||
            effectiveMode === "smart_auto" ||
            effectiveMode === "listen_only") &&
            effectivePostDisclosure);
        markSeen(spokenIntro.toLowerCase());
        markSeen(chatIntro.toLowerCase());
        const introWordSet = new Set(extractSigWords(`${spokenIntro} ${chatIntro}`));
        if (introWordSet.size >= 4) recentBotReplyWordSets.push(introWordSet);
        if (doChatIntro) await runNativeTeamsAction("send_chat", chatIntro);
        if (doVoiceIntro) {
          await runNativeTeamsAction("unmute");
          await new Promise((r) => setTimeout(r, 350));
          try {
            await speakText(spokenIntro, { ...policy, audioOutputDevice: resolvedAudioDevice });
          } catch {}
          await new Promise((r) => setTimeout(r, 250));
          await runNativeTeamsAction("mute");
          await drainOwnSpeechCaptions();
          lastAutoReplyMs = Date.now();
        }
        if (doVoiceIntro || doChatIntro) {
          await markBotIntroducedWithAtlas({
            workspaceId,
            liveMeetingId: meetingId,
            introText: doVoiceIntro ? spokenIntro : chatIntro,
            deliveryChannel: doVoiceIntro && doChatIntro ? "voice_and_chat" : doVoiceIntro ? "voice" : "chat",
          });
        }
      }

      console.log(`[TeamsJoiner] Captured NEW [${item.sourceChannel}] (${speakerName}): "${clean.slice(0, 140)}"`);

      const roomActive = Date.now() - lastActivityMs < silenceWaitMs;
      lastActivityMs = Date.now();
      lastRoomActivityMs = Date.now();

      const evalRes = await evaluateUtteranceWithAtlas({
        workspaceId,
        liveMeetingId: meetingId,
        speakerName,
        text: clean,
        sourceChannel: item.sourceChannel,
        roomActive,
        deferMarkAnswered: true,
      });

      console.log(
        `[TeamsJoiner] Evaluate result: trigger=${Boolean(evalRes?.triggerDetected)} alreadyAnswered=${Boolean(evalRes?.alreadyAnswered)} decision=${evalRes?.actionDecision || "none"} replyLen=${evalRes?.replyText?.length || 0}`,
      );

      if (evalRes?.alreadyAnswered) {
        recordQuestionAnsweredLocally(qSig, answeredQuestionsLocal);
        markSeen(clean);
        continue;
      }

      if (!evalRes || !evalRes.triggerDetected || !evalRes.replyText) {
        // Non-trigger meeting discussion -> logged for MOM notes; mark seen so we don't re-ingest it on future polls
        markSeen(clean);
        continue;
      }

      // NEVER drop a 2nd or 3rd distinct unanswered question due to cooldown!
      // Instead, pause briefly if the bot just finished speaking to the previous question, then answer this unanswered question too!
      const minInterAnswerGapMs = 2500;
      const elapsedSinceLastReply = Date.now() - lastAutoReplyMs;
      if (lastAutoReplyMs > 0 && elapsedSinceLastReply < minInterAnswerGapMs) {
        const waitMs = minInterAnswerGapMs - elapsedSinceLastReply;
        console.log(`[TeamsJoiner] Queuing next unanswered question after ${waitMs}ms breath pause...`);
        await new Promise((r) => setTimeout(r, waitMs));
      }

      const replyNorm = evalRes.replyText.replace(/\s+/g, " ").trim().toLowerCase();
      markSeen(replyNorm);
      botSentPrefixes.add(replyNorm.slice(0, 48));
      const replyWordSet = new Set(extractSigWords(`${evalRes.replyText} ${evalRes.spokenText || ""}`));
      if (replyWordSet.size >= 4) {
        recentBotReplyWordSets.push(replyWordSet);
        if (recentBotReplyWordSets.length > 30) recentBotReplyWordSets.shift();
      }
      // Register every paragraph/line of multi-line bot replies so UIA never re-reads later paragraphs of our own message!
      for (const line of String(evalRes.replyText || "").split(/\r?\n+/)) {
        const cleanLine = line.replace(/\s+/g, " ").trim().toLowerCase();
        if (cleanLine.length >= 16) {
          markSeen(cleanLine);
          botSentPrefixes.add(cleanLine.slice(0, 42));
        }
      }
      console.log(
        `[TeamsJoiner] Answering UNANSWERED question -> ${evalRes.actionDecision?.toUpperCase()} | Reason: ${evalRes.decisionReason || ""}`,
      );

      const effectiveVoiceCfg = {
        ...(evalRes.voiceConfig || policy),
        audioOutputDevice: (evalRes.voiceConfig?.audioOutputDevice || "").trim() || resolvedAudioDevice,
      };

      let replyDeliveredOk = false;
      if (evalRes.actionDecision === "speak") {
        await new Promise((r) => setTimeout(r, silenceWaitMs));
        const unmuteRes = await runNativeTeamsAction("unmute");
        console.log(`[TeamsJoiner] Teams mic unmute result: ${JSON.stringify(unmuteRes)}`);
        if (unmuteRes && unmuteRes.inCall === false) {
          callEndedMidLoop = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 350));
        try {
          const rawSpoken = String(evalRes.spokenText || evalRes.replyText || "").replace(/\s+/g, " ").trim();
          const spoken = rawSpoken.length <= 700 ? rawSpoken : (rawSpoken.slice(0, 700).replace(/[^.!?]*$/, "").trim() || rawSpoken.slice(0, 700));
          const sp = await speakText(spoken, effectiveVoiceCfg);
          console.log(`[TeamsJoiner] Voice playback result: ${JSON.stringify(sp)}`);
          replyDeliveredOk = Boolean(sp?.ok !== false);
        } catch (spErr) {
          console.warn(`[TeamsJoiner] Voice playback error (non-fatal): ${spErr?.message || spErr}`);
        }
        await new Promise((r) => setTimeout(r, 250));
        const muteRes = await runNativeTeamsAction("mute");
        console.log(`[TeamsJoiner] Teams mic mute result: ${JSON.stringify(muteRes)}`);
        await drainOwnSpeechCaptions();
        lastAutoReplyMs = Date.now();
      } else if (evalRes.actionDecision === "both") {
        const sent = await runNativeTeamsAction("send_chat", evalRes.replyText);
        console.log(`[TeamsJoiner] Chat send result: ${JSON.stringify(sent)}`);
        if (sent && sent.inCall === false) {
          callEndedMidLoop = true;
          break;
        }
        if (sent?.sent) replyDeliveredOk = true;
        await new Promise((r) => setTimeout(r, silenceWaitMs));
        const unmuteRes = await runNativeTeamsAction("unmute");
        console.log(`[TeamsJoiner] Teams mic unmute result: ${JSON.stringify(unmuteRes)}`);
        if (unmuteRes && unmuteRes.inCall === false) {
          callEndedMidLoop = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 350));
        try {
          const rawSpoken = String(evalRes.spokenText || evalRes.replyText || "").replace(/\s+/g, " ").trim();
          const spoken = rawSpoken.length <= 700 ? rawSpoken : (rawSpoken.slice(0, 700).replace(/[^.!?]*$/, "").trim() || rawSpoken.slice(0, 700));
          const sp = await speakText(spoken, effectiveVoiceCfg);
          console.log(`[TeamsJoiner] Voice playback result: ${JSON.stringify(sp)}`);
          if (sp?.ok !== false) replyDeliveredOk = true;
        } catch (spErr) {
          console.warn(`[TeamsJoiner] Voice playback error (non-fatal): ${spErr?.message || spErr}`);
        }
        await new Promise((r) => setTimeout(r, 250));
        const muteRes = await runNativeTeamsAction("mute");
        console.log(`[TeamsJoiner] Teams mic mute result: ${JSON.stringify(muteRes)}`);
        await drainOwnSpeechCaptions();
        lastAutoReplyMs = Date.now();
      } else if (evalRes.actionDecision === "chat" || evalRes.actionDecision === "defer") {
        const sent = await runNativeTeamsAction("send_chat", evalRes.replyText);
        console.log(`[TeamsJoiner] Chat send result: ${JSON.stringify(sent)}`);
        if (sent && sent.inCall === false) {
          callEndedMidLoop = true;
          break;
        }
        replyDeliveredOk = Boolean(sent?.sent);
        lastAutoReplyMs = Date.now();
      }

      // 3. ONCE ANSWERED -> MARK QUESTION AS ANSWERED so future polls skip it permanently!
      if (replyDeliveredOk || !callEndedMidLoop) {
        recordQuestionAnsweredLocally(qSig, answeredQuestionsLocal);
        markSeen(clean);
        const markedStatus = evalRes.actionDecision === "defer" ? "deferred" : "answered";
        await markQuestionAnsweredWithAtlas({
          workspaceId,
          liveMeetingId: meetingId,
          questionId: evalRes.questionId,
          questionKey: evalRes.questionKey || qSig.key,
          questionText: clean,
          triggerId: evalRes.triggeredAlert?.id,
          deliveryChannel:
            evalRes.actionDecision === "speak"
              ? "voice"
              : evalRes.actionDecision === "both"
                ? "voice_and_chat"
                : evalRes.actionDecision === "defer"
                  ? "defer"
                  : "chat",
          status: markedStatus,
          replyPreview: evalRes.replyText,
        });
        console.log(`[TeamsJoiner] Marked question as ${markedStatus.toUpperCase()}: "${clean.slice(0, 110)}"`);
      }
    }
    if (callEndedMidLoop) {
      console.log("[TeamsJoiner] Native Teams call ended mid-reply — stopping monitor cleanly.");
      break;
    }

    // Check screen-share approval / 3-minute timeout / remote stop state on every live poll
    await checkScreenShareLifecycle();

    // Check inactivity auto-leave threshold after scanning incoming utterances
    if (inactivityTimeoutMs > 0 && Date.now() - lastRoomActivityMs >= inactivityTimeoutMs) {
      const label = envOverrideSecs > 0 ? `${envOverrideSecs} second(s)` : `${inactivityMins} minute(s)`;
      console.log(`[TeamsJoiner] No meeting activity for ${label} — auto-leaving native Teams call cleanly.`);
      if (isCurrentlyScreenSharing) {
        await runNativeTeamsAction("stop_share");
      }
      if (switchedTeamsMicToCable) {
        const restoreRes = await runNativeTeamsAction("select_mic", "Digital Microphone");
        console.log(`[TeamsJoiner] Restored normal Teams microphone before leaving: ${JSON.stringify(restoreRes)}`);
      }
      await runNativeTeamsAction(
        "send_chat",
        `No meeting activity detected for ${label} — Deepak's AI Representative is leaving the call.`,
      );
      await new Promise((r) => setTimeout(r, 500));
      const leftRes = await runNativeTeamsAction("leave");
      console.log(`[TeamsJoiner] Inactivity leave result: ${JSON.stringify(leftRes)}`);
      autoLeftDueToInactivity = true;
      break;
    }
  }

  shutdownNativeTeamsWorker();
  await updateMeetingState(meetingId, {
    bot_status: "left",
    left_at: new Date(),
    ...(autoLeftDueToInactivity
      ? { last_alarm_error: `Auto-left call after ${inactivityMins} minute(s) of meeting inactivity.` }
      : {}),
  });
}

async function joinViaNativeTeamsDesktop({
  meetingUrl,
  meetingId,
  workspaceId,
  ownerEmail,
  postDisclosure,
  allowWebFallback = true,
}) {
  console.log(`[TeamsJoiner] Mode: teams_desktop_app | Account: ${ownerEmail} | Meeting: ${meetingUrl}`);
  await updateMeetingState(meetingId, {
    alarm_status: "joining",
    bot_display_name: ownerEmail,
    last_alarm_error: null,
  });

  const cleanedUrl = meetingUrl.replace(/[?&]webjoin=true/gi, "");
  // New Microsoft Teams Desktop v2 expects:
  // - /l/meetup-join/... -> msteams:/l/meetup-join/...
  // - /meet/... short links -> msteams://teams.microsoft.com/meet/...
  const deepLink = cleanedUrl.startsWith("msteams:")
    ? cleanedUrl
    : /\/meet\//i.test(cleanedUrl)
      ? cleanedUrl.replace(/^https?:\/\//i, "msteams://")
      : cleanedUrl.replace(/^https?:\/\/teams\.microsoft\.com/i, "msteams:").replace(/^https?:\/\//i, "msteams://");

  const psScript = String.raw`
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
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, uint dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
}
"@

function Wake-WebView2($winEl) {
  try {
    $hwnd = [IntPtr]$winEl.Current.NativeWindowHandle
    if ($hwnd -ne [IntPtr]::Zero) {
      [AtlasWin32]::ShowWindow($hwnd, 9) | Out-Null
      [AtlasWin32]::SetForegroundWindow($hwnd) | Out-Null
      $res = [UIntPtr]::Zero
      # WM_GETOBJECT (0x003D) with OBJID_CLIENT (-4) forces WebView2 / Chromium to expose its full UIA accessibility tree!
      [AtlasWin32]::SendMessageTimeout($hwnd, 0x003D, [UIntPtr]::Zero, [IntPtr](-4), 2, 1000, [ref]$res) | Out-Null
    }
  } catch { }
}

function Click-Element($el, $alsoMouse = $true) {
  $clicked = $false
  try {
    $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke()
    $clicked = $true
  } catch { }
  if ($alsoMouse -or -not $clicked) {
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
        $clicked = $true
      }
    } catch { }
  }
  return $clicked
}

$deepLink = $env:ATLAS_TEAMS_DEEPLINK
$webUrl = $env:ATLAS_TEAMS_WEBURL
$postDisclosure = $env:ATLAS_POST_DISCLOSURE -eq "true"
$disclosureMsg = $env:ATLAS_DISCLOSURE_MSG
$testAutoLeave = $env:ATLAS_TEST_AUTO_LEAVE -eq "true"

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window
)
$btnCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Button
)

$joined = $false
$activeMeetingWin = $null
$mediaDisabled = $false
$wokeTeamsOnce = $false
$zeroDesktopStreak = 0

# Fast pre-check: if Teams Desktop is ALREADY inside an active meeting room (Leave button visible), attach immediately without re-launching the deep link!
$preTeamsPids = @(Get-Process -Name "ms-teams", "Teams" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
if ($preTeamsPids.Count -gt 0) {
  foreach ($pw in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)) {
    $pwpid = 0; $pwname = ""
    try { $pwpid = $pw.Current.ProcessId; $pwname = [string]$pw.Current.Name } catch { }
    if ($preTeamsPids -notcontains $pwpid) { continue }
    Wake-WebView2 $pw
    Start-Sleep -Milliseconds 400
    $pbtns = $pw.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($pb in $pbtns) {
      $pbn = ""; $pba = ""
      try { $pbn = [string]$pb.Current.Name; $pba = [string]$pb.Current.AutomationId } catch { }
      if ($pba -eq "hangup-button" -or $pbn -match "^Leave(\s|$|\()") {
        $joined = $true
        $activeMeetingWin = $pw
        Write-Output "ALREADY_IN_CALL:$pwname"
        break
      }
    }
    if ($joined) { break }
  }
}

if (-not $joined) {
  Write-Output "LAUNCHING_DEEPLINK:$deepLink"
  try {
    Start-Process $deepLink
  } catch {
    Write-Output "DEEPLINK_FALLBACK_WEBURL"
    Start-Process $webUrl
  }
  Start-Sleep -Seconds 5
}

for ($attempt = 0; (-not $joined) -and ($attempt -lt 22); $attempt++) {
  $teamsPids = @(Get-Process -Name "ms-teams", "Teams" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  if ($windows.Count -eq 0) {
    $zeroDesktopStreak++
    if ($zeroDesktopStreak -ge 3) {
      Write-Output "LOCKED_OR_NO_INTERACTIVE_DESKTOP"
      exit 0
    }
    Start-Sleep -Seconds 2
    continue
  }
  $zeroDesktopStreak = 0
  $teamsWinCount = 0

  foreach ($w in $windows) {
    $wpid = 0; $wname = ""
    try { $wpid = $w.Current.ProcessId; $wname = [string]$w.Current.Name } catch { }
    if (($teamsPids -notcontains $wpid) -and ($wname -notmatch "Teams|Microsoft Teams")) { continue }
    $teamsWinCount++

    # Always focus and wake WebView2 accessibility tree on EVERY Teams window (meeting titles often omit 'Meeting join')
    Wake-WebView2 $w
    Start-Sleep -Milliseconds 600

    $buttons = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)

    # Check if already inside the meeting room (Leave / hangup button visible)
    foreach ($b in $buttons) {
      $bn = ""; $ba = ""
      try { $bn = [string]$b.Current.Name; $ba = [string]$b.Current.AutomationId } catch { }
      if ($ba -eq "hangup-button" -or $bn -match "^Leave(\s|$|\()") {
        $joined = $true
        $activeMeetingWin = $w
        Write-Output "ALREADY_IN_CALL:$wname"
        break
      }
    }
    if ($joined) { break }

    # Dismiss intermediate audio/video or coachmark prompts inside Teams Desktop if present
    foreach ($b in $buttons) {
      $bn = ""
      try { $bn = [string]$b.Current.Name } catch { }
      if ($bn -match "^(Continue without audio|Continue without audio or video|Got it|Dismiss)$") {
        Write-Output "DISMISSING_PROMPT:$bn"
        Click-Element $b $false | Out-Null
        Start-Sleep -Milliseconds 800
      }
    }

    # Locate the exact pre-join Join now button (AutoId='prejoin-join-button' or Name='Join now')
    $joinBtn = $null
    $joinBtnEnabled = $true
    foreach ($b in $buttons) {
      $bn = ""; $ba = ""
      try {
        $bn = [string]$b.Current.Name
        $ba = [string]$b.Current.AutomationId
        $joinBtnEnabled = [bool]$b.Current.IsEnabled
      } catch { }
      if ($ba -eq "prejoin-join-button" -or $bn -match "^(Join now|Join meeting)$") {
        $joinBtn = $b
        break
      }
    }
    if (-not $joinBtn) { continue }
    if (-not $joinBtnEnabled) {
      Write-Output "PREJOIN_INITIALIZING:$wname"
      continue
    }

    Write-Output "FOUND_PREJOIN_WINDOW:$wname"

    # Turn OFF camera and mute mic ONLY if currently ON (Teams names them 'Turn camera off...' and 'Mute mic...')
    if (-not $mediaDisabled) {
      foreach ($b in $buttons) {
        $bn = ""
        try { $bn = [string]$b.Current.Name } catch { }
        if ($bn -match "^Turn camera off" -or $bn -match "^Mute mic" -or $bn -match "^Mute microphone") {
          Write-Output "MUTING_CONTROL:$bn"
          Click-Element $b $false | Out-Null
          Start-Sleep -Milliseconds 400
        }
      }
      $mediaDisabled = $true
    }

    # Click Join now and verify the window transitions into the meeting room!
    for ($clickTry = 0; $clickTry -lt 4; $clickTry++) {
      Write-Output "CLICKING_JOIN_NOW_TRY_$($clickTry + 1)"
      Wake-WebView2 $w
      Start-Sleep -Milliseconds 250
      Click-Element $joinBtn $true | Out-Null
      Start-Sleep -Seconds 4

      # Re-scan all Teams windows to confirm we entered the meeting room (Leave button visible or prejoin-join-button gone)
      $windowsAfter = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
      $stillPrejoin = $false
      foreach ($wa in $windowsAfter) {
        $wapid = 0; $waname = ""
        try { $wapid = $wa.Current.ProcessId; $waname = [string]$wa.Current.Name } catch { }
        if ($teamsPids -notcontains $wapid) { continue }
        Wake-WebView2 $wa
        Start-Sleep -Milliseconds 400
        $btnsAfter = $wa.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        foreach ($baEl in $btnsAfter) {
          $ban = ""; $baa = ""
          try { $ban = [string]$baEl.Current.Name; $baa = [string]$baEl.Current.AutomationId } catch { }
          if ($baa -eq "hangup-button" -or $ban -match "^Leave(\s|$|\()") {
            $joined = $true
            $activeMeetingWin = $wa
            Write-Output "CONFIRMED_IN_MEETING_ROOM:$waname"
            break
          }
          if ($baa -eq "prejoin-join-button" -or $ban -match "^(Join now|Join meeting)$") {
            $stillPrejoin = $true
            $joinBtn = $baEl
          }
        }
        if ($joined) { break }
      }
      if ($joined) { break }
      if (-not $stillPrejoin) {
        $joined = $true
        $activeMeetingWin = $w
        Write-Output "PREJOIN_DISMISSED_ASSUMED_JOINED"
        break
      }
    }
    if ($joined) { break }
  }
  if ($joined) { break }
  if ($attempt -eq 3 -and $teamsWinCount -eq 0 -and -not $wokeTeamsOnce) {
    $wokeTeamsOnce = $true
    Write-Output "NO_TEAMS_WINDOW_YET_WAKING_MS_TEAMS"
    try { Start-Process "ms-teams.exe" } catch { }
    Start-Sleep -Seconds 4
    try { Start-Process $deepLink } catch { }
  }
  Start-Sleep -Seconds 2
}

# Self-introduction & chat disclosure are now delivered by monitorNativeTeamsInCall as soon as participants join the room!

# If running in automated verification test mode, cleanly leave the test call after confirming entry!
if ($joined -and $testAutoLeave -and $activeMeetingWin) {
  try {
    Start-Sleep -Seconds 2
    Wake-WebView2 $activeMeetingWin
    $leaveBtns = $activeMeetingWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($lb in $leaveBtns) {
      $ln = ""; $la = ""
      try { $ln = [string]$lb.Current.Name; $la = [string]$lb.Current.AutomationId } catch { }
      if ($la -eq "hangup-button" -or $ln -match "^Leave(\s|$|\()") {
        Click-Element $lb $false | Out-Null
        Write-Output "TEST_LEFT_CALL_CLEANLY"
        break
      }
    }
  } catch { }
}

if ($joined) {
  Write-Output "JOINED_OK"
} else {
  Write-Output "OPENED_PREJOIN"
}
`;

  const result = await new Promise((resolve, reject) => {
    const psFile = path.join(os.tmpdir(), `atlas_native_teams_join_${process.pid}.ps1`);
    try {
      fs.writeFileSync(psFile, "\uFEFF" + psScript, "utf8");
    } catch (err) {
      return reject(err);
    }
    const child = spawn(
      "powershell.exe",
      ["-STA", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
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
    child.on("error", (err) => reject(err));
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      try { fs.unlinkSync(psFile); } catch {}
      if (code !== 0) return reject(new Error(stderr.trim().slice(0, 250) || `Exit code ${code}`));
      resolve(stdout.trim());
    });
  }).catch((err) => {
    return `ERROR:${err.message}`;
  });

  if (String(result).startsWith("ERROR:")) {
    console.error("[TeamsJoiner] Native Teams Desktop error:", result);
    await updateMeetingState(meetingId, {
      alarm_status: "failed",
      last_alarm_error: String(result).slice(6),
    });
    return;
  }

  const autoClickedJoin = String(result).includes("JOINED_OK");
  console.log(`[TeamsJoiner] Native Teams Desktop result: ${result}`);
  if (!autoClickedJoin) {
    if (allowWebFallback) {
      const reason = String(result).includes("LOCKED_OR_NO_INTERACTIVE_DESKTOP")
        ? "Windows desktop is locked/non-interactive (UI Automation unavailable for ms-teams.exe)"
        : "Native Teams Desktop did not complete auto-join within timeout";
      console.warn(`[TeamsJoiner] ${reason} — seamlessly falling back to Authenticated Teams Web Profile (works even on locked screen)!`);
      await joinViaAuthenticatedTeamsWeb({
        meetingUrl,
        meetingId,
        workspaceId,
        ownerEmail,
        postDisclosure,
        allowDesktopFallback: false,
      });
      return;
    }
    await updateMeetingState(meetingId, {
      alarm_status: "failed",
      last_alarm_error:
        "Teams Desktop window did not reach 'Join now' automatically (ensure Windows screen is unlocked and Microsoft Teams Desktop is signed in).",
    });
    return;
  }

  await updateMeetingState(meetingId, {
    bot_status: "in_call",
    alarm_status: "joined",
    joined_at: new Date(),
    last_alarm_error: null,
  });

  // Stay attached during live call for continuous Voice + Text Smart Auto interaction (unless running short auto-leave verification test)
  if (autoClickedJoin && process.env.ATLAS_TEST_AUTO_LEAVE !== "true" && meetingId) {
    await monitorNativeTeamsInCall({ workspaceId, meetingId, postDisclosure });
  }
}

async function main() {
  if (process.argv.includes("--setup-login")) {
    await runSetupLogin();
    return;
  }

  if (process.argv.includes("--attach-live")) {
    const meetingId = process.env.LIVE_MEETING_ID || "";
    const workspaceId = process.env.WORKSPACE_ID || "1a39970a-abf0-48c3-8b89-08b669e80bbe";
    console.log(`[TeamsJoiner] Attaching live in-call monitor to already-open Teams Desktop call (meetingId=${meetingId})...`);
    await monitorNativeTeamsInCall({ workspaceId, meetingId });
    if (pool) await pool.end();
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
    if (pool) await pool.end();
    process.exit(1);
  }

  if (joinMode === "teams_desktop_app") {
    await joinViaNativeTeamsDesktop({ meetingUrl, meetingId, workspaceId, ownerEmail, postDisclosure });
  } else {
    await joinViaAuthenticatedTeamsWeb({ meetingUrl, meetingId, workspaceId, ownerEmail, postDisclosure });
  }

  if (pool) await pool.end();
}

main().catch(async (err) => {
  console.error("[TeamsJoiner] Fatal error:", err);
  try {
    const meetingId = process.env.LIVE_MEETING_ID || "";
    if (meetingId) {
      await updateMeetingState(meetingId, {
        alarm_status: "failed",
        last_alarm_error: String(err?.message || err).slice(0, 300),
      });
    }
  } catch {}
  try {
    if (pool) await pool.end();
  } catch {}
  process.exit(1);
});

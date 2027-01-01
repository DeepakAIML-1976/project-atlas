import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  atlasLiveMeetingsTable,
  atlasTwinsTable,
  atlasUsersTable,
  checkpointLocalDatabase,
  db,
} from "@workspace/db";
import { logger } from "./logger.js";
import { getClientAppHealth } from "./integrations/appHealthService.js";
import { syncOutlookCalendar } from "./integrations/outlookCalendar.js";
import { syncOutlookDesktop } from "./integrations/outlookDesktop.js";

const DEFAULT_WORKSPACE_ID = "1a39970a-abf0-48c3-8b89-08b669e80bbe";
const DEFAULT_OWNER_EMAIL = "deepak.paranjape@kentplc.com";

let daemonStarted = false;
let alarmCheckBusy = false;
let outlookSyncBusy = false;
const activeJoinerPids = new Map<string, number>();

function isProcessAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resolveJoinerScriptPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "scripts/teams_user_account_joiner.mjs"),
    path.resolve(process.cwd(), "../../scripts/teams_user_account_joiner.mjs"),
    path.resolve(process.env.ATLAS_SCRIPTS_DIR || "", "teams_user_account_joiner.mjs"),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function resolveActiveWorkstationUser(): Promise<{
  workspaceId: string;
  userId: string;
  ownerEmail: string;
}> {
  try {
    const [latestUser] = await db
      .select()
      .from(atlasUsersTable)
      .orderBy(desc(atlasUsersTable.lastLoginAt))
      .limit(1);

    if (latestUser?.email) {
      const [twin] = await db
        .select()
        .from(atlasTwinsTable)
        .where(eq(atlasTwinsTable.ownerEmail, latestUser.email))
        .limit(1);
      if (twin?.workspaceId) {
        return {
          workspaceId: twin.workspaceId,
          userId: latestUser.id,
          ownerEmail: latestUser.email,
        };
      }
    }
  } catch {
    // Fallback before first login
  }
  return {
    workspaceId: DEFAULT_WORKSPACE_ID,
    userId: "user_deepak_sme",
    ownerEmail: DEFAULT_OWNER_EMAIL,
  };
}

async function localAlarmMonitorCycle(port: number) {
  if (alarmCheckBusy || process.platform !== "win32") return;
  alarmCheckBusy = true;
  try {
    // Auto-delete past meetings across all workspaces on local workstation DB continuously
    // Never delete meetings currently armed, triggered, joining, joined, or recently failed (<45m grace window)
    await db.execute(sql`
      DELETE FROM "atlas_live_meetings"
      WHERE (
          ("bot_status" <> 'in_call' AND COALESCE("alarm_status", 'none') NOT IN ('armed', 'triggered', 'joining', 'joined', 'failed') AND "scheduled_at" IS NOT NULL AND "scheduled_at" < now() - interval '30 minutes')
          OR ("bot_status" <> 'in_call' AND COALESCE("alarm_status", 'none') IN ('armed', 'triggered', 'joining', 'joined', 'failed') AND "scheduled_at" IS NOT NULL AND "scheduled_at" < now() - interval '45 minutes')
          OR ("bot_status" = 'in_call' AND COALESCE("joined_at", "scheduled_at") < now() - interval '3 hours')
        )
    `);

    const armed = await db
      .select()
      .from(atlasLiveMeetingsTable)
      .where(
        and(
          eq(atlasLiveMeetingsTable.botStatus, "scheduled"),
          eq(atlasLiveMeetingsTable.alarmStatus, "armed"),
        ),
      );

    const nowMs = Date.now();
    const joinerScript = resolveJoinerScriptPath();

    for (const m of armed) {
      const leadMins = Number.isFinite(Number(m.alarmLeadMinutes)) ? Number(m.alarmLeadMinutes) : 2;
      const scheduledMs = m.scheduledAt ? new Date(m.scheduledAt).getTime() : null;
      const alarmMs = m.alarmAt
        ? new Date(m.alarmAt).getTime()
        : scheduledMs !== null
          ? scheduledMs - leadMins * 60 * 1000
          : null;

      if (alarmMs === null || Number.isNaN(alarmMs) || nowMs < alarmMs) continue;

      if (scheduledMs !== null && nowMs > scheduledMs + 45 * 60 * 1000) {
        await db
          .update(atlasLiveMeetingsTable)
          .set({
            alarmStatus: "failed",
            lastAlarmError: "Meeting start window passed (>45 min ago) before workstation alarm could trigger.",
          })
          .where(eq(atlasLiveMeetingsTable.id, m.id));
        continue;
      }

      await db
        .update(atlasLiveMeetingsTable)
        .set({ alarmStatus: "triggered", lastAlarmError: null })
        .where(and(eq(atlasLiveMeetingsTable.id, m.id), eq(atlasLiveMeetingsTable.alarmStatus, "armed")));

      if (!m.meetingUrl || !joinerScript) {
        await db
          .update(atlasLiveMeetingsTable)
          .set({
            alarmStatus: "failed",
            lastAlarmError: !m.meetingUrl
              ? "No Microsoft Teams join URL found on this calendar invite."
              : "Teams joiner script not found in desktop bundle.",
          })
          .where(eq(atlasLiveMeetingsTable.id, m.id));
        continue;
      }

      const joinLogPath = path.join(os.tmpdir(), "atlas_teams_joiner.log");
      const logFd = fs.openSync(joinLogPath, "a");
      const child = spawn(process.execPath, [joinerScript], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          ATLAS_API_BASE_URL: `http://127.0.0.1:${port}`,
          ATLAS_LOCAL_API_ONLY: "true",
          TARGET_MEETING_URL: m.meetingUrl,
          OWNER_EMAIL: m.botDisplayName && m.botDisplayName.includes("@") ? m.botDisplayName : DEFAULT_OWNER_EMAIL,
          JOIN_MODE: m.joinMode === "teams_web_auth" ? "teams_web_auth" : "teams_desktop_app",
          POST_DISCLOSURE: String(m.postDisclosure !== false),
          WORKSPACE_ID: m.workspaceId || DEFAULT_WORKSPACE_ID,
          LIVE_MEETING_ID: m.id,
        },
      });
      if (child.pid) {
        activeJoinerPids.set(m.id, child.pid);
      }
      child.unref();
      logger.info({ meetingId: m.id, title: m.meetingTitle, pid: child.pid }, "Local Workstation alarm triggered Teams joiner");
    }

    // Self-healing ongoing-call monitor: if a meeting is currently "in_call" (e.g. after workstation app restart or a transient child exit)
    // and has no live joiner process attached, automatically attach --attach-live to the active Teams window!
    if (joinerScript) {
      const inCallMeetings = await db
        .select()
        .from(atlasLiveMeetingsTable)
        .where(eq(atlasLiveMeetingsTable.botStatus, "in_call"));

      for (const activeMtg of inCallMeetings) {
        const trackedPid = activeJoinerPids.get(activeMtg.id);
        if (isProcessAlive(trackedPid)) continue;

        const joinedRefMs = activeMtg.joinedAt
          ? new Date(activeMtg.joinedAt).getTime()
          : activeMtg.scheduledAt
            ? new Date(activeMtg.scheduledAt).getTime()
            : nowMs;
        if (nowMs - joinedRefMs > 3 * 60 * 60 * 1000) continue;

        const joinLogPath = path.join(os.tmpdir(), "atlas_teams_joiner.log");
        const logFd = fs.openSync(joinLogPath, "a");
        const attachChild = spawn(process.execPath, [joinerScript, "--attach-live"], {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1",
            ATLAS_API_BASE_URL: `http://127.0.0.1:${port}`,
            ATLAS_LOCAL_API_ONLY: "true",
            OWNER_EMAIL:
              activeMtg.botDisplayName && activeMtg.botDisplayName.includes("@")
                ? activeMtg.botDisplayName
                : DEFAULT_OWNER_EMAIL,
            POST_DISCLOSURE: String(activeMtg.postDisclosure !== false),
            WORKSPACE_ID: activeMtg.workspaceId || DEFAULT_WORKSPACE_ID,
            LIVE_MEETING_ID: activeMtg.id,
          },
        });
        if (attachChild.pid) {
          activeJoinerPids.set(activeMtg.id, attachChild.pid);
        }
        attachChild.unref();
        logger.info(
          { meetingId: activeMtg.id, title: activeMtg.meetingTitle, pid: attachChild.pid },
          "Auto-reattached live Teams monitor to ongoing in_call meeting",
        );
      }
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Local workstation alarm cycle notice");
  } finally {
    alarmCheckBusy = false;
  }
}

async function localOutlookSyncCycle() {
  if (outlookSyncBusy || process.platform !== "win32") return;
  outlookSyncBusy = true;
  try {
    const active = await resolveActiveWorkstationUser();
    const health = await getClientAppHealth(active.workspaceId);
    await syncOutlookCalendar(active.workspaceId, 7, active.ownerEmail);
    if (health.apps.outlook.running) {
      await syncOutlookDesktop(active.workspaceId, active.userId, {
        count: 500,
        sinceHours: 0,
        sinceDate: "",
        targetEmail: active.ownerEmail,
        generateDraft: false,
      });
      await checkpointLocalDatabase();
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Local workstation Outlook sync notice");
  } finally {
    outlookSyncBusy = false;
  }
}

/**
 * In-process background daemon for the Local Workstation Desktop Edition.
 * Keeps single-writer safety on embedded PGlite while running:
 * - 10s local app health heartbeat + 2-minute meeting alarm monitor
 * - 60s Outlook Calendar & Inbox/Sent sync
 */
export function startLocalWorkstationDaemon(port: number) {
  if (daemonStarted || process.platform !== "win32" || process.env.ATLAS_DISABLE_LOCAL_DAEMON === "true") return;
  daemonStarted = true;
  logger.info({ port }, "Starting Local Workstation in-process sync & alarm daemon");

  // Give the HTTP server & UI 5 seconds to load instantaneously before running Outlook COM sync
  setTimeout(() => {
    void getClientAppHealth(DEFAULT_WORKSPACE_ID).catch(() => {});
    void localAlarmMonitorCycle(port);
  }, 3_000);

  setTimeout(() => {
    void localOutlookSyncCycle();
  }, 12_000);

  setInterval(() => {
    void getClientAppHealth(DEFAULT_WORKSPACE_ID).catch(() => {});
    void localAlarmMonitorCycle(port);
  }, 15_000);

  setInterval(() => {
    void localOutlookSyncCycle();
  }, 60_000);
}

import { execFile, execSync } from "node:child_process";
import { promisify } from "node:util";
import { db } from "@workspace/db";
import { atlasAppHealthTable, atlasLinkedAccountsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { logger } from "../logger.js";

const execFileAsync = promisify(execFile);

export interface AppHealthDetail {
  name: string;
  process: string;
  running: boolean;
  purpose: string;
  account?: string;
  warning: string | null;
}

export interface ClientHealthReport {
  isDesktop: boolean;
  platform: string;
  lastCheckedAt: string;
  allReady: boolean;
  requiresWarning: boolean;
  ingestionBlocked: boolean;
  apps: {
    outlook: AppHealthDetail;
    teams: AppHealthDetail;
    zoom: AppHealthDetail;
  };
  warnings: string[];
  bannerMessage: string;
}

export function checkLocalDesktopProcesses(): { outlookRunning: boolean; teamsRunning: boolean; zoomRunning: boolean } {
  if (process.platform !== "win32") {
    return { outlookRunning: false, teamsRunning: false, zoomRunning: false };
  }
  let outlookRunning = false;
  let teamsRunning = false;
  let zoomRunning = false;

  try {
    const out = execSync("tasklist /FO CSV /NH", { encoding: "utf8", windowsHide: true }).toLowerCase();
    outlookRunning = out.includes("outlook.exe") || out.includes("olk.exe");
    teamsRunning = out.includes("teams.exe") || out.includes("ms-teams.exe") || out.includes("msteams.exe");
    zoomRunning = out.includes("zoom.exe");
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Tasklist failed, trying Get-Process fallback");
  }

  if (!outlookRunning || !teamsRunning || !zoomRunning) {
    try {
      const psOut = execSync('powershell.exe -NoProfile -Command "Get-Process -Name OUTLOOK, olk, ms-teams, teams, Zoom -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessName"', { encoding: "utf8", windowsHide: true }).toLowerCase();
      if (psOut.includes("outlook") || psOut.includes("olk")) outlookRunning = true;
      if (psOut.includes("teams")) teamsRunning = true;
      if (psOut.includes("zoom")) zoomRunning = true;
    } catch {}
  }

  return { outlookRunning, teamsRunning, zoomRunning };
}

export async function checkLocalDesktopProcessesAsync(): Promise<{ outlookRunning: boolean; teamsRunning: boolean; zoomRunning: boolean }> {
  if (process.platform !== "win32") {
    return { outlookRunning: false, teamsRunning: false, zoomRunning: false };
  }
  let outlookRunning = false;
  let teamsRunning = false;
  let zoomRunning = false;

  try {
    const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    const out = stdout.toLowerCase();
    outlookRunning = out.includes("outlook.exe") || out.includes("olk.exe");
    teamsRunning = out.includes("teams.exe") || out.includes("ms-teams.exe") || out.includes("msteams.exe");
    zoomRunning = out.includes("zoom.exe");
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Tasklist failed, trying Get-Process fallback");
  }

  if (!outlookRunning || !teamsRunning || !zoomRunning) {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", "Get-Process -Name OUTLOOK, olk, ms-teams, teams, Zoom -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessName"],
        { encoding: "utf8", windowsHide: true, timeout: 8000 },
      );
      const psOut = stdout.toLowerCase();
      if (psOut.includes("outlook") || psOut.includes("olk")) outlookRunning = true;
      if (psOut.includes("teams")) teamsRunning = true;
      if (psOut.includes("zoom")) zoomRunning = true;
    } catch {}
  }

  return { outlookRunning, teamsRunning, zoomRunning };
}

export async function getClientAppHealth(workspaceId: string): Promise<ClientHealthReport> {
  const isWindows = process.platform === "win32";
  let outlookRunning = false;
  let teamsRunning = false;
  let zoomRunning = false;
  let lastChecked = new Date();

  if (isWindows) {
    const local = await checkLocalDesktopProcessesAsync();
    outlookRunning = local.outlookRunning;
    teamsRunning = local.teamsRunning;
    zoomRunning = local.zoomRunning;

    // Record heartbeat into active DB (local PGlite or Postgres) safely without race duplicates
    try {
      const healthId = `health_${workspaceId}`;
      await db
        .insert(atlasAppHealthTable)
        .values({
          id: healthId,
          workspaceId,
          deviceName: process.env.COMPUTERNAME || "Windows Workstation",
          outlookRunning,
          teamsRunning,
          zoomRunning,
          accountEmail: "deepak.paranjape@kentplc.com",
          lastHeartbeat: new Date(),
        })
        .onConflictDoUpdate({
          target: atlasAppHealthTable.id,
          set: {
            outlookRunning,
            teamsRunning,
            zoomRunning,
            lastHeartbeat: new Date(),
          },
        });
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Could not record workstation app health in DB");
    }
  } else {
    // Cloud / Render environment: check Enterprise Azure OAuth connection first, plus latest workstation heartbeat
    try {
      const linkedAccounts = await db
        .select()
        .from(atlasLinkedAccountsTable)
        .where(
          and(
            eq(atlasLinkedAccountsTable.workspaceId, workspaceId),
            eq(atlasLinkedAccountsTable.syncEnabled, true),
          ),
        );
      const hasAzureOutlook = linkedAccounts.some(
        (i) =>
          (i.accountType.includes("outlook") || i.accountType.includes("azure") || i.accountType.includes("graph")) &&
          Boolean(i.accessToken),
      );
      const hasAzureTeams = linkedAccounts.some(
        (i) =>
          (i.accountType.includes("teams") || i.accountType.includes("azure") || i.accountType.includes("graph")) &&
          Boolean(i.accessToken),
      );
      if (hasAzureOutlook) outlookRunning = true;
      if (hasAzureTeams) teamsRunning = true;

      let [record] = await db
        .select()
        .from(atlasAppHealthTable)
        .where(eq(atlasAppHealthTable.workspaceId, workspaceId))
        .limit(1);

      if (!record) {
        const { desc } = await import("drizzle-orm");
        [record] = await db
          .select()
          .from(atlasAppHealthTable)
          .orderBy(desc(atlasAppHealthTable.lastHeartbeat))
          .limit(1);
      }

      if (record) {
        lastChecked = record.lastHeartbeat ? new Date(record.lastHeartbeat) : new Date();
        const ageMinutes = (Date.now() - lastChecked.getTime()) / (1000 * 60);

        // If reported within 24 hours (active workstation day), merge with cloud status
        if (ageMinutes < 1440) {
          outlookRunning = outlookRunning || record.outlookRunning;
          teamsRunning = teamsRunning || record.teamsRunning;
          zoomRunning = zoomRunning || record.zoomRunning;
        }
      }
    } catch (err: any) {
      logger.warn({ err: err?.message }, "Failed to read app health from DB on cloud");
    }
  }

  const warnings: string[] = [];
  if (!outlookRunning) {
    warnings.push("Microsoft Outlook is closed. No email or calendar ingestion will take place until Outlook is opened.");
  }
  if (!teamsRunning) {
    warnings.push("Microsoft Teams is closed. Live Teams bot meeting attendance and acoustic triggers are inactive.");
  }
  if (!zoomRunning) {
    warnings.push("Zoom Workplace is closed. Live Zoom meeting bot attendance is inactive.");
  }

  const allReady = outlookRunning && teamsRunning && zoomRunning;
  const requiresWarning = !outlookRunning || !teamsRunning || !zoomRunning;
  const ingestionBlocked = !outlookRunning;

  let bannerMessage = "All required applications (Outlook, Teams, Zoom) are open and operational.";
  if (ingestionBlocked) {
    bannerMessage = "CRITICAL: Microsoft Outlook is not open or working. No email or calendar ingestion will take place.";
  } else if (requiresWarning) {
    bannerMessage = `Warning: ${warnings.join(" ")}`;
  }

  return {
    isDesktop: isWindows,
    platform: process.platform,
    lastCheckedAt: lastChecked.toISOString(),
    allReady,
    requiresWarning,
    ingestionBlocked,
    apps: {
      outlook: {
        name: "Microsoft Outlook",
        process: "OUTLOOK.EXE",
        running: outlookRunning,
        purpose: "Daily Email Ingestion & 7-Day Calendar Ingestion",
        account: "deepak.paranjape@kentplc.com",
        warning: !outlookRunning ? "No email or calendar ingestion will take place while closed." : null,
      },
      teams: {
        name: "Microsoft Teams",
        process: "Teams.exe / ms-teams.exe",
        running: teamsRunning,
        purpose: "Live Bot Meeting Attendance & Real-Time Acoustic Triggers",
        warning: !teamsRunning ? "Live Teams bot meeting attendance inactive." : null,
      },
      zoom: {
        name: "Zoom Workplace",
        process: "Zoom.exe",
        running: zoomRunning,
        purpose: "Live Zoom Meeting Bot Attendance",
        warning: !zoomRunning ? "Live Zoom meeting bot attendance inactive." : null,
      },
    },
    warnings,
    bannerMessage,
  };
}

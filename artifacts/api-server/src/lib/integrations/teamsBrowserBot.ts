import { db, atlasLiveMeetingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../logger";
import { processLiveTranscriptChunk } from "../atlasMeetingBot";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

export type TeamsJoinMode = "teams_web_auth" | "teams_desktop_app";

export interface TeamsBrowserBotConfig {
  workspaceId: string;
  liveMeetingId?: string;
  meetingUrl: string;
  ownerEmail?: string;
  botDisplayName?: string;
  joinMode?: TeamsJoinMode;
  postDisclosure?: boolean;
  autoQnA?: boolean;
  trackAttendance?: boolean;
  extractActions?: boolean;
}

export interface AttendanceRecord {
  name: string;
  joinedAt: Date;
  leftAt?: Date;
  status: "active" | "left";
}

/**
 * Joins a Microsoft Teams meeting using the user's own signed-in Teams account
 * (either via an authenticated Teams Web browser profile or the native Windows
 * MS Teams desktop app) instead of creating a cloned/guest bot identity.
 */
export async function deployTeamsWebBrowserBot(config: TeamsBrowserBotConfig) {
  const ownerEmail = config.ownerEmail || config.botDisplayName || "deepak.paranjape@kentplc.com";
  const joinMode: TeamsJoinMode = config.joinMode === "teams_desktop_app" ? "teams_desktop_app" : "teams_web_auth";
  const postDisclosure = config.postDisclosure ?? true;

  try {
    let meetingId = config.liveMeetingId;

    if (meetingId) {
      await db
        .update(atlasLiveMeetingsTable)
        .set({
          botStatus: "scheduled",
          botDisplayName: ownerEmail,
          joinMode,
          postDisclosure,
          alarmStatus: "joining",
          lastAlarmError: null,
        })
        .where(eq(atlasLiveMeetingsTable.id, meetingId));
    } else {
      const [meeting] = await db
        .insert(atlasLiveMeetingsTable)
        .values({
          workspaceId: config.workspaceId,
          meetingTitle: "Live Microsoft Teams Call",
          platform: "teams",
          meetingUrl: config.meetingUrl,
          botStatus: "scheduled",
          botDisplayName: ownerEmail,
          joinMode,
          postDisclosure,
          alarmAt: new Date(),
          alarmStatus: "joining",
        })
        .returning();
      meetingId = meeting.id;
    }

    if (process.platform !== "win32") {
      return {
        success: true,
        meetingId,
        ownerEmail,
        joinMode,
        status: "armed",
        message: `Alarm armed for workstation companion (${ownerEmail} via ${joinMode}).`,
      };
    }

    const candidates = [
      path.resolve(process.cwd(), "scripts/teams_user_account_joiner.mjs"),
      path.resolve(process.cwd(), "../../scripts/teams_user_account_joiner.mjs"),
    ];
    const scriptPath = candidates.find((p) => fs.existsSync(p));
    if (!scriptPath) {
      throw new Error("Could not locate scripts/teams_user_account_joiner.mjs");
    }

    const outLogPath = path.join(os.tmpdir(), "atlas_teams_joiner.log");
    const outLogStream = fs.openSync(outLogPath, "a");

    const child = spawn(process.execPath, [scriptPath], {
      detached: true,
      stdio: ["ignore", outLogStream, outLogStream],
      env: {
        ...process.env,
        TARGET_MEETING_URL: config.meetingUrl,
        OWNER_EMAIL: ownerEmail,
        JOIN_MODE: joinMode,
        POST_DISCLOSURE: String(postDisclosure),
        WORKSPACE_ID: config.workspaceId,
        LIVE_MEETING_ID: meetingId,
      },
    });
    child.unref();

    logger.info({ meetingId, joinMode, ownerEmail, url: config.meetingUrl }, "Launched user-account Teams meeting join worker");

    return {
      success: true,
      meetingId,
      botDisplayName: ownerEmail,
      joinMode,
      status: "joining",
      featuresEnabled: {
        attendanceTracking: config.trackAttendance ?? true,
        liveTranscription: joinMode === "teams_web_auth",
        aiRepresentativeQnA: config.autoQnA ?? true,
        actionItemExtraction: config.extractActions ?? true,
      },
      message: `Joining Teams meeting using your account (${ownerEmail}) via ${joinMode === "teams_desktop_app" ? "Native Teams Desktop App" : "Authenticated Teams Web Profile"}.`,
    };
  } catch (err: any) {
    logger.error({ err }, "Failed to launch Teams user-account join worker");
    return {
      success: false,
      error: err?.message || "Failed to launch Teams user-account join worker",
    };
  }
}

/**
 * Handle incoming live meeting transcript chunk from web listener worker
 */
export async function handleLiveMeetingChunk(
  workspaceId: string,
  liveMeetingId: string,
  speakerName: string,
  text: string
) {
  logger.info({ workspaceId, liveMeetingId, speakerName, text: text.slice(0, 50) }, "Processing live meeting transcript chunk");
  return await processLiveTranscriptChunk(workspaceId, liveMeetingId, speakerName, text);
}


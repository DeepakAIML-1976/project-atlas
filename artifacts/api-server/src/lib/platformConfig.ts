import { dbEngine, dbLocationLabel } from "@workspace/db";
import { getMSGraphConfig } from "./integrations/msGraph.js";

export type AtlasPlatformMode = "web_cloud" | "local_workstation";

export const AZURE_REQUIRED_GRAPH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "Mail.Read",
  "Mail.Send",
  "Calendars.Read",
  "Chat.Read",
  "ChatMessage.Send",
  "OnlineMeetings.Read",
] as const;

export function getPlatformMode(): AtlasPlatformMode {
  const explicit = (process.env.PLATFORM_MODE || "").trim().toLowerCase();
  if (explicit === "local_workstation" || explicit === "local" || explicit === "desktop") {
    return "local_workstation";
  }
  if (explicit === "web_cloud" || explicit === "web" || explicit === "cloud") {
    return "web_cloud";
  }
  // Auto-detect: Electron / embedded PGlite defaults to local_workstation; Render/Linux defaults to web_cloud
  if (process.env.ELECTRON_RUN_AS_NODE || process.env.ATLAS_DESKTOP_APP === "true" || dbEngine === "pglite") {
    return "local_workstation";
  }
  return "web_cloud";
}

export function getPlatformDescriptor(originUrl?: string) {
  const mode = getPlatformMode();
  const graph = getMSGraphConfig();
  const baseUrl = (originUrl || process.env.PUBLIC_APP_URL || "https://digital-twin-suite.onrender.com").replace(/\/+$/, "");
  const azureRedirectUri = `${baseUrl}/api/atlas/integrations/azure/callback`;

  return {
    platformMode: mode,
    platformLabel: mode === "local_workstation" ? "Local Workstation Desktop Edition" : "Enterprise Web Cloud Edition",
    dbEngine,
    dbLocationLabel,
    isIsolatedLocalDb: dbEngine === "pglite",
    azureOAuth: {
      clientIdConfigured: Boolean(graph.clientId),
      clientSecretConfigured: Boolean(graph.clientSecret),
      tenantId: graph.tenantId || "common",
      readyForSignIn: Boolean(graph.clientId),
      redirectUri: azureRedirectUri,
      requiredScopes: [...AZURE_REQUIRED_GRAPH_SCOPES],
      statusLabel: graph.clientId
        ? "Azure App Registration Configured — Ready for OAuth Sign-In"
        : "Awaiting Corporate Azure / MS Graph App Approval (Set AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, AZURE_TENANT_ID)",
    },
    capabilities: {
      localOutlookCom: mode === "local_workstation" && process.platform === "win32",
      localTeamsDesktopJoin: mode === "local_workstation" && process.platform === "win32",
      cloudMsGraphOAuth: true,
      databaseMigration: true,
      multiDeviceSessions: true,
      mobilePwaAndCapacitorReady: true,
      zeroPythonRequired: true,
    },
    version: "2.0.0",
  };
}

import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell, dialog, session } from "electron";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Enforce single instance so launching again focuses the running tray app
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let tray = null;
let apiChild = null;
let apiPort = 0;
let isQuitting = false;

/**
 * Finds a free loopback port strictly on 127.0.0.1 (never triggers Windows Defender Firewall prompts!).
 */
function findFreeLoopbackPort(preferred = 48715) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : 48716;
        fallback.close(() => resolve(port));
      });
    });
    srv.listen(preferred, "127.0.0.1", () => {
      srv.close(() => resolve(preferred));
    });
  });
}

function resolvePaths() {
  const packaged = app.isPackaged;
  const resourcesRoot = packaged ? process.resourcesPath : path.resolve(__dirname, "..");
  const apiEntry = packaged
    ? path.join(resourcesRoot, "api-server", "dist", "index.mjs")
    : path.resolve(__dirname, "../api-server/dist/index.mjs");
  const scriptsDir = packaged
    ? path.join(resourcesRoot, "scripts")
    : path.resolve(__dirname, "../../scripts");
  const webDistDir = packaged
    ? path.join(resourcesRoot, "atlas-web", "dist", "public")
    : path.resolve(__dirname, "../atlas-web/dist/public");
  const localDbDir = path.join(app.getPath("userData"), "pgdata");

  return { packaged, apiEntry, scriptsDir, webDistDir, localDbDir };
}

function createTrayIcon() {
  const iconPath = path.join(__dirname, "assets", "tray-icon.png");
  if (fs.existsSync(iconPath)) {
    return nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  }
  // Crisp fallback SVG data URL if PNG missing
  const svg = encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#292538"/><circle cx="16" cy="16" r="11" fill="none" stroke="#e4af7d" stroke-width="2.5"/><circle cx="23" cy="9" r="3" fill="#c65131"/></svg>`,
  );
  return nativeImage.createFromDataURL(`data:image/svg+xml;charset=utf-8,${svg}`);
}

async function waitForLocalApi(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/healthz`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function startEmbeddedApiServer() {
  const { apiEntry, scriptsDir, webDistDir, localDbDir } = resolvePaths();
  if (!fs.existsSync(apiEntry)) {
    throw new Error(`API server bundle not found at ${apiEntry}. Run 'pnpm run build' first.`);
  }

  fs.mkdirSync(localDbDir, { recursive: true });
  apiPort = await findFreeLoopbackPort(48715);

  const dbEngine = process.env.ATLAS_DB_ENGINE || "pglite";
  const serverEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    ATLAS_DESKTOP_APP: "true",
    PLATFORM_MODE: "local_workstation",
    ATLAS_DB_ENGINE: dbEngine,
    ATLAS_LOCAL_DB_DIR: process.env.ATLAS_LOCAL_DB_DIR || localDbDir,
    ATLAS_SCRIPTS_DIR: scriptsDir,
    ATLAS_WEB_DIST_DIR: webDistDir,
    HOST: "127.0.0.1",
    PORT: String(apiPort),
    NODE_ENV: "production",
  };
  if (dbEngine === "pglite") {
    delete serverEnv.DATABASE_URL;
  }

  // Use Electron's bundled Node runtime (zero external Node.js or Python installation needed!)
  apiChild = spawn(process.execPath, [apiEntry], {
    cwd: path.resolve(apiEntry, "../.."),
    env: serverEnv,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrTail = [];
  apiChild.stdout.on("data", (d) => {
    const line = d.toString("utf8").trim();
    if (line) console.log("[AtlasAPI]", line.slice(0, 260));
  });
  apiChild.stderr.on("data", (d) => {
    const line = d.toString("utf8").trim();
    if (line) {
      stderrTail.push(line.slice(0, 300));
      if (stderrTail.length > 6) stderrTail.shift();
      console.warn("[AtlasAPI:err]", line.slice(0, 260));
    }
  });

  const ready = await waitForLocalApi(apiPort, 45000);
  if (!ready) {
    const details = stderrTail.length > 0 ? `\n\nDetails:\n${stderrTail.join("\n")}` : "";
    throw new Error(`Local Workstation API on 127.0.0.1:${apiPort} did not become ready in time.${details}`);
  }
}

function focusMainWindow(forceWin32Reset = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (forceWin32Reset && mainWindow.isVisible()) {
    mainWindow.blur();
  }
  mainWindow.show();
  mainWindow.focus();
  if (mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.focus();
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: "Project Atlas — Local Workstation Edition",
    backgroundColor: "#f5f1e9",
    icon: createTrayIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let loadRetries = 0;
  mainWindow.webContents.on("did-fail-load", (_ev, errorCode, errorDesc) => {
    console.warn(`[AtlasDesktop] Page load failed (${errorCode}: ${errorDesc}), retry #${loadRetries + 1}`);
    if (loadRetries < 5 && mainWindow && !mainWindow.isDestroyed()) {
      loadRetries++;
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(`http://127.0.0.1:${apiPort}/overview`);
        }
      }, 1500);
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${apiPort}/overview`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) {
      return { action: "allow" };
    }
    void shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("focus", () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.focus();
    }
  });

  mainWindow.on("show", () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.focus();
    }
  });

  // Minimize to System Tray instead of quitting so meeting alarms & Outlook sync stay alive 24/7
  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function buildTrayMenu() {
  const loginSettings = app.getLoginItemSettings();
  const { localDbDir } = resolvePaths();
  return Menu.buildFromTemplate([
    {
      label: "Open Project Atlas",
      click: () => {
        focusMainWindow();
      },
    },
    {
      label: `Local Private DB (127.0.0.1:${apiPort})`,
      enabled: false,
    },
    { type: "separator" },
    {
      label: "Live Meeting Bot & Alarms",
      click: () => {
        if (mainWindow) {
          mainWindow.loadURL(`http://127.0.0.1:${apiPort}/live-meetings`);
          focusMainWindow();
        }
      },
    },
    {
      label: "Executive Inbox",
      click: () => {
        if (mainWindow) {
          mainWindow.loadURL(`http://127.0.0.1:${apiPort}/authorization-inbox`);
          focusMainWindow();
        }
      },
    },
    {
      label: "Platform & Database Migration...",
      click: () => {
        if (mainWindow) {
          mainWindow.loadURL(`http://127.0.0.1:${apiPort}/platform`);
          focusMainWindow();
        }
      },
    },
    {
      label: "Open Local Private DB Folder",
      click: () => {
        void shell.openPath(localDbDir);
      },
    },
    { type: "separator" },
    {
      label: "Start Automatically with Windows",
      type: "checkbox",
      checked: Boolean(loginSettings.openAtLogin),
      click: (menuItem) => {
        app.setLoginItemSettings({ openAtLogin: menuItem.checked });
      },
    },
    { type: "separator" },
    {
      label: "Quit Project Atlas Completely",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createSystemTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip("Project Atlas — Local Workstation (Private DB + 2-Min Meeting Alarms Active)");
  tray.setContextMenu(buildTrayMenu());
  tray.on("double-click", () => {
    focusMainWindow();
  });
}

ipcMain.handle("atlas:get-version", () => app.getVersion());
ipcMain.handle("atlas:open-data-folder", () => shell.openPath(resolvePaths().localDbDir));
ipcMain.handle("atlas:focus-window", () => {
  focusMainWindow(true);
  return { ok: true };
});
ipcMain.handle("atlas:sync-calendar-now", async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/healthz`);
    return { ok: res.ok };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

app.on("second-instance", () => {
  focusMainWindow();
});

let shutdownInProgress = false;

app.on("before-quit", (event) => {
  isQuitting = true;
  if (!apiChild || shutdownInProgress) return;
  event.preventDefault();
  shutdownInProgress = true;

  (async () => {
    try {
      if (apiPort > 0) {
        await fetch(`http://127.0.0.1:${apiPort}/api/atlas/internal/shutdown`, {
          method: "POST",
          signal: AbortSignal.timeout(4000),
        });
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch {}
    if (apiChild) {
      try {
        apiChild.kill();
      } catch {}
      apiChild = null;
    }
    app.exit(0);
  })();
});

app.whenReady().then(async () => {
  try {
    // Allow microphone access strictly on the local loopback Desktop App origin (for in-app Voice Clone Recorder)
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const url = webContents?.getURL() || "";
      if (permission === "media" && (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost"))) {
        callback(true);
        return;
      }
      callback(false);
    });
    await startEmbeddedApiServer();
    createMainWindow();
    createSystemTray();
  } catch (err) {
    dialog.showErrorBox(
      "Project Atlas Local Workstation Startup Error",
      String(err?.message || err),
    );
    isQuitting = true;
    app.quit();
  }
});

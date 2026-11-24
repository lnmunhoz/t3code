import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  desktopDir,
  resolveDevProtocolClient,
  resolveElectronLaunchCommand,
} from "./electron-launcher.mjs";
import * as DevAppCleanup from "./dev-app-cleanup.ts";
import { waitForResources } from "./wait-for-resources.mjs";

const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
if (!devServerUrl) {
  throw new Error("VITE_DEV_SERVER_URL is required for desktop development.");
}

const devServer = new URL(devServerUrl);
const port = Number.parseInt(devServer.port, 10);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`VITE_DEV_SERVER_URL must include an explicit port: ${devServerUrl}`);
}

const requiredFiles = [
  "dist-electron/main.cjs",
  "dist-electron/electron/WindowsForegroundFocusWorker.cjs",
  "dist-electron/preload.cjs",
  "dist-electron/snapShot/GlobalShiftShortcutWorker.cjs",
  "dist-electron/snapShot/RegionSnapShotWorker.cjs",
  "dist-electron/snapShot/SnapShotAccessibilityWorker.cjs",
  "../server/dist/bin.mjs",
];
const watchedDirectories = [
  { directory: "dist-electron", files: new Set(["main.cjs", "preload.cjs"]) },
  {
    directory: "dist-electron/electron",
    files: new Set(["WindowsForegroundFocusWorker.cjs"]),
  },
  {
    directory: "dist-electron/snapShot",
    files: new Set([
      "GlobalShiftShortcutWorker.cjs",
      "RegionSnapShotWorker.cjs",
      "SnapShotAccessibilityWorker.cjs",
    ]),
  },
];
// Server code rebuilds into dist-next in the background; the app swaps it in only when asked,
// so a rebuild never restarts the app under running agents or mid-write.
const serverDir = NodePath.join(desktopDir, "../server");
const liveServerDir = NodePath.join(serverDir, "dist");
const stagedServerDir = NodePath.join(serverDir, "dist-next");
const serverRestartRequestPath = NodePath.join(
  desktopDir,
  ".electron-runtime",
  "server-build-restart",
);
const forcedShutdownTimeoutMs = 1_500;
const restartDebounceMs = 120;
// An app that exits on its own this soon after starting (a crash, or a copy that lost the
// single-instance lock to a window still running) is retried with backoff, then left stopped
// until the next rebuild, so the supervisor never respawns it in a loop.
const quickExitWindowMs = 10_000;
const maxQuickExits = 3;
const quickExitBackoffMs = 1_000;
// Tags our launches; the app's second-instance handler does not focus the running window for them.
const devSupervisedLaunchFlag = "--t3code-dev-supervised";
// DesktopLifecycle exits with this code in development to ask us for a relaunch.
const devRelaunchExitCode = 75;
const childTreeGracePeriodMs = 1_200;
const remoteDebuggingPort = process.env.T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT?.trim();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone dev script has no Effect runtime.
const hostPlatform = NodeOS.platform();
const parentPid = process.ppid;
const parentWatchIntervalMs = 1_000;

NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-browser-secret.mjs")],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-apple-speech.mjs")],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-audio-meter.mjs")],
  { stdio: "inherit" },
);

await waitForResources({
  baseDir: desktopDir,
  files: requiredFiles,
  tcpHost: devServer.hostname,
  tcpPort: port,
});

const runnerPid = Number.parseInt(process.env.T3CODE_DEV_RUNNER_PID ?? "", 10);

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
delete childEnv.T3CODE_DEV_RUNNER_PID;
const devProtocolClient = resolveDevProtocolClient();
if (devProtocolClient) {
  childEnv.T3CODE_DESKTOP_APP_USER_MODEL_ID = devProtocolClient.appBundleId;
  childEnv.T3CODE_DESKTOP_PROTOCOL_REGISTRATION_MANAGED = "1";
}

let shuttingDown = false;
let restartTimer = null;
let currentApp = null;
let quickExits = 0;
// Bumped by each rebuild, so a crash recovery that started before it stands down.
let rebuildGeneration = 0;
let restartQueue = Promise.resolve();
const expectedExits = new WeakSet();
const watchers = [];

function killChildTreeByPid(pid, signal) {
  if (hostPlatform === "win32" || typeof pid !== "number") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(pid)], { stdio: "ignore" });
}

function log(message) {
  console.error(`[dev-electron] ${message}`);
}

// Checkout-scoped cleanup; Windows has no pgrep/pkill, as before.
function findDevApps() {
  return hostPlatform === "win32"
    ? Promise.resolve([])
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.findDevApps(desktopDir));
}

function terminateDevApps() {
  return hostPlatform === "win32"
    ? Promise.resolve()
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.terminateDevApps(desktopDir));
}

let serverWatcher = null;

function startServerWatcher() {
  serverWatcher = NodeChildProcess.spawn("vp", ["pack", "--watch"], {
    cwd: serverDir,
    env: { ...process.env, T3CODE_SERVER_DEV_STAGE: "1" },
    stdio: ["ignore", "ignore", "inherit"],
    shell: hostPlatform === "win32",
  });
  serverWatcher.once("error", (error) => {
    console.error("[dev-electron] server rebuild watcher failed to start:", error.message);
  });
}

// The staged build has no web client, so the live one carries over.
function swapInStagedServerBuild() {
  const marker = NodePath.join(stagedServerDir, ".complete");
  if (!NodeFS.existsSync(marker)) return;
  const swapDir = NodePath.join(serverDir, "dist-swap");
  const retiredDir = NodePath.join(serverDir, "dist-prev");
  NodeFS.rmSync(swapDir, { recursive: true, force: true });
  NodeFS.renameSync(stagedServerDir, swapDir);
  // A rebuild that started meanwhile clears the marker; keep the live build then.
  if (!NodeFS.existsSync(NodePath.join(swapDir, ".complete"))) {
    NodeFS.rmSync(swapDir, { recursive: true, force: true });
    return;
  }
  NodeFS.rmSync(retiredDir, { recursive: true, force: true });
  NodeFS.renameSync(liveServerDir, retiredDir);
  NodeFS.renameSync(swapDir, liveServerDir);
  const retiredClient = NodePath.join(retiredDir, "client");
  if (NodeFS.existsSync(retiredClient)) {
    NodeFS.renameSync(retiredClient, NodePath.join(liveServerDir, "client"));
  }
  NodeFS.rmSync(retiredDir, { recursive: true, force: true });
}

function restartWithStagedServerBuild() {
  restartQueue = restartQueue
    .catch(() => undefined)
    .then(async () => {
      await stopApp();
      try {
        swapInStagedServerBuild();
      } catch (error) {
        console.error("[dev-electron] could not swap in the new server build:", error);
      }
      if (!shuttingDown) {
        startApp();
      }
    });
}

function startApp() {
  if (shuttingDown || currentApp !== null) {
    return;
  }

  const electronArgs = [
    devSupervisedLaunchFlag,
    ...(remoteDebuggingPort ? [`--remote-debugging-port=${remoteDebuggingPort}`] : []),
  ];
  const launchArgs = devProtocolClient
    ? electronArgs
    : [...electronArgs, `--t3code-dev-root=${desktopDir}`, "dist-electron/main.cjs"];
  const electronCommand = resolveElectronLaunchCommand(launchArgs);
  const app = NodeChildProcess.spawn(electronCommand.electronPath, electronCommand.args, {
    cwd: desktopDir,
    env: childEnv,
    stdio: "inherit",
  });

  currentApp = app;
  let settled = false;
  const stableTimer = setTimeout(() => {
    quickExits = 0;
  }, quickExitWindowMs);

  const onUnexpectedEnd = (reason) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(stableTimer);
    if (currentApp === app) {
      currentApp = null;
    }
    if (shuttingDown || expectedExits.has(app) || reason === null) {
      return;
    }
    void restartAfterUnexpectedExit(reason);
  };

  app.once("error", (error) => {
    onUnexpectedEnd(`failed to start (${error?.message ?? error})`);
  });

  app.once("exit", (code, signal) => {
    if (code === devRelaunchExitCode) {
      onUnexpectedEnd(null);
      if (!shuttingDown && !expectedExits.has(app)) {
        quickExits = 0;
        scheduleRestart();
      }
      return;
    }
    const exitedAbnormally = signal !== null || code !== 0;
    onUnexpectedEnd(exitedAbnormally ? `exited (${signal ?? `code ${code}`})` : null);
  });
}

async function restartAfterUnexpectedExit(reason) {
  // The stable timer resets quickExits once an app has run quickExitWindowMs, so a nonzero count
  // here means this app died soon after starting.
  quickExits += 1;
  const generation = rebuildGeneration;
  const holders = await findDevApps();
  // A rebuild during discovery owns the restart now.
  if (generation !== rebuildGeneration || shuttingDown) {
    return;
  }
  const holderNote =
    holders.length > 0
      ? `; T3 Code (Dev) pid ${holders.join(", ")} is still running and holds the single-instance lock`
      : "";
  if (quickExits >= maxQuickExits) {
    log(
      `T3 Code (Dev) ${reason} ${quickExits} times within ${quickExitWindowMs / 1000}s of starting${holderNote}. ` +
        "Not relaunching until the next rebuild.",
    );
    return;
  }
  const delay = quickExitBackoffMs * 2 ** (quickExits - 1);
  log(`T3 Code (Dev) ${reason}${holderNote}; relaunching in ${delay / 1000}s`);
  scheduleRestart(delay);
}

async function stopApp() {
  const app = currentApp;
  if (!app) {
    return;
  }

  currentApp = null;

  expectedExits.add(app);
  const exited =
    app.exitCode !== null || app.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => app.once("exit", resolve));
  app.kill("SIGTERM");
  killChildTreeByPid(app.pid, "TERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), forcedShutdownTimeoutMs)),
  ]);
  if (timedOut) {
    killChildTreeByPid(app.pid, "KILL");
    app.kill("SIGKILL");
  }

  // Also catches copies no child handle points at, such as one orphaned by an earlier supervisor.
  await terminateDevApps();
}

function scheduleRestart(delayMs = restartDebounceMs) {
  if (shuttingDown) {
    return;
  }

  if (restartTimer) {
    clearTimeout(restartTimer);
  }

  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartQueue = restartQueue
      .catch(() => undefined)
      .then(async () => {
        await stopApp();
        if (!shuttingDown) {
          startApp();
        }
      });
  }, delayMs);
}

function startWatchers() {
  for (const { directory, files } of watchedDirectories) {
    const watcher = NodeFS.watch(
      NodePath.join(desktopDir, directory),
      { persistent: true },
      (_eventType, filename) => {
        if (typeof filename !== "string" || !files.has(filename)) {
          return;
        }

        // A rebuild may fix whatever made the app exit early, so it gets a fresh set of tries.
        quickExits = 0;
        rebuildGeneration += 1;
        scheduleRestart();
      },
    );

    watchers.push(watcher);
  }
}

function killChildTree(signal) {
  if (hostPlatform === "win32") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(process.pid)], {
    stdio: "ignore",
  });
}

async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  for (const watcher of watchers) {
    watcher.close();
  }

  await stopApp();
  if (serverWatcher?.pid !== undefined) {
    serverWatcher.kill("SIGTERM");
    killChildTreeByPid(serverWatcher.pid, "TERM");
  }
  killChildTree("TERM");
  await new Promise((resolve) => {
    setTimeout(resolve, childTreeGracePeriodMs);
  });
  killChildTree("KILL");

  process.exit(exitCode);
}

// Signal 0 only probes; EPERM still means the process exists.
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// Watchers start after the first cleanup so a rebuild meanwhile cannot run a second cleanup
// that kills the app this one just launched.
await terminateDevApps();
NodeFS.rmSync(serverRestartRequestPath, { force: true });
startServerWatcher();
startApp();
startWatchers();

// The app writes this file when its "Restart to load server changes" button is clicked.
setInterval(() => {
  if (shuttingDown || !NodeFS.existsSync(serverRestartRequestPath)) return;
  NodeFS.rmSync(serverRestartRequestPath, { force: true });
  restartWithStagedServerBuild();
}, 1_000).unref();

// A runner killed without signalling us (closed agent shell, SIGKILL) would leave this watcher
// relaunching its app forever, holding the T3 home so the next dev:desktop server cannot start.
if (runnerPid > 0) {
  setInterval(() => {
    if (!isProcessAlive(runnerPid)) {
      void shutdown(0);
    }
  }, 1_000).unref();
}

process.once("SIGINT", () => {
  void shutdown(130);
});
process.once("SIGTERM", () => {
  void shutdown(143);
});
process.once("SIGHUP", () => {
  void shutdown(129);
});
// A parent killed without forwarding a signal leaves us reparented (to a subreaper on Linux, not
// necessarily PID 1), and nothing else would ever stop the restart loop. This only notices the
// death of our direct parent, so vite.config.ts launches us without a shell in between. Windows
// never reparents, and reading process.ppid there snapshots the process table.
if (hostPlatform !== "win32") {
  setInterval(() => {
    if (process.ppid !== parentPid) {
      void shutdown(129);
    }
  }, parentWatchIntervalMs).unref();
}

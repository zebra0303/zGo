import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import path from "path";

interface CommandTask {
  command: string;
  timeoutMs: number;
  timeout?: ReturnType<typeof setTimeout>;
  resolve: (val: string) => void;
  reject: (err: Error) => void;
  pending: boolean;
}

export interface MoveRecommendation {
  move: string;
  winrate: number;
  visits: number;
}

export interface StderrParseState {
  isReady: boolean;
  winRate: number;
  recommendations: MoveRecommendation[];
}

// KataGo engine state
let katagoProcess: ChildProcessWithoutNullStreams | null = null;
let isKatagoReady = false;
let isShuttingDown = false;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
const commandQueue: CommandTask[] = [];
let isProcessingQueue = false;
let responseBuffer = "";
let latestWinRate = 50.0;
let currentMultiRecommendations: MoveRecommendation[] = [];
let currentMaxVisits: number | null = null;
let currentBoardSize: number | null = null;
let currentHandicap: number | null = null;
let currentMoves: string[] = [];

// Crash backoff & circuit breaker state to prevent tight restart loops
let consecutiveRapidCrashes = 0;
let lastStartTimestamp = 0;
const BASE_RESTART_DELAY_MS = 3_000;
const MAX_RESTART_DELAY_MS = 60_000;
const RAPID_CRASH_WINDOW_MS = 30_000;
const MAX_CONSECUTIVE_RAPID_CRASHES = 5;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

// API queue state
const apiRequestQueue: { execute: () => Promise<void> }[] = [];
let isProcessingApiQueue = false;
let processedApiCount = 0;
const MAX_API_CALLS_BEFORE_RESTART = 500;
const MAX_API_QUEUE_SIZE = 50;

/**
 * Parse a single trimmed KataGo stderr line into readiness, root winrate, and move recommendations.
 * Updates winRate ONLY from explicit winrate lines or root search tree lines (never candidate move lines).
 */
export function parseKataGoStderrLine(
  line: string,
  state: StderrParseState,
): { becameReady: boolean } {
  const output = line.trim();
  let becameReady = false;

  if (!state.isReady && output.includes("GTP ready")) {
    state.isReady = true;
    becameReady = true;
  }

  const winrateMatch = output.match(/winrate\s*[:=]?\s*([0-9.]+)/i);
  if (winrateMatch) {
    const raw = parseFloat(winrateMatch[1]);
    // Normalize both 0..1 and 0..100 formats and clamp safely
    const pct = raw <= 1 ? raw * 100 : raw;
    state.winRate = Math.min(Math.max(pct, 0), 100);
  }

  // Only match the root search line (`: T ... W ...`); ignore candidate lines so worst move doesn't overwrite root winrate
  const rootTreeMatch = output.match(
    /^:\s*T\s+[-+0-9.a-z]+\s+W\s+([-+]?[0-9.]+)([c]?)/i,
  );
  if (rootTreeMatch) {
    state.recommendations = [];
    let utility = parseFloat(rootTreeMatch[1]);
    if (rootTreeMatch[2] === "c") utility /= 100;
    state.winRate = Math.min(Math.max(((utility + 1) / 2) * 100, 0), 100);
  }

  const moveTreeMatch = output.match(
    /^([A-Z][0-9]{1,2})\s*:\s*T\s+.*?\s+W\s+([-+]?[0-9.]+)([c]?).*?\sN\s+(\d+)/i,
  );
  if (moveTreeMatch) {
    let utility = parseFloat(moveTreeMatch[2]);
    if (moveTreeMatch[3] === "c") utility /= 100;
    const winrate = Math.min(Math.max(((utility + 1) / 2) * 100, 0), 100);
    state.recommendations.push({
      move: moveTreeMatch[1],
      winrate,
      visits: parseInt(moveTreeMatch[4], 10),
    });
  }

  return { becameReady };
}

export const getEngineState = () => ({
  get isReady() {
    return isKatagoReady;
  },
  get winRate() {
    return latestWinRate;
  },
  get recommendations() {
    return currentMultiRecommendations;
  },
  get maxVisits() {
    return currentMaxVisits;
  },
  set maxVisits(v: number | null) {
    currentMaxVisits = v;
  },
  get boardSize() {
    return currentBoardSize;
  },
  set boardSize(v: number | null) {
    currentBoardSize = v;
  },
  get handicap() {
    return currentHandicap;
  },
  set handicap(v: number | null) {
    currentHandicap = v;
  },
  get moves() {
    return currentMoves;
  },
  set moves(v: string[]) {
    currentMoves = v;
  },
  resetRecommendations() {
    currentMultiRecommendations = [];
  },
});

const rejectAllPendingCommands = (reason: string) => {
  const pending = commandQueue.splice(0, commandQueue.length);
  isProcessingQueue = false;
  for (const task of pending) {
    if (task.timeout) {
      clearTimeout(task.timeout);
      task.timeout = undefined;
    }
    task.reject(new Error(reason));
  }
};

const processNextCommand = () => {
  if (
    commandQueue.length === 0 ||
    isProcessingQueue ||
    !katagoProcess ||
    !isKatagoReady
  )
    return;
  const task = commandQueue[0];
  if (task.pending) return;
  isProcessingQueue = true;
  task.pending = true;

  // Start per-command timeout only when the command is actually written to KataGo stdin
  task.timeout = setTimeout(() => {
    const index = commandQueue.indexOf(task);
    if (index !== -1) {
      commandQueue.splice(index, 1);
      isProcessingQueue = false;
      console.error(
        `GTP command timeout: ${task.command}. Restarting engine...`,
      );
      startKataGo({ isAutoRestart: true });
      task.reject(new Error(`GTP command timeout: ${task.command}`));
    }
  }, task.timeoutMs);
  task.timeout.unref?.();

  try {
    katagoProcess.stdin.write(`${task.command}\n`);
  } catch (err) {
    if (task.timeout) {
      clearTimeout(task.timeout);
      task.timeout = undefined;
    }
    commandQueue.shift();
    isProcessingQueue = false;
    task.reject(
      err instanceof Error ? err : new Error("Failed writing to KataGo stdin"),
    );
    processNextCommand();
  }
};

export const stopKataGo = () => {
  isShuttingDown = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  rejectAllPendingCommands("KataGo Engine stopped.");
  if (katagoProcess) {
    const proc = katagoProcess;
    katagoProcess = null;
    isKatagoReady = false;
    console.log("Stopping KataGo Engine...");
    proc.kill("SIGTERM");
    // Escalate to SIGKILL if KataGo hangs during shutdown
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }, 3000).unref();
  }
};

export const startKataGo = (options?: { isAutoRestart?: boolean }) => {
  isShuttingDown = false;
  if (!options?.isAutoRestart) {
    // Manual startup or restart resets crash circuit breaker
    consecutiveRapidCrashes = 0;
  }
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  if (katagoProcess) {
    const oldProc = katagoProcess;
    katagoProcess = null;
    isKatagoReady = false;
    oldProc.kill("SIGTERM");
  }

  rejectAllPendingCommands("KataGo Engine restarted. Command aborted.");

  const modelPath = path.join(__dirname, "../../katago/katago-model.bin.gz");
  const configPath = path.join(__dirname, "../../katago/gtp_config.cfg");

  console.log("Starting KataGo Engine...");
  lastStartTimestamp = Date.now();
  const proc = spawn("katago", [
    "gtp",
    "-model",
    modelPath,
    "-config",
    configPath,
  ]);
  katagoProcess = proc;

  responseBuffer = "";
  currentMaxVisits = null;
  currentBoardSize = null;
  currentHandicap = null;
  currentMoves = [];

  // Guard every handler against stale process instances so old exit events never clobber new engine
  proc.on("error", (err) => {
    if (proc !== katagoProcess) return;
    console.error("KataGo process spawn/runtime error:", err.message);
    isKatagoReady = false;
    rejectAllPendingCommands(`KataGo process error: ${err.message}`);
  });

  proc.stdin.on("error", (err) => {
    if (proc !== katagoProcess) return;
    console.warn("KataGo stdin error:", err.message);
  });

  proc.stdout.on("data", (data: Buffer) => {
    if (proc !== katagoProcess) return;
    responseBuffer += data.toString();
    let doubleNewlineIndex = responseBuffer.search(/\n\s*\n/);
    while (doubleNewlineIndex !== -1) {
      const response = responseBuffer.substring(0, doubleNewlineIndex).trim();
      responseBuffer = responseBuffer
        .substring(doubleNewlineIndex)
        .replace(/^\s+/, "");
      if (commandQueue.length > 0 && commandQueue[0].pending) {
        const task = commandQueue.shift()!;
        if (task.timeout) {
          clearTimeout(task.timeout);
          task.timeout = undefined;
        }
        if (response.startsWith("="))
          task.resolve(response.substring(1).trim());
        else task.reject(new Error(`GTP Error: ${response}`));
        isProcessingQueue = false;
        processNextCommand();
      }
      doubleNewlineIndex = responseBuffer.search(/\n\s*\n/);
    }
  });

  let stderrBuffer = "";
  proc.stderr.on("data", (data: Buffer) => {
    if (proc !== katagoProcess) return;
    stderrBuffer += data.toString();
    const lines = stderrBuffer.split("\n");
    stderrBuffer = lines.pop() || "";
    const parseState: StderrParseState = {
      isReady: isKatagoReady,
      winRate: latestWinRate,
      recommendations: currentMultiRecommendations,
    };
    for (const line of lines) {
      const { becameReady } = parseKataGoStderrLine(line, parseState);
      isKatagoReady = parseState.isReady;
      latestWinRate = parseState.winRate;
      currentMultiRecommendations = parseState.recommendations;
      if (becameReady) {
        console.log("KataGo Engine is fully loaded and ready.");
        processNextCommand();
      }
    }
  });

  proc.on("exit", (code, signal) => {
    if (proc !== katagoProcess) return;
    katagoProcess = null;
    isKatagoReady = false;
    console.log(`KataGo Process exited with code ${code} and signal ${signal}`);
    if (stderrBuffer) {
      console.log("KataGo stderr before exit:", stderrBuffer);
    }
    rejectAllPendingCommands("KataGo process exited unexpectedly.");

    // Auto-recover with exponential backoff and a rapid-crash circuit breaker
    if (!isShuttingDown) {
      const uptimeMs = Date.now() - lastStartTimestamp;
      if (uptimeMs < RAPID_CRASH_WINDOW_MS) {
        consecutiveRapidCrashes += 1;
      } else {
        consecutiveRapidCrashes = 1;
      }

      if (consecutiveRapidCrashes > MAX_CONSECUTIVE_RAPID_CRASHES) {
        console.error(
          `KataGo crashed ${consecutiveRapidCrashes} times rapidly; halting auto-restart until manual restart.`,
        );
        return;
      }

      const backoffMs = Math.min(
        BASE_RESTART_DELAY_MS * Math.pow(2, consecutiveRapidCrashes - 1),
        MAX_RESTART_DELAY_MS,
      );
      console.warn(
        `Scheduling KataGo restart in ${backoffMs}ms (attempt ${consecutiveRapidCrashes}/${MAX_CONSECUTIVE_RAPID_CRASHES})`,
      );
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!isShuttingDown && !katagoProcess) {
          startKataGo({ isAutoRestart: true });
        }
      }, backoffMs);
      restartTimer.unref?.();
    }
  });
};

export const sendCommand = (
  command: string,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const task: CommandTask = {
      command,
      timeoutMs,
      resolve: (val) => {
        if (task.timeout) {
          clearTimeout(task.timeout);
          task.timeout = undefined;
        }
        resolve(val);
      },
      reject: (err) => {
        if (task.timeout) {
          clearTimeout(task.timeout);
          task.timeout = undefined;
        }
        reject(err);
      },
      pending: false,
    };

    commandQueue.push(task);
    if (!isProcessingQueue) processNextCommand();
  });
};

export const enqueueApiTask = (execute: () => Promise<void>): boolean => {
  if (apiRequestQueue.length >= MAX_API_QUEUE_SIZE) {
    return false;
  }
  apiRequestQueue.push({ execute });
  void processApiQueue();
  return true;
};

const processApiQueue = async () => {
  if (isProcessingApiQueue) return;
  isProcessingApiQueue = true;
  while (apiRequestQueue.length > 0) {
    const task = apiRequestQueue.shift()!;
    try {
      await task.execute();
      processedApiCount++;
    } catch (err) {
      console.error("Task failed in queue:", err);
    }
  }
  isProcessingApiQueue = false;
  if (processedApiCount > MAX_API_CALLS_BEFORE_RESTART && !isProcessingQueue) {
    console.log(
      `Processed ${processedApiCount} AI requests. Restarting KataGo to free memory...`,
    );
    processedApiCount = 0;
    startKataGo();
  }
};

import { Router, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import {
  sendCommand,
  getEngineState,
  enqueueApiTask,
  startKataGo,
} from "../katago/engine";
import {
  coordsToGtp,
  gtpToCoords,
  getHandicapStones,
  Coords,
} from "../katago/coords";
import { setupBoard, scorePositionWithKataGo } from "../katago/scoring";
import { getMoveTactics, getDetailedExplanation } from "../katago/tactics";
import { isValidHandicap } from "../lib/goLogic";
import { t } from "../shared/lib/i18n";
import {
  AuthenticatedRequest,
  requireAdmin,
  requireAdminOrRoomToken,
} from "../middleware/auth";

import db from "../db";

const router = Router();

// Rate-limit KataGo endpoints to prevent CPU/queue exhaustion
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many AI requests, please slow down." },
});

// Stricter rate limiter for full-game SSE analysis
const analyzeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many game analysis requests, please wait a minute." },
});

const MAX_ROOM_ANALYZE_MOVES = 500;
const activeRoomAnalyses = new Set<string>();

/** Validate integer board coordinates within [0, boardSize - 1]. */
export function isValidCoord(
  coord: unknown,
  boardSize: number,
): coord is Coords {
  if (!coord || typeof coord !== "object") return false;
  const { x, y } = coord as Record<string, unknown>;
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    x < boardSize &&
    y >= 0 &&
    y < boardSize
  );
}

/** Validate boardSize, handicap (0 or 2..9 on >=9x9), and move coordinates to prevent GTP injection. */
export function isValidBoardParams(
  boardSize: unknown,
  handicap: unknown,
  moves?: unknown,
  maxMoves = 1000,
): boardSize is number {
  if (
    typeof boardSize !== "number" ||
    !Number.isInteger(boardSize) ||
    boardSize < 5 ||
    boardSize > 19
  ) {
    return false;
  }
  if (typeof handicap !== "number" || !isValidHandicap(boardSize, handicap)) {
    return false;
  }
  if (moves !== undefined) {
    if (!Array.isArray(moves) || moves.length > maxMoves) return false;
    for (const m of moves) {
      if (m === null) continue;
      if (!isValidCoord(m, boardSize)) {
        return false;
      }
    }
  }
  return true;
}

/** Validate 2D board matrix shape and cell values against boardSize. */
export function isValidBoardMatrix(
  board: unknown,
  boardSize: number,
): board is (string | null)[][] {
  if (!Array.isArray(board) || board.length !== boardSize) return false;
  for (const row of board) {
    if (!Array.isArray(row) || row.length !== boardSize) return false;
    for (const cell of row) {
      if (cell !== null && cell !== "BLACK" && cell !== "WHITE") {
        return false;
      }
    }
  }
  return true;
}

/** Validate optional teacherVisits within [10, 2000] rejecting NaN/Infinity. */
export function isValidTeacherVisits(visits: unknown): boolean {
  if (visits === undefined) return true;
  return (
    typeof visits === "number" &&
    Number.isFinite(visits) &&
    Number.isInteger(visits) &&
    visits >= 10 &&
    visits <= 2000
  );
}

/** Validate optional aiDifficulty within integer range [1, 10]. */
export function isValidAiDifficulty(difficulty: unknown): boolean {
  if (difficulty === undefined) return true;
  return (
    typeof difficulty === "number" &&
    Number.isFinite(difficulty) &&
    Number.isInteger(difficulty) &&
    difficulty >= 1 &&
    difficulty <= 10
  );
}

/** Validate optional critique coordinate payload bounds. */
export function isValidCritiqueCoords(
  lastUserMove: unknown,
  lastRecommendations: unknown,
  boardSize: number,
): boolean {
  if (lastUserMove !== undefined && !isValidCoord(lastUserMove, boardSize)) {
    return false;
  }
  if (lastRecommendations !== undefined) {
    if (
      !Array.isArray(lastRecommendations) ||
      lastRecommendations.length > 20
    ) {
      return false;
    }
    for (const rec of lastRecommendations) {
      if (!isValidCoord(rec, boardSize)) return false;
    }
  }
  return true;
}

/** Compute synchronous pure-JS tactical critique without invoking KataGo. */
export function computeCritique(
  board: (string | null)[][],
  currentPlayer: "BLACK" | "WHITE",
  lastUserMove: Coords | undefined,
  lastRecommendations: Coords[] | undefined,
  language: string,
  boardSize: number,
): string | null {
  if (
    !lastUserMove ||
    !lastRecommendations ||
    lastRecommendations.length === 0
  ) {
    return null;
  }

  const isFollowed = lastRecommendations.some(
    (rec) => rec.x === lastUserMove.x && rec.y === lastUserMove.y,
  );
  if (isFollowed) return null;

  const color = currentPlayer === "BLACK" ? "B" : "W";
  const lastBestMove = lastRecommendations[0];
  const uT = getMoveTactics(
    lastUserMove.x,
    lastUserMove.y,
    board,
    color,
    language,
    boardSize,
  );
  const bT = getMoveTactics(
    lastBestMove.x,
    lastBestMove.y,
    board,
    color,
    language,
    boardSize,
  );

  const key =
    bT.urgency < uT.urgency
      ? "ai.critique.missedUrgent"
      : "ai.critique.efficientMove";
  return t(language, key, {
    label: bT.label,
    bestMove: coordsToGtp(lastBestMove.x, lastBestMove.y, boardSize),
    userMove: coordsToGtp(lastUserMove.x, lastUserMove.y, boardSize),
  });
}

/** Helper to fetch system settings from DB with fallback */
const getSetting = (key: string, defaultValue: string): string => {
  try {
    const row = db
      .prepare("SELECT value FROM system_settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row ? row.value : defaultValue;
  } catch {
    return defaultValue;
  }
};

interface AIMoveBody {
  board: (string | null)[][];
  currentPlayer: string;
  isHintRequest: boolean;
  aiDifficulty?: number;
  teacherVisits?: number;
  lastUserMove?: Coords;
  lastRecommendations?: Coords[];
  moves?: (Coords | null)[];
  language?: string;
  boardSize?: number;
  handicap?: number;
}

interface CritiqueBody {
  board: (string | null)[][];
  currentPlayer: string;
  lastUserMove?: Coords;
  lastRecommendations?: Coords[];
  language?: string;
  boardSize?: number;
}

interface AnalyzeBody {
  moves: (Coords | null)[];
  boardSize?: number;
  handicap?: number;
}

interface ScoreBody {
  moves: (Coords | null)[];
  boardSize?: number;
  handicap?: number;
}

const VISITS_MAP: Record<number, number> = {
  1: 1,
  2: 1,
  3: 1,
  4: 1,
  5: 1,
  6: 2,
  7: 5,
  8: 10,
  9: 50,
  10: 100,
};

// Lightweight synchronous critique endpoint — computes JS tactics critique without invoking KataGo
router.post(
  "/critique",
  requireAdmin,
  aiLimiter,
  (req: Request, res: Response) => {
    const {
      board,
      currentPlayer,
      lastUserMove,
      lastRecommendations,
      language = "ko",
      boardSize = 19,
    } = (req.body ?? {}) as CritiqueBody;

    if (!isValidBoardParams(boardSize, 0)) {
      return res.status(400).json({ error: "Invalid boardSize" });
    }
    if (currentPlayer !== "BLACK" && currentPlayer !== "WHITE") {
      return res.status(400).json({ error: "Invalid currentPlayer" });
    }
    if (!isValidBoardMatrix(board, boardSize)) {
      return res.status(400).json({ error: "Invalid board state" });
    }
    if (
      !lastUserMove ||
      !Array.isArray(lastRecommendations) ||
      lastRecommendations.length === 0 ||
      !isValidCritiqueCoords(lastUserMove, lastRecommendations, boardSize)
    ) {
      return res
        .status(400)
        .json({ error: "Invalid lastUserMove or lastRecommendations" });
    }

    const critique = computeCritique(
      board,
      currentPlayer,
      lastUserMove,
      lastRecommendations,
      language === "en" ? "en" : "ko",
      boardSize,
    );

    return res.json({ critique });
  },
);

router.post(
  "/move",
  requireAdmin,
  aiLimiter,
  async (req: Request, res: Response) => {
    const {
      board,
      currentPlayer,
      isHintRequest,
      aiDifficulty,
      teacherVisits,
      lastUserMove,
      lastRecommendations,
      moves,
      language = "ko",
      boardSize = 19,
      handicap = 0,
    } = (req.body ?? {}) as AIMoveBody;

    if (!isValidBoardParams(boardSize, handicap, moves)) {
      return res
        .status(400)
        .json({ error: "Invalid board parameters or moves" });
    }
    if (currentPlayer !== "BLACK" && currentPlayer !== "WHITE") {
      return res.status(400).json({ error: "Invalid currentPlayer" });
    }
    if (!isValidBoardMatrix(board, boardSize)) {
      return res.status(400).json({ error: "Invalid board state" });
    }
    if (!isValidTeacherVisits(teacherVisits)) {
      return res.status(400).json({
        error: "teacherVisits must be an integer between 10 and 2000",
      });
    }
    if (!isValidAiDifficulty(aiDifficulty)) {
      return res
        .status(400)
        .json({ error: "aiDifficulty must be an integer between 1 and 10" });
    }
    if (!isValidCritiqueCoords(lastUserMove, lastRecommendations, boardSize)) {
      return res
        .status(400)
        .json({ error: "Invalid lastUserMove or lastRecommendations" });
    }

    const engine = getEngineState();
    if (!engine.isReady)
      return res.status(503).json({ error: "AI Engine not ready yet" });

    const safeLanguage = language === "en" ? "en" : "ko";

    const executeKataGoTask = async (): Promise<void> => {
      const startTime = Date.now();
      try {
        const rawDelay = parseInt(getSetting("ai_move_delay", "0"), 10);
        const moveDelay = Number.isFinite(rawDelay)
          ? Math.min(Math.max(0, rawDelay), 10_000)
          : 0;

        let targetVisits = isHintRequest
          ? (teacherVisits ?? 330)
          : aiDifficulty
            ? VISITS_MAP[aiDifficulty] || 100
            : 100;

        // Apply global engine performance tuning (Thinking Depth Multiplier)
        const rawVisitsMul = parseFloat(
          getSetting("ai_visits_multiplier", "1.0"),
        );
        const visitsMultiplier = Number.isFinite(rawVisitsMul)
          ? Math.min(Math.max(0.1, rawVisitsMul), 5.0)
          : 1.0;
        targetVisits = Math.max(1, Math.round(targetVisits * visitsMultiplier));

        if (engine.maxVisits !== targetVisits) {
          try {
            await sendCommand(`kata-set-param maxVisits ${targetVisits}`);
            engine.maxVisits = targetVisits;
          } catch (e) {
            console.warn("Failed to set maxVisits:", (e as Error).message);
          }
        }

        // Adjust parameters for amateur levels
        if (!isHintRequest && aiDifficulty) {
          try {
            let temperature = 0.1;
            let playoutAdvantage = 0.0;

            if (aiDifficulty === 1) {
              temperature = 5.0; // Extreme randomness for beginner level
              playoutAdvantage = -3.0; // KataGo minimum allowed value
            } else if (aiDifficulty <= 3) {
              temperature = 3.0;
              playoutAdvantage = -3.0;
            } else if (aiDifficulty <= 5) {
              temperature = 2.0;
              playoutAdvantage = -2.0;
            } else if (aiDifficulty <= 7) {
              temperature = 1.0;
              playoutAdvantage = -1.0;
            } else if (aiDifficulty <= 9) {
              temperature = 0.5;
              playoutAdvantage = -0.5;
            }

            // Apply global engine performance tuning (Error Frequency Multiplier)
            const rawTempMul = parseFloat(
              getSetting("ai_temp_multiplier", "1.0"),
            );
            const tempMultiplier = Number.isFinite(rawTempMul)
              ? Math.min(Math.max(0.1, rawTempMul), 5.0)
              : 1.0;
            temperature = Math.min(5.0, temperature * tempMultiplier);

            await sendCommand(
              `kata-set-param chosenMoveTemperature ${temperature}`,
            );
            await sendCommand(
              `kata-set-param playoutDoublingAdvantage ${playoutAdvantage}`,
            );

            // Disable resignation for all amateur levels (1-10) to ensure completion
            await sendCommand("kata-set-param allowResignation false");

            // Level 1: randomly pick from more candidates by not pruning bad moves
            if (aiDifficulty === 1) {
              await sendCommand(`kata-set-param chosenMoveSubtract 0`);
              await sendCommand(`kata-set-param chosenMovePrune 0`);
            } else {
              await sendCommand(`kata-set-param chosenMoveSubtract 0`);
              await sendCommand(`kata-set-param chosenMovePrune 1`);
            }
          } catch (e) {
            console.warn("Failed to set amateur params:", (e as Error).message);
          }
        } else {
          // Reset all amateur overrides including chosenMovePrune so Lv 1 settings never leak into hints
          try {
            await sendCommand(`kata-set-param chosenMoveTemperature 0.1`);
            await sendCommand(`kata-set-param playoutDoublingAdvantage 0.0`);
            await sendCommand(`kata-set-param chosenMoveSubtract 0`);
            await sendCommand(`kata-set-param chosenMovePrune 1`);
            await sendCommand("kata-set-param allowResignation true");
          } catch {
            // Ignore reset errors
          }
        }

        await setupBoard(boardSize, handicap, moves);

        const color = currentPlayer === "BLACK" ? "B" : "W";
        const critique = computeCritique(
          board,
          currentPlayer,
          lastUserMove,
          lastRecommendations,
          safeLanguage,
          boardSize,
        );

        const sendDelayedResponse = (data: Record<string, unknown>) => {
          const elapsedTime = Date.now() - startTime;
          const remainingDelay = Math.max(0, moveDelay - elapsedTime);
          const sendNow = () => {
            // Guard against client disconnect before delayed response fires
            if (!res.headersSent && !res.writableEnded) {
              res.json(data);
            }
          };
          if (remainingDelay > 0) {
            setTimeout(sendNow, remainingDelay);
          } else {
            sendNow();
          }
        };

        if (isHintRequest) {
          engine.resetRecommendations();
          const response = await sendCommand(`genmove ${color}`);
          const lowRes = response.trim().toLowerCase();
          const coords = gtpToCoords(response, boardSize);

          // Undo any non-resign genmove (including "pass") BEFORE returning so KataGo stays synced
          if (lowRes !== "resign") {
            try {
              await sendCommand("undo");
            } catch (e) {
              console.warn("Undo failed:", (e as Error).message);
            }
          }

          if (!coords) {
            sendDelayedResponse({
              pass: true,
              explanation: t(safeLanguage, "ai.critique.noPlayable"),
              critique,
            });
            return;
          }

          const recs = engine.recommendations
            .sort((a, b) => b.visits - a.visits)
            .slice(0, 3)
            .map((r) => {
              // Filter out non-coordinate moves (e.g. "pass") to prevent null dereference
              const loc = gtpToCoords(r.move, boardSize);
              if (!loc) return null;
              return {
                ...loc,
                gtpMove: r.move,
                winRate: r.winrate,
                visits: r.visits,
                explanation: getDetailedExplanation(
                  loc.x,
                  loc.y,
                  board,
                  color,
                  safeLanguage,
                  boardSize,
                ),
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);

          if (recs.length === 0)
            recs.push({
              ...coords,
              gtpMove: response,
              winRate: engine.winRate,
              visits: 100,
              explanation: getDetailedExplanation(
                coords.x,
                coords.y,
                board,
                color,
                safeLanguage,
                boardSize,
              ),
            });

          sendDelayedResponse({
            recommendations: recs,
            winRate: engine.winRate,
            critique,
          });
        } else {
          const response = await sendCommand(`genmove ${color}`);
          const lowRes = response.trim().toLowerCase();

          if (lowRes === "pass") {
            engine.moves.push(`play ${color} pass`);
            sendDelayedResponse({ pass: true });
            return;
          }
          if (lowRes === "resign") {
            sendDelayedResponse({ resign: true });
            return;
          }

          engine.moves.push(`play ${color} ${response}`);

          sendDelayedResponse({
            move: gtpToCoords(response, boardSize),
            winRate: engine.winRate,
          });
        }
      } catch (err) {
        console.error("API Error in /api/ai/move:", err);
        if (!res.headersSent && !res.writableEnded)
          res.status(500).json({ error: "AI move generation failed" });
      }
    };

    if (!enqueueApiTask(executeKataGoTask)) {
      return res.status(503).json({ error: "AI queue is busy, please retry." });
    }
  },
);

router.post(
  "/analyze-game",
  requireAdminOrRoomToken,
  analyzeLimiter,
  (req: Request, res: Response) => {
    const auth = (req as AuthenticatedRequest).auth;
    const isRoomToken = auth?.type === "online_room";
    const maxMoves = isRoomToken ? MAX_ROOM_ANALYZE_MOVES : 1000;

    const {
      moves,
      boardSize = 19,
      handicap = 0,
    } = (req.body ?? {}) as AnalyzeBody;

    if (
      !Array.isArray(moves) ||
      !isValidBoardParams(boardSize, handicap, moves, maxMoves)
    ) {
      return res
        .status(400)
        .json({ error: "Invalid board parameters or moves" });
    }

    const engine = getEngineState();
    if (!engine.isReady)
      return res.status(503).json({ error: "AI Engine not ready yet" });

    // Limit online room tokens to 1 concurrent game analysis globally to protect KataGo throughput
    let roomLockKey: string | null = null;
    if (isRoomToken) {
      if (activeRoomAnalyses.size >= 1) {
        return res
          .status(429)
          .json({ error: "Another online analysis is already in progress." });
      }
      roomLockKey = auth.roomId;
      activeRoomAnalyses.add(roomLockKey);
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    let aborted = false;
    res.on("close", () => {
      aborted = true;
    });

    const safeWrite = (payload: object) => {
      if (!aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const releaseRoomLock = () => {
      if (roomLockKey) {
        activeRoomAnalyses.delete(roomLockKey);
        roomLockKey = null;
      }
    };

    // Route analysis through enqueueApiTask to eliminate concurrent spin-wait queue races
    const enqueued = enqueueApiTask(async () => {
      if (aborted) {
        releaseRoomLock();
        if (!res.writableEnded) res.end();
        return;
      }

      const prevMaxVisits = engine.maxVisits;
      try {
        // Invalidate cached engine board state since analysis replays a separate game
        engine.boardSize = null;
        engine.handicap = null;
        engine.moves = [];

        // Explicitly reset amateur overrides before analyzing so evaluations are neutral
        try {
          await sendCommand(`kata-set-param playoutDoublingAdvantage 0.0`);
          await sendCommand(`kata-set-param chosenMoveTemperature 0.0`);
          await sendCommand(`kata-set-param chosenMoveSubtract 0`);
          await sendCommand(`kata-set-param chosenMovePrune 1`);
          await sendCommand(`kata-set-param allowResignation false`);
          await sendCommand(`kata-set-param maxVisits 50`);
          engine.maxVisits = 50;
        } catch (e) {
          console.warn("Failed to set analysis params:", (e as Error).message);
        }

        await sendCommand(`boardsize ${boardSize}`);
        // Standard komi: 0.5 for handicap games, 6.5 for even games
        await sendCommand(`komi ${handicap > 0 ? "0.5" : "6.5"}`);
        await sendCommand("clear_board");
        if (handicap > 0) {
          const stones = getHandicapStones(boardSize, handicap);
          const handicapGtp = stones
            .map((s) => coordsToGtp(s.x, s.y, boardSize))
            .join(" ");
          if (handicapGtp)
            await sendCommand(`set_free_handicap ${handicapGtp}`);
        }

        safeWrite({ moveIndex: 0, winRate: 50 });

        for (let i = 1; i < moves.length; i++) {
          if (aborted) break;
          const move = moves[i];
          const color =
            handicap > 0
              ? (i - 1) % 2 === 0
                ? "W"
                : "B"
              : (i - 1) % 2 === 0
                ? "B"
                : "W";

          if (move) {
            try {
              await sendCommand(
                `play ${color} ${coordsToGtp(move.x, move.y, boardSize)}`,
              );
            } catch {
              safeWrite({ moveIndex: i, winRate: 50 });
              continue;
            }
          } else {
            await sendCommand(`play ${color} pass`);
          }

          if (aborted) break;

          const nextColor = color === "B" ? "W" : "B";
          let genRes: string;
          try {
            genRes = await sendCommand(`genmove ${nextColor}`);
          } catch {
            safeWrite({ moveIndex: i, winRate: 50 });
            continue;
          }

          await new Promise((resolve) => setTimeout(resolve, 50));

          // Abort cleanly if undo fails so remaining moves are not analyzed on a desynced board
          if (genRes.trim().toLowerCase() !== "resign") {
            try {
              await sendCommand("undo");
            } catch (undoErr) {
              console.error("[Analysis] Undo failed; aborting:", undoErr);
              safeWrite({ error: "Game analysis failed" });
              return;
            }
          }

          const blackWinRate =
            nextColor === "B" ? engine.winRate : 100 - engine.winRate;
          safeWrite({
            moveIndex: i,
            winRate: Math.round(blackWinRate * 100) / 100,
          });
        }

        safeWrite({ done: true });
      } catch (err) {
        console.error("[Analysis] Error:", err);
        safeWrite({ error: "Game analysis failed" });
      } finally {
        // Always restore prevMaxVisits even on abort or error
        if (prevMaxVisits && prevMaxVisits !== 50 && engine.isReady) {
          try {
            await sendCommand(`kata-set-param maxVisits ${prevMaxVisits}`);
            engine.maxVisits = prevMaxVisits;
          } catch {
            /* ignore restore errors */
          }
        }
        // Force fresh board sync on next /move or /score request
        engine.boardSize = null;
        engine.handicap = null;
        engine.moves = [];
        releaseRoomLock();
        if (!res.writableEnded) res.end();
      }
    });

    if (!enqueued) {
      releaseRoomLock();
      safeWrite({ error: "AI queue is busy, please retry." });
      if (!res.writableEnded) res.end();
    }
  },
);

router.post(
  "/score",
  requireAdminOrRoomToken,
  aiLimiter,
  async (req: Request, res: Response) => {
    const {
      moves,
      boardSize = 19,
      handicap = 0,
    } = (req.body ?? {}) as ScoreBody;

    if (!isValidBoardParams(boardSize, handicap, moves)) {
      return res
        .status(400)
        .json({ error: "Invalid board parameters or moves" });
    }

    const engine = getEngineState();
    if (!engine.isReady)
      return res.status(503).json({ error: "AI Engine not ready yet" });

    try {
      const result = await scorePositionWithKataGo(moves, boardSize, handicap);
      if (!res.headersSent && !res.writableEnded) {
        res.json({
          score: result.score,
          deadStones: result.deadStones,
          error: result.error,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("queue is busy") || msg.includes("not ready")) {
        return res.status(503).json({ error: msg });
      }
      console.error("API Error in /api/ai/score:", err);
      if (!res.headersSent && !res.writableEnded)
        res.status(500).json({ error: "Failed to score game" });
    }
  },
);

router.post(
  "/restart",
  requireAdmin,
  aiLimiter,
  (_req: Request, res: Response) => {
    try {
      startKataGo();
      res.json({ success: true, message: "Engine restarted manually." });
    } catch (err) {
      console.error("API Error in /api/ai/restart:", err);
      res.status(500).json({ error: "Failed to restart engine" });
    }
  },
);

export default router;

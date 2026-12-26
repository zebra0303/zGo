import { sendCommand, getEngineState, enqueueApiTask } from "./engine";
import { coordsToGtp, gtpToCoords, getHandicapStones, Coords } from "./coords";

export interface KataGoScoreResult {
  score: string;
  deadStones: Coords[];
  error: "NOT_FINISHED" | null;
  winner: "BLACK" | "WHITE" | "DRAW" | null;
  resultText: string | null;
}

/**
 * Sync KataGo board state incrementally or via full reset.
 * Uses komi 0.5 for handicap games and komi 6.5 for even games.
 */
export const setupBoard = async (
  boardSize: number,
  handicap: number,
  moves?: (Coords | null)[],
): Promise<void> => {
  const engine = getEngineState();
  const moveCommands: string[] = [];

  if (moves && Array.isArray(moves)) {
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i];
      const moveColor =
        handicap > 0 ? (i % 2 === 0 ? "W" : "B") : i % 2 === 0 ? "B" : "W";
      const cmd = move
        ? `play ${moveColor} ${coordsToGtp(move.x, move.y, boardSize)}`
        : `play ${moveColor} pass`;
      moveCommands.push(cmd);
    }
  }

  const needsFullReset =
    engine.boardSize !== boardSize ||
    engine.handicap !== handicap ||
    engine.moves.length > moveCommands.length;

  let matchingPrefixCount = 0;
  if (!needsFullReset) {
    for (let i = 0; i < engine.moves.length; i++) {
      if (engine.moves[i] === moveCommands[i]) {
        matchingPrefixCount++;
      } else {
        break;
      }
    }
  }

  if (needsFullReset || matchingPrefixCount < engine.moves.length) {
    await sendCommand(`boardsize ${boardSize}`);
    await sendCommand(`komi ${handicap > 0 ? "0.5" : "6.5"}`);
    await sendCommand("clear_board");

    if (handicap > 0) {
      const stones = getHandicapStones(boardSize, handicap);
      const handicapGtp = stones
        .map((s) => coordsToGtp(s.x, s.y, boardSize))
        .join(" ");
      if (handicapGtp) await sendCommand(`set_free_handicap ${handicapGtp}`);
    }

    for (const cmd of moveCommands) {
      try {
        await sendCommand(cmd);
      } catch (e) {
        console.warn(`Ignoring illegal move: ${cmd}`, (e as Error).message);
      }
    }
  } else {
    for (let i = matchingPrefixCount; i < moveCommands.length; i++) {
      try {
        await sendCommand(moveCommands[i]);
      } catch (e) {
        console.warn(
          `Ignoring illegal move: ${moveCommands[i]}`,
          (e as Error).message,
        );
      }
    }
  }

  engine.boardSize = boardSize;
  engine.handicap = handicap;
  engine.moves = moveCommands;
};

/** Parse a KataGo GTP `final_score` string into winner + formatted resultText. */
export function parseFinalScore(rawScore: string): {
  winner: "BLACK" | "WHITE" | "DRAW" | null;
  resultText: string | null;
} {
  const score = rawScore.trim();
  if (!score) return { winner: null, resultText: null };
  if (score === "0" || score === "D+0") {
    return { winner: "DRAW", resultText: "Draw" };
  }
  const match = score.match(/^([BW])\+([0-9.]+)$/i);
  if (!match) return { winner: null, resultText: null };
  const winner = match[1].toUpperCase() === "B" ? "BLACK" : "WHITE";
  const winnerLabel = winner === "BLACK" ? "Black" : "White";
  return { winner, resultText: `${winnerLabel} +${match[2]}` };
}

/**
 * Score a completed/current position via the serialized KataGo API queue.
 * Shared by POST /api/ai/score and online double-pass resolution so online games score once on the server.
 */
export function scorePositionWithKataGo(
  moves: (Coords | null)[],
  boardSize: number,
  handicap: number,
): Promise<KataGoScoreResult> {
  return new Promise((resolve, reject) => {
    const engine = getEngineState();
    if (!engine.isReady) {
      reject(new Error("AI Engine not ready yet"));
      return;
    }

    const enqueued = enqueueApiTask(async () => {
      try {
        await setupBoard(boardSize, handicap, moves);

        let scoreResponse: string;
        let scoreUnavailable = false;
        try {
          const rawScore = await sendCommand("final_score");
          scoreResponse = rawScore.trim();
        } catch (e) {
          console.warn("final_score failed:", (e as Error).message);
          scoreResponse = "Score unavailable (game may not be finished)";
          scoreUnavailable = true;
        }

        let deadStones: Coords[] = [];
        try {
          const deadStonesResponse = await sendCommand(
            "final_status_list dead",
          );
          if (deadStonesResponse?.trim()) {
            deadStones = deadStonesResponse
              .trim()
              .split(/\s+/)
              .filter((gtp) => gtp.length >= 2)
              .map((gtp) => gtpToCoords(gtp, boardSize))
              .filter((coord): coord is Coords => coord !== null);
          }
        } catch (e) {
          console.warn("final_status_list dead failed:", (e as Error).message);
        }

        const parsed = scoreUnavailable
          ? { winner: null, resultText: null }
          : parseFinalScore(scoreResponse);

        resolve({
          score: scoreResponse,
          deadStones,
          error: scoreUnavailable ? "NOT_FINISHED" : null,
          winner: parsed.winner,
          resultText: parsed.resultText,
        });
      } catch (err) {
        reject(err);
      }
    });

    if (!enqueued) {
      reject(new Error("AI queue is busy, please retry."));
    }
  });
}

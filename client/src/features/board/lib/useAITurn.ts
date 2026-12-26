import { useEffect, useRef, useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { useGameStore, getPathToNode } from "@/entities/match/model/store";
import { fetchAIMove } from "@/shared/api/gameApi";
import { playStoneSound, playPassSound } from "@/shared/lib/sound";
import { buildMoveHistory } from "@/shared/lib/goUtils";
import { useToastStore } from "@/shared/model/toastStore";
import i18n from "@/shared/config/i18n";

/**
 * Hook that manages AI auto-play in PvAI mode.
 * Extracted from SidebarWidget to reduce complexity (SRP).
 *
 * Uses a ref-based closure pattern and reads sound/language dynamically via getState()
 * so toggling mute, volume, language, or winrate updates never aborts in-flight AI thinking.
 */
export const useAITurn = () => {
  const {
    board,
    currentPlayer,
    currentNode,
    gameMode,
    aiDifficulty,
    humanPlayerColor,
    placeStone,
    passTurn,
    resignGame,
    isGameOver,
    isReviewMode,
    boardSize,
    handicap,
    updateWinRate,
    gameTree,
    aiForceTurnCounter,
  } = useGameStore(
    useShallow((s) => ({
      board: s.board,
      currentPlayer: s.currentPlayer,
      currentNode: s.currentNode,
      gameMode: s.gameMode,
      aiDifficulty: s.aiDifficulty,
      humanPlayerColor: s.humanPlayerColor,
      placeStone: s.placeStone,
      passTurn: s.passTurn,
      resignGame: s.resignGame,
      isGameOver: s.isGameOver,
      isReviewMode: s.isReviewMode,
      boardSize: s.boardSize,
      handicap: s.handicap,
      updateWinRate: s.updateWinRate,
      gameTree: s.gameTree,
      aiForceTurnCounter: s.aiForceTurnCounter,
    })),
  );

  const getMoveHistory = useCallback(() => {
    const path = getPathToNode(gameTree, currentNode.id) || [currentNode];
    return buildMoveHistory(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentNode.id, gameTree]);

  // Ref-based closure to avoid re-triggering effect when gameTree changes
  const stableRef = useRef({
    getMoveHistory,
    updateWinRate,
    currentNodeId: currentNode.id,
  });
  // Sync ref inside an effect to comply with React 19 hooks rules
  useEffect(() => {
    stableRef.current = {
      getMoveHistory,
      updateWinRate,
      currentNodeId: currentNode.id,
    };
  });

  useEffect(() => {
    let isActive = true;
    const abortController = new AbortController();

    const playAITurn = async () => {
      if (
        isGameOver ||
        isReviewMode ||
        gameMode !== "PvAI" ||
        currentPlayer === humanPlayerColor
      )
        return;

      const moveHistory = stableRef.current.getMoveHistory();

      const MAX_RETRIES = 3;
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Read language dynamically so changing UI language does not abort in-flight AI request
          const { language } = useGameStore.getState();
          const response = await fetchAIMove(
            board,
            currentPlayer,
            aiDifficulty,
            moveHistory,
            abortController.signal,
            language,
            boardSize,
            handicap,
          );
          if (!isActive) return;

          // Check numeric type explicitly so a 0% winRate is not skipped as falsy
          if (typeof response.winRate === "number") {
            const blackWinRate =
              currentPlayer === "BLACK"
                ? response.winRate
                : 100 - response.winRate;
            stableRef.current.updateWinRate(
              stableRef.current.currentNodeId,
              blackWinRate,
            );
          }

          // Read latest sound preferences at playback time so mute/volume changes don't restart AI turn
          const { soundEnabled, soundVolume } = useGameStore.getState();

          if (response.pass) {
            passTurn();
            playPassSound(soundEnabled, soundVolume);
          } else if (response.resign) {
            resignGame();
          } else if (response.move) {
            placeStone(response.move.x, response.move.y);
            playStoneSound(soundEnabled, soundVolume);
          }
          return;
        } catch (err) {
          const error = err as Error;
          if (
            error?.name === "AbortError" ||
            error?.message?.includes("abort")
          ) {
            return;
          }
          if (attempt < MAX_RETRIES) {
            console.warn(
              `AI Move attempt ${attempt + 1} failed, retrying in ${3 + attempt * 2}s...`,
            );
            await new Promise((r) => setTimeout(r, (3 + attempt * 2) * 1000));
            if (!isActive) return;
          } else {
            console.error("AI Move Error after retries:", error);
            useToastStore.getState().showToast(
              i18n.t("aiMoveFailed", {
                defaultValue: "AI move failed. Try restarting the engine.",
              }),
              "error",
            );
          }
        }
      }
    };

    if (
      !isGameOver &&
      !isReviewMode &&
      gameMode === "PvAI" &&
      currentPlayer !== humanPlayerColor
    ) {
      const timer = setTimeout(() => playAITurn(), 600);
      return () => {
        isActive = false;
        clearTimeout(timer);
        abortController.abort();
      };
    }
    return () => {
      isActive = false;
      abortController.abort();
    };
    // Intentionally excludes getMoveHistory, updateWinRate, currentNode.id, sound, and language
    // so non-gameplay settings changes never abort in-flight AI thinking.
  }, [
    gameMode,
    currentPlayer,
    humanPlayerColor,
    board,
    isGameOver,
    isReviewMode,
    placeStone,
    passTurn,
    resignGame,
    aiDifficulty,
    boardSize,
    handicap,
    aiForceTurnCounter,
  ]);

  return { getMoveHistory };
};

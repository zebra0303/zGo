// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import { useGameStore } from "@/entities/match/model/store";
import {
  useGameScoring,
  isNodeOnMainLine,
} from "@/features/board/lib/useGameScoring";
import * as gameApi from "@/shared/api/gameApi";
import "@/shared/config/i18n";

const ScoringHarness = () => {
  useGameScoring();
  return null;
};

describe("useGameScoring review preservation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useGameStore.getState().resetGame();
  });

  afterEach(() => {
    cleanup();
  });

  it("identifies nodes on vs off the main line correctly", () => {
    useGameStore.getState().placeStone(3, 3);
    const move1Id = useGameStore.getState().currentNode.id;
    useGameStore.getState().placeStone(4, 4);
    const mainMove2Id = useGameStore.getState().currentNode.id;

    useGameStore.getState().goToPreviousMove();
    useGameStore.getState().placeStone(10, 10);
    const variationMove2Id = useGameStore.getState().currentNode.id;

    const tree = useGameStore.getState().gameTree;
    expect(isNodeOnMainLine(tree, "root")).toBe(true);
    expect(isNodeOnMainLine(tree, move1Id)).toBe(true);
    expect(isNodeOnMainLine(tree, mainMove2Id)).toBe(true);
    expect(isNodeOnMainLine(tree, variationMove2Id)).toBe(false);
  });

  it("preserves saved winner and gameResultText while stepping and on variation branches in review mode", async () => {
    const scoreSpy = vi
      .spyOn(gameApi, "fetchAIScore")
      .mockResolvedValue({ score: "W+25.5", deadStones: [{ x: 3, y: 3 }] });

    // Load a saved match won by BLACK (e.g. White resigned)
    useGameStore
      .getState()
      .loadMatch(
        [null, { x: 3, y: 3 }, { x: 4, y: 4 }, { x: 5, y: 5 }],
        [50, 55, 60, 75],
        "Black +3.5",
        19,
        0,
        "BLACK",
      );

    render(<ScoringHarness />);
    await act(async () => {
      await Promise.resolve();
    });

    // At end of saved match, saved winner & resultText MUST remain intact (NOT overwritten by mock W+25.5)
    expect(useGameStore.getState().winner).toBe("BLACK");
    expect(useGameStore.getState().gameResultText).toBe("Black +3.5");
    expect(scoreSpy).toHaveBeenCalledTimes(1);

    // Stepping backward in review mode must NOT erase saved gameResultText
    act(() => {
      useGameStore.getState().goToPreviousMove();
    });
    expect(useGameStore.getState().gameResultText).toBe("Black +3.5");
    expect(useGameStore.getState().winner).toBe("BLACK");

    // Playing a variation branch in review mode must NOT overwrite saved winner/gameResultText
    act(() => {
      useGameStore.getState().placeStone(10, 10);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useGameStore.getState().winner).toBe("BLACK");
    expect(useGameStore.getState().gameResultText).toBe("Black +3.5");
  });
});

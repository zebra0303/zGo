// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import BoardCore from "@/features/board/ui/BoardCore";
import { useGameStore } from "@/entities/match/model/store";
import "@/shared/config/i18n";

function renderBoard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BoardCore />
    </QueryClientProvider>,
  );
}

describe("BoardCore keyboard accessibility (WCAG 2.1)", () => {
  beforeEach(() => {
    useGameStore.getState().setGameConfig({
      boardSize: 9,
      handicap: 0,
      gameMode: "PvP",
      soundEnabled: false,
    });
    useGameStore.getState().resetGame();
  });

  afterEach(() => {
    cleanup();
  });

  it("supports focus, Arrow key navigation, Enter/Space stone placement, and Escape blur", () => {
    const { container, getByRole } = renderBoard();
    const boardSvg = getByRole("grid");
    expect(boardSvg.getAttribute("tabindex")).toBe("0");

    // Focusing places keyboard cursor at center (4,4) on 9x9 board
    fireEvent.focus(boardSvg);
    expect(
      container.querySelector('[data-testid="board-focus-cursor"]'),
    ).not.toBeNull();

    // Move cursor right -> (5,4), up -> (5,3)
    fireEvent.keyDown(boardSvg, { key: "ArrowRight" });
    fireEvent.keyDown(boardSvg, { key: "ArrowUp" });

    // Place BLACK stone at (5,3) using Enter
    fireEvent.keyDown(boardSvg, { key: "Enter" });
    expect(useGameStore.getState().board[3][5]).toBe("BLACK");
    expect(useGameStore.getState().currentPlayer).toBe("WHITE");

    // Live region should announce coordinates (F6 on 9x9: x=5 -> F, y=3 -> 9-3=6)
    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).toContain("F6");

    // Move down -> (5,4) and place WHITE stone using Space
    fireEvent.keyDown(boardSvg, { key: "ArrowDown" });
    fireEvent.keyDown(boardSvg, { key: " " });
    expect(useGameStore.getState().board[4][5]).toBe("WHITE");

    // Escape clears keyboard cursor indicator
    fireEvent.keyDown(boardSvg, { key: "Escape" });
    expect(
      container.querySelector('[data-testid="board-focus-cursor"]'),
    ).toBeNull();
  });
});

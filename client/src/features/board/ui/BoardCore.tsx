import React, { useMemo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useGameStore } from "@/entities/match/model/store";
import {
  useOnlineStore,
  getOnlineMyColor,
} from "@/entities/online/model/store";
import { useAIHintQuery } from "@/features/board/lib/useAIHintQuery";
import { playStoneSound } from "@/shared/lib/sound";
import { applyMove } from "@/entities/board/lib/goLogic";
import { useShallow } from "zustand/react/shallow";

const BASE_CELL_SIZE = 30;
const BASE_MARGIN = 20;
const GTP_COLUMNS = "ABCDEFGHJKLMNOPQRST";

const formatGtpCoord = (x: number, y: number, boardSize: number): string =>
  `${GTP_COLUMNS[x] ?? "?"}${boardSize - y}`;

// Star point coordinates
const getStarPoints = (size: number) => {
  if (size < 9) return [];
  const edge = size >= 13 ? 3 : 2;
  const mid = Math.floor(size / 2);
  const far = size - 1 - edge;
  const points = [
    [edge, edge],
    [far, edge],
    [edge, far],
    [far, far],
  ];
  if (size >= 13) {
    points.push([mid, edge], [edge, mid], [far, mid], [mid, far], [mid, mid]);
  } else if (size % 2 === 1) {
    points.push([mid, mid]);
  }
  return points;
};

interface StoneProps {
  x: number;
  y: number;
  stone: "BLACK" | "WHITE" | null;
  MARGIN: number;
  CELL_SIZE: number;
  isLastMove: boolean;
  isDead: boolean;
}

const Stone: React.FC<StoneProps> = React.memo(
  ({ x, y, stone, MARGIN, CELL_SIZE, isLastMove, isDead }) => {
    if (!stone) return null;
    return (
      <g key={`stone-group-${x}-${y}`} className={isDead ? "opacity-40" : ""}>
        <circle
          cx={MARGIN + x * CELL_SIZE}
          cy={MARGIN + y * CELL_SIZE}
          r={CELL_SIZE / 2.2}
          fill={stone === "BLACK" ? "#000000" : "#ffffff"}
          stroke={stone === "WHITE" ? "#cccccc" : "#333333"}
          strokeWidth="1"
          className="transition-opacity duration-200"
        />
        {isLastMove && !isDead && (
          <circle
            cx={MARGIN + x * CELL_SIZE}
            cy={MARGIN + y * CELL_SIZE}
            r={CELL_SIZE / 6}
            fill={
              stone === "BLACK" ? "rgba(255,255,255,0.7)" : "rgba(0,0,0,0.7)"
            }
          />
        )}
      </g>
    );
  },
);

const BoardCore: React.FC = () => {
  const { t } = useTranslation();
  // perf: useShallow prevents re-renders when unrelated store fields change
  const {
    boardSize,
    board,
    placeStone,
    currentNode,
    isTeacherMode,
    currentPlayer,
    isGameOver,
    gameMode,
    humanPlayerColor,
    isReviewMode,
    showDeadStones,
    boardScale,
    soundEnabled,
    soundVolume,
    ignoredRecommendation,
    deadStones,
    goToNextMove,
  } = useGameStore(
    useShallow((s) => ({
      boardSize: s.boardSize,
      board: s.board,
      placeStone: s.placeStone,
      currentNode: s.currentNode,
      isTeacherMode: s.isTeacherMode,
      currentPlayer: s.currentPlayer,
      isGameOver: s.isGameOver,
      gameMode: s.gameMode,
      humanPlayerColor: s.humanPlayerColor,
      isReviewMode: s.isReviewMode,
      showDeadStones: s.showDeadStones,
      boardScale: s.boardScale,
      soundEnabled: s.soundEnabled,
      soundVolume: s.soundVolume,
      ignoredRecommendation: s.ignoredRecommendation,
      deadStones: s.deadStones,
      goToNextMove: s.goToNextMove,
    })),
  );

  // Keyboard focus cursor for WCAG 2.1 keyboard accessibility
  const [focusCoord, setFocusCoord] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [announcement, setAnnouncement] = useState("");

  const CELL_SIZE = BASE_CELL_SIZE * boardScale;
  const MARGIN = BASE_MARGIN * boardScale;
  const BOARD_PIXEL_SIZE = CELL_SIZE * (boardSize - 1) + MARGIN * 2;

  const clampCoord = useCallback(
    (coord: { x: number; y: number }) => ({
      x: Math.max(0, Math.min(boardSize - 1, coord.x)),
      y: Math.max(0, Math.min(boardSize - 1, coord.y)),
    }),
    [boardSize],
  );

  const describeIntersection = useCallback(
    (x: number, y: number, overrideColor?: "BLACK" | "WHITE") => {
      const label = formatGtpCoord(x, y, boardSize);
      const stone = overrideColor ?? board[y]?.[x] ?? null;
      const stateLabel =
        stone === "BLACK"
          ? t("black")
          : stone === "WHITE"
            ? t("white")
            : t("boardCellEmpty");
      return `${label} (${stateLabel})`;
    },
    [board, boardSize, t],
  );

  // Shared move placement handler for both pointer clicks and keyboard Enter/Space
  const attemptPlaceStone = useCallback(
    (x: number, y: number) => {
      if (!isReviewMode) {
        if (gameMode === "PvAI" && currentPlayer !== humanPlayerColor) return;

        if (gameMode === "Online") {
          const myColor = getOnlineMyColor();
          if (!myColor || currentPlayer !== myColor) return;
        }
      }

      if (x < 0 || x >= boardSize || y < 0 || y >= boardSize) return;
      if (isGameOver && !isReviewMode) return;

      const previousBoard = currentNode.parent
        ? currentNode.parent.board
        : null;
      const { isValid } = applyMove(board, x, y, currentPlayer, previousBoard);
      if (!isValid) return;

      // Gate optimistic online moves on active WebSocket connection
      if (gameMode === "Online" && !isReviewMode) {
        const sent = useOnlineStore.getState().sendMove(x, y);
        if (!sent) return;
      }

      placeStone(x, y);
      playStoneSound(soundEnabled, soundVolume);
      setAnnouncement(describeIntersection(x, y, currentPlayer));
    },
    [
      isReviewMode,
      isGameOver,
      gameMode,
      currentPlayer,
      humanPlayerColor,
      board,
      currentNode.parent,
      boardSize,
      placeStone,
      soundEnabled,
      soundVolume,
      describeIntersection,
    ],
  );

  const handleBoardPointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const svg = e.currentTarget;
      const rect = svg.getBoundingClientRect();
      // Convert screen coordinates to SVG coordinates (accounts for CSS scaling)
      const scaleX = BOARD_PIXEL_SIZE / rect.width;
      const scaleY = BOARD_PIXEL_SIZE / rect.height;
      const xPixel = (e.clientX - rect.left) * scaleX - MARGIN;
      const yPixel = (e.clientY - rect.top) * scaleY - MARGIN;

      const x = Math.round(xPixel / CELL_SIZE);
      const y = Math.round(yPixel / CELL_SIZE);

      if (x >= 0 && x < boardSize && y >= 0 && y < boardSize) {
        attemptPlaceStone(x, y);
      }
    },
    [BOARD_PIXEL_SIZE, MARGIN, CELL_SIZE, boardSize, attemptPlaceStone],
  );

  const handleBoardFocus = useCallback(() => {
    const mid = Math.floor(boardSize / 2);
    const next = focusCoord ? clampCoord(focusCoord) : { x: mid, y: mid };
    setFocusCoord(next);
    setAnnouncement(describeIntersection(next.x, next.y));
  }, [boardSize, focusCoord, clampCoord, describeIntersection]);

  const handleBoardBlur = useCallback(() => {
    setFocusCoord(null);
  }, []);

  const handleBoardKeyDown = useCallback(
    (e: React.KeyboardEvent<SVGSVGElement>) => {
      const mid = Math.floor(boardSize / 2);
      const current = focusCoord ? clampCoord(focusCoord) : { x: mid, y: mid };

      if (
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight"
      ) {
        e.preventDefault();
        // Prevent review-mode global ArrowLeft/ArrowRight listener from double-triggering
        e.stopPropagation();
        const next = clampCoord({
          x:
            current.x +
            (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0),
          y:
            current.y +
            (e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0),
        });
        setFocusCoord(next);
        setAnnouncement(describeIntersection(next.x, next.y));
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        attemptPlaceStone(current.x, current.y);
        return;
      }

      if (e.key === "Escape") {
        setFocusCoord(null);
        e.currentTarget.blur();
      }
    },
    [
      boardSize,
      focusCoord,
      clampCoord,
      describeIntersection,
      attemptPlaceStone,
    ],
  );

  // Share one TanStack Query hook with TeacherAdviceWidget for consistent cache schema
  const { data: aiData } = useAIHintQuery();

  const isFinalMove = currentNode.children.length === 0;
  const shouldShowDeadStones =
    (isGameOver || isReviewMode) && showDeadStones && isFinalMove;

  // Use a Set for O(1) dead-stone coordinate lookup during board rendering
  const deadStoneSet = useMemo(() => {
    const set = new Set<string>();
    if (shouldShowDeadStones && deadStones) {
      for (const ds of deadStones) {
        set.add(`${ds.x},${ds.y}`);
      }
    }
    return set;
  }, [shouldShowDeadStones, deadStones]);

  const gridLines = useMemo(() => {
    return Array.from({ length: boardSize }).map((_, i) => (
      <React.Fragment key={`lines-${i}`}>
        <line
          x1={MARGIN}
          y1={MARGIN + i * CELL_SIZE}
          x2={BOARD_PIXEL_SIZE - MARGIN}
          y2={MARGIN + i * CELL_SIZE}
          stroke="var(--board-line)"
          strokeWidth="1"
        />
        <line
          x1={MARGIN + i * CELL_SIZE}
          y1={MARGIN}
          x2={MARGIN + i * CELL_SIZE}
          y2={BOARD_PIXEL_SIZE - MARGIN}
          stroke="var(--board-line)"
          strokeWidth="1"
        />
      </React.Fragment>
    ));
  }, [boardSize, MARGIN, CELL_SIZE, BOARD_PIXEL_SIZE]);

  const starPointsElements = useMemo(() => {
    return getStarPoints(boardSize).map(([x, y]) => (
      <circle
        key={`star-${x}-${y}`}
        cx={MARGIN + x * CELL_SIZE}
        cy={MARGIN + y * CELL_SIZE}
        r="3"
        fill="var(--board-line)"
      />
    ));
  }, [boardSize, MARGIN, CELL_SIZE]);

  const renderedStones = useMemo(() => {
    return board.map((row, y) =>
      row.map((stone, x) => {
        if (!stone) return null;
        const isLastMove = currentNode.x === x && currentNode.y === y;
        const isDead = deadStoneSet.has(`${x},${y}`);

        return (
          <Stone
            key={`stone-${x}-${y}`}
            x={x}
            y={y}
            stone={stone}
            MARGIN={MARGIN}
            CELL_SIZE={CELL_SIZE}
            isLastMove={isLastMove}
            isDead={isDead}
          />
        );
      }),
    );
  }, [board, MARGIN, CELL_SIZE, currentNode.x, currentNode.y, deadStoneSet]);

  const activeFocusCoord = focusCoord ? clampCoord(focusCoord) : null;

  return (
    <>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      <svg
        viewBox={`0 0 ${BOARD_PIXEL_SIZE} ${BOARD_PIXEL_SIZE}`}
        width={BOARD_PIXEL_SIZE}
        height={BOARD_PIXEL_SIZE}
        className="cursor-pointer select-none max-w-full h-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        // Allow pinch-zoom and scrolling on touch devices (WCAG 1.4.4)
        style={{ touchAction: "manipulation" }}
        onPointerDown={handleBoardPointerDown}
        onFocus={handleBoardFocus}
        onBlur={handleBoardBlur}
        onKeyDown={handleBoardKeyDown}
        tabIndex={0}
        role="grid"
        aria-label={t("goBoard", { size: boardSize })}
      >
        {/* Grid lines */}
        {gridLines}

        {/* Star points */}
        {starPointsElements}

        {/* Variation Markers (A, B, C...) */}
        {isReviewMode &&
          currentNode.children.map((child, idx) => {
            if (child.x === null || child.y === null) return null;
            const label = String.fromCharCode(65 + idx);
            return (
              <g
                key={`var-${child.id}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  goToNextMove(idx);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    e.preventDefault();
                    goToNextMove(idx);
                  }
                }}
                className="cursor-pointer group"
                role="button"
                tabIndex={0}
                aria-label={`Variation ${label}`}
              >
                <rect
                  x={MARGIN + child.x * CELL_SIZE - CELL_SIZE / 3}
                  y={MARGIN + child.y * CELL_SIZE - CELL_SIZE / 3}
                  width={CELL_SIZE / 1.5}
                  height={CELL_SIZE / 1.5}
                  rx="2"
                  fill="rgba(59, 130, 246, 0.8)"
                  className="group-hover:fill-blue-600 transition-colors"
                />
                <text
                  x={MARGIN + child.x * CELL_SIZE}
                  y={MARGIN + child.y * CELL_SIZE}
                  dominantBaseline="central"
                  textAnchor="middle"
                  fill="white"
                  fontSize={CELL_SIZE / 2}
                  fontWeight="bold"
                  style={{ pointerEvents: "none" }}
                >
                  {label}
                </text>
              </g>
            );
          })}

        {/* AI hint highlights */}
        {isTeacherMode &&
          aiData?.recommendations &&
          aiData.recommendations.map(
            (rec: { x: number; y: number }, idx: number) => {
              const opacity = idx === 0 ? 0.4 : idx === 1 ? 0.25 : 0.15;
              const radius = idx === 0 ? CELL_SIZE / 1.5 : CELL_SIZE / 1.8;
              return (
                <circle
                  key={`hint-${rec.x}-${rec.y}`}
                  cx={MARGIN + rec.x * CELL_SIZE}
                  cy={MARGIN + rec.y * CELL_SIZE}
                  r={radius}
                  fill={`rgba(59, 130, 246, ${opacity})`}
                  className="animate-pulse"
                  style={{ pointerEvents: "none" }}
                />
              );
            },
          )}

        {/* Ignored teacher recommendation markers */}
        {isTeacherMode &&
          ignoredRecommendation &&
          ignoredRecommendation.map(
            (rec: { x: number; y: number }, idx: number) => {
              const radius = idx === 0 ? CELL_SIZE / 1.5 : CELL_SIZE / 1.8;
              const strokeWidth = idx === 0 ? "4" : idx === 1 ? "2.5" : "1.5";
              const strokeOpacity = idx === 0 ? 0.9 : idx === 1 ? 0.6 : 0.4;
              return (
                <circle
                  key={`ignored-${rec.x}-${rec.y}`}
                  cx={MARGIN + rec.x * CELL_SIZE}
                  cy={MARGIN + rec.y * CELL_SIZE}
                  r={radius}
                  fill="transparent"
                  stroke={`rgba(34, 197, 94, ${strokeOpacity})`}
                  strokeWidth={strokeWidth}
                  strokeDasharray="4 2"
                  className="animate-pulse"
                  style={{ pointerEvents: "none" }}
                />
              );
            },
          )}

        {/* Stones */}
        {renderedStones}

        {/* Keyboard navigation focus indicator */}
        {activeFocusCoord && (
          <rect
            data-testid="board-focus-cursor"
            x={MARGIN + activeFocusCoord.x * CELL_SIZE - CELL_SIZE / 2.2}
            y={MARGIN + activeFocusCoord.y * CELL_SIZE - CELL_SIZE / 2.2}
            width={CELL_SIZE / 1.1}
            height={CELL_SIZE / 1.1}
            rx="4"
            fill="none"
            stroke="#2563eb"
            strokeWidth="2.5"
            strokeDasharray="3 2"
            style={{ pointerEvents: "none" }}
          />
        )}

        {/* Dead stone markers (top layer) */}
        {shouldShowDeadStones &&
          deadStones &&
          deadStones.map((ds, idx) => {
            const stone = board[ds.y] ? board[ds.y][ds.x] : null;
            if (!stone) return null;
            return (
              <g
                key={`dead-mark-${idx}`}
                stroke="#ff0000"
                strokeWidth="3"
                strokeLinecap="round"
                style={{ pointerEvents: "none" }}
              >
                <line
                  x1={MARGIN + ds.x * CELL_SIZE - CELL_SIZE / 3.5}
                  y1={MARGIN + ds.y * CELL_SIZE - CELL_SIZE / 3.5}
                  x2={MARGIN + ds.x * CELL_SIZE + CELL_SIZE / 3.5}
                  y2={MARGIN + ds.y * CELL_SIZE + CELL_SIZE / 3.5}
                />
                <line
                  x1={MARGIN + ds.x * CELL_SIZE + CELL_SIZE / 3.5}
                  y1={MARGIN + ds.y * CELL_SIZE - CELL_SIZE / 3.5}
                  x2={MARGIN + ds.x * CELL_SIZE - CELL_SIZE / 3.5}
                  y2={MARGIN + ds.y * CELL_SIZE + CELL_SIZE / 3.5}
                />
              </g>
            );
          })}
      </svg>
    </>
  );
};

export default React.memo(BoardCore);

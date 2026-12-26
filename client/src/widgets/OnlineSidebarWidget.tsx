import { useState, useCallback, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  useOnlineStore,
  getOnlineMyColor,
} from "@/entities/online/model/store";
import { useGameStore, getPathToNode } from "@/entities/match/model/store";
import { navigateTo } from "@/shared/lib/router";
import { CHARACTERS } from "@/entities/online/model/types";
import { playPassSound } from "@/shared/lib/sound";
import { fetchAIScore } from "@/shared/api/gameApi";
import { formatGameResultText } from "@/shared/lib/formatUtils";
import { useShallow } from "zustand/react/shallow";
import { ConfirmModal, Select, ToggleSwitch } from "@zebra/core/client";
import OnlineChatPanel from "@/widgets/online/OnlineChatPanel";

const OnlineSidebarWidget = () => {
  const { t, i18n } = useTranslation();

  const {
    roomInfo,
    myRole,
    myNickname,
    myCharacter,
    connectionStatus,
    chatMessages,
    pendingUndoRequest,
    notification,
    sendPass,
    sendResign,
    sendLeave,
    sendChat,
    requestUndo,
  } = useOnlineStore(
    useShallow((s) => ({
      roomInfo: s.roomInfo,
      myRole: s.myRole,
      myNickname: s.myNickname,
      myCharacter: s.myCharacter,
      connectionStatus: s.connectionStatus,
      chatMessages: s.chatMessages,
      pendingUndoRequest: s.pendingUndoRequest,
      notification: s.notification,
      sendPass: s.sendPass,
      sendResign: s.sendResign,
      sendLeave: s.sendLeave,
      sendChat: s.sendChat,
      requestUndo: s.requestUndo,
    })),
  );

  const {
    currentPlayer,
    currentNode,
    isGameOver,
    isReviewMode,
    isTeacherMode,
    winner,
    soundEnabled,
    soundVolume,
    boardScale,
    boardSize,
    handicap,
    gameTree,
    setGameConfig,
    passTurn,
    toggleTeacherMode,
    setDeadStones,
    gameResultText,
    isScoring,
    language,
  } = useGameStore(
    useShallow((s) => ({
      currentPlayer: s.currentPlayer,
      currentNode: s.currentNode,
      isGameOver: s.isGameOver,
      isReviewMode: s.isReviewMode,
      isTeacherMode: s.isTeacherMode,
      winner: s.winner,
      soundEnabled: s.soundEnabled,
      soundVolume: s.soundVolume,
      boardScale: s.boardScale,
      boardSize: s.boardSize,
      handicap: s.handicap,
      gameTree: s.gameTree,
      setGameConfig: s.setGameConfig,
      passTurn: s.passTurn,
      toggleTeacherMode: s.toggleTeacherMode,
      setDeadStones: s.setDeadStones,
      gameResultText: s.gameResultText,
      isScoring: s.isScoring,
      language: s.language,
    })),
  );

  const myColor = getOnlineMyColor();
  const isMyTurn = currentPlayer === myColor;

  // Dialog state
  const [dialog, setDialog] = useState<{
    isOpen: boolean;
    type: "alert" | "confirm";
    title?: string;
    message: string;
    onConfirm: () => void;
    onCancel?: () => void;
  }>({
    isOpen: false,
    type: "alert",
    message: "",
    onConfirm: () => {},
  });

  const handlePass = useCallback(() => {
    // Gate optimistic pass on active WebSocket connection
    if (!sendPass()) return;
    passTurn();
    playPassSound(soundEnabled, soundVolume);
  }, [sendPass, passTurn, soundEnabled, soundVolume]);

  const handleResign = useCallback(() => {
    setDialog({
      isOpen: true,
      type: "confirm",
      title: t("doResign"),
      message: t("askResign"),
      onConfirm: () => {
        sendResign();
        setDialog((prev) => ({ ...prev, isOpen: false }));
      },
      onCancel: () => setDialog((prev) => ({ ...prev, isOpen: false })),
    });
  }, [t, sendResign]);

  const handleUndo = useCallback(() => {
    const undoUsed =
      myRole === "host" ? roomInfo?.undoHostUsed : roomInfo?.undoGuestUsed;
    if (undoUsed) return;

    setDialog({
      isOpen: true,
      type: "confirm",
      title: t("doUndo"),
      message: t("askUndo"),
      onConfirm: () => {
        requestUndo();
        setDialog((prev) => ({ ...prev, isOpen: false }));
      },
      onCancel: () => setDialog((prev) => ({ ...prev, isOpen: false })),
    });
  }, [myRole, roomInfo, t, requestUndo]);

  const handleLeave = useCallback(() => {
    setDialog({
      isOpen: true,
      type: "confirm",
      title: t("online.leave", { defaultValue: "Leave Game" }),
      message: t("online.leaveConfirm", {
        defaultValue: "Are you sure? Both players will be disconnected.",
      }),
      onConfirm: () => {
        const store = useOnlineStore.getState();
        const wasGuest = store.myRole === "guest";
        // Send leave to server and briefly delay socket close so the leave frame flushes cleanly
        sendLeave();
        store.reset(50);
        useGameStore.getState().setGameConfig({ gameMode: "PvAI" });
        navigateTo(wasGuest ? { page: "online-farewell" } : { page: "main" });
        setDialog((prev) => ({ ...prev, isOpen: false }));
      },
      onCancel: () => setDialog((prev) => ({ ...prev, isOpen: false })),
    });
  }, [t, sendLeave]);

  // Fetch dead stones when at end of branch in review mode (skip if already computed by server)
  const scoringNodeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isReviewMode) {
      scoringNodeRef.current = null;
      return;
    }
    const isEndOfBranch =
      currentNode.children.length === 0 && currentNode.id !== "root";
    if (!isEndOfBranch) {
      scoringNodeRef.current = null;
      return;
    }
    if (scoringNodeRef.current === currentNode.id) return;
    scoringNodeRef.current = currentNode.id;

    // Avoid duplicate /api/ai/score when server double-pass already populated deadStones
    if (useGameStore.getState().deadStones !== null) return;

    const abortController = new AbortController();
    const path = getPathToNode(gameTree, currentNode.id) || [currentNode];
    const moveHistory: ({ x: number; y: number } | null)[] = [];
    for (let i = 1; i < path.length; i++) {
      const node = path[i];
      moveHistory.push(
        node.x !== null && node.y !== null ? { x: node.x, y: node.y } : null,
      );
    }

    fetchAIScore(moveHistory, boardSize, handicap, abortController.signal)
      .then((data) => {
        if (data.deadStones) setDeadStones(data.deadStones);
      })
      .catch(() => {});

    return () => abortController.abort();
  }, [isReviewMode, currentNode, gameTree, boardSize, handicap, setDeadStones]);

  // Get opponent info
  const opponentNickname =
    myRole === "host" ? roomInfo?.guestNickname : roomInfo?.hostNickname;
  const opponentCharacter =
    myRole === "host" ? roomInfo?.guestCharacter : roomInfo?.hostCharacter;
  const opponentChar = CHARACTERS.find((c) => c.id === opponentCharacter);
  const myChar = CHARACTERS.find((c) => c.id === myCharacter);

  const opponentColor = myColor === "BLACK" ? t("white") : t("black");
  const myColorLabel = myColor === "BLACK" ? t("black") : t("white");

  const undoUsed =
    myRole === "host" ? roomInfo?.undoHostUsed : roomInfo?.undoGuestUsed;

  // Captured stones from game store
  const capturedByBlack = currentNode.capturedByBlack;
  const capturedByWhite = currentNode.capturedByWhite;

  // Opponent has left — hide chat input
  const opponentGone =
    notification === "opponent_left" || notification === "opponent_left_win";

  return (
    <div className="h-full flex flex-col p-4 md:p-6 shadow-[-4px_0_15px_-3px_rgba(0,0,0,0.1)] bg-white dark:bg-gray-900 overflow-hidden">
      {/* Header */}
      <div className="mb-3 text-center shrink-0">
        <h1 className="text-lg font-extrabold text-gray-800 dark:text-gray-100 flex items-center justify-center gap-2">
          {t("online.title", { defaultValue: "🌐 Online Game" })}
        </h1>
        <div className="flex items-center justify-center gap-1 mt-1">
          <span
            className={`w-2 h-2 rounded-full ${
              connectionStatus === "connected"
                ? "bg-green-500"
                : connectionStatus === "connecting"
                  ? "bg-yellow-500 animate-pulse"
                  : "bg-red-500"
            }`}
          />
          <span className="text-[10px] text-gray-400">{connectionStatus}</span>
        </div>
      </div>

      {/* Players info */}
      <div className="space-y-2 mb-3 shrink-0">
        {/* Me */}
        <div
          className={`flex items-center gap-2 p-2 rounded-lg border ${
            isMyTurn && !isGameOver
              ? "border-accent bg-accent/5"
              : "border-gray-200 dark:border-gray-700"
          }`}
        >
          <div className="relative">
            <span className="text-2xl">{myChar?.emoji}</span>
            <span
              className={`absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border ${myColor === "BLACK" ? "bg-gray-900 border-gray-600" : "bg-white border-gray-300"}`}
            />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-bold text-sm text-gray-800 dark:text-gray-100 truncate">
              {myNickname}
            </div>
            <div className="text-[10px] text-gray-500 dark:text-gray-400">
              {myColorLabel} ·{" "}
              {myRole === "host" ? t("online.host") : t("online.guest")}
            </div>
          </div>
          {isMyTurn && !isGameOver && !isReviewMode && (
            <span className="text-[10px] font-bold text-accent animate-pulse">
              {t("currentTurn", { defaultValue: "Your turn" })}
            </span>
          )}
          {isReviewMode && winner && winner !== "DRAW" && (
            <span
              className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                myColor === winner
                  ? "bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400"
                  : "bg-red-100 dark:bg-red-900/30 text-red-500 dark:text-red-400"
              }`}
            >
              {myColor === winner ? t("win") : t("lose")}
            </span>
          )}
          {isReviewMode && winner === "DRAW" && (
            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">
              {t("draw")}
            </span>
          )}
        </div>

        {/* Opponent */}
        <div
          className={`flex items-center gap-2 p-2 rounded-lg border ${
            !isMyTurn && !isGameOver && !isReviewMode
              ? "border-accent bg-accent/5"
              : "border-gray-200 dark:border-gray-700"
          }`}
        >
          <div className="relative">
            <span className="text-2xl">{opponentChar?.emoji || "❓"}</span>
            <span
              className={`absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border ${myColor === "BLACK" ? "bg-white border-gray-300" : "bg-gray-900 border-gray-600"}`}
            />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-bold text-sm text-gray-800 dark:text-gray-100 truncate">
              {opponentNickname || "..."}
            </div>
            <div className="text-[10px] text-gray-500 dark:text-gray-400">
              {opponentColor}
            </div>
          </div>
          {!isMyTurn && !isGameOver && !isReviewMode && (
            <span className="text-[10px] text-gray-400 animate-pulse">⏳</span>
          )}
          {isReviewMode && winner && winner !== "DRAW" && (
            <span
              className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                myColor !== winner
                  ? "bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400"
                  : "bg-red-100 dark:bg-red-900/30 text-red-500 dark:text-red-400"
              }`}
            >
              {myColor !== winner ? t("win") : t("lose")}
            </span>
          )}
          {isReviewMode && winner === "DRAW" && (
            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">
              {t("draw")}
            </span>
          )}
        </div>
      </div>

      {isReviewMode && (
        <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 p-3 rounded-xl shadow-sm flex flex-col gap-2 mb-4 shrink-0">
          <div className="font-bold flex items-center justify-center">
            <span>{t("reviewModeOn")}</span>
          </div>
          {(gameResultText || isScoring) && (
            <div className="text-sm font-extrabold text-amber-900 dark:text-amber-100 bg-amber-100/50 dark:bg-amber-900/40 rounded p-1.5 text-center">
              {isScoring
                ? t("resultScoring")
                : t("result", {
                    text: formatGameResultText(gameResultText, t),
                  })}
            </div>
          )}
        </div>
      )}

      {/* Game info + Captured stones */}
      <div className="flex justify-between items-center text-[10px] text-gray-500 dark:text-gray-400 mb-3 shrink-0 px-1">
        <div className="flex gap-3">
          {roomInfo && (
            <span>
              {roomInfo.boardSize}×{roomInfo.boardSize}
            </span>
          )}
          {roomInfo && roomInfo.handicap > 0 && (
            <span>
              {t("handicap")}: {roomInfo.handicap}
            </span>
          )}
        </div>
        <div className="flex gap-3 font-medium">
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-black inline-block" />
            {capturedByBlack}
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-white border border-gray-300 inline-block" />
            {capturedByWhite}
          </span>
        </div>
      </div>

      {/* Board scale + Sound controls */}
      <div className="space-y-2 mb-3 shrink-0">
        <div>
          <div className="flex justify-between text-[10px]">
            <label
              htmlFor="online-board-scale"
              className="text-gray-600 dark:text-gray-400"
            >
              {t("boardZoom")}
            </label>
            <span className="font-bold text-accent">
              {Math.round(boardScale * 100)}%
            </span>
          </div>
          <input
            id="online-board-scale"
            type="range"
            min="0.5"
            max="1.5"
            step="0.1"
            value={boardScale}
            onChange={(e) =>
              setGameConfig({ boardScale: Number(e.target.value) })
            }
            className="w-full accent-[var(--primary)] h-1"
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-gray-600 dark:text-gray-400 shrink-0">
            {t("sound")}
          </span>
          {soundEnabled && (
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={soundVolume}
              onChange={(e) =>
                setGameConfig({ soundVolume: parseFloat(e.target.value) })
              }
              aria-label={t("volume")}
              className="flex-1 accent-[var(--primary)] h-1"
            />
          )}
          {!soundEnabled && <div className="flex-1" />}
          <ToggleSwitch
            checked={soundEnabled}
            onToggle={() => setGameConfig({ soundEnabled: !soundEnabled })}
            label={t("sound")}
            size="md"
            className="shrink-0"
          />
        </div>

        {/* Language Selection */}
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="online-language"
            className="text-[10px] text-gray-600 dark:text-gray-400 shrink-0"
          >
            {t("language")}
          </label>
          <div className="w-20 shrink-0">
            <Select
              id="online-language"
              value={language}
              onChange={(e) => {
                const lang = e.target.value as "ko" | "en";
                i18n.changeLanguage(lang);
                setGameConfig({ language: lang });
              }}
              className="h-7 !py-0 !pl-1.5 !pr-6 !text-[10px]"
            >
              <option value="ko">한국어</option>
              <option value="en">English</option>
            </Select>
          </div>
        </div>

        {/* Teacher mode toggle — admin/host only in review mode (endpoint requires requireAdmin) */}
        {isReviewMode && myRole === "host" && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-gray-600 dark:text-gray-400 shrink-0">
              {t("teacherMode")}
            </span>
            <ToggleSwitch
              checked={isTeacherMode}
              onToggle={toggleTeacherMode}
              label={t("teacherMode")}
              size="md"
              className="shrink-0"
            />
          </div>
        )}
      </div>

      {/* Chat */}
      <OnlineChatPanel
        chatMessages={chatMessages}
        myRole={myRole}
        opponentGone={opponentGone}
        onSendChat={sendChat}
      />

      {/* Action buttons — hidden in review mode */}
      {!isGameOver && !isReviewMode && (
        <div className="flex gap-2 shrink-0 mb-2">
          <button
            onClick={handlePass}
            disabled={!isMyTurn || connectionStatus !== "connected"}
            className="flex-1 py-2 bg-gray-50 dark:bg-gray-700 hover:bg-gray-100 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 font-bold rounded-lg text-[10px] border border-gray-300 dark:border-gray-600 uppercase tracking-tighter disabled:opacity-40"
          >
            {t("pass")}
          </button>
          <button
            onClick={handleResign}
            disabled={
              currentNode.moveIndex < 1 || connectionStatus !== "connected"
            }
            className={`flex-1 py-2 font-bold rounded-lg text-[10px] border uppercase tracking-tighter ${
              currentNode.moveIndex < 1 || connectionStatus !== "connected"
                ? "bg-gray-100 dark:bg-gray-700 text-gray-300 dark:text-gray-500 border-gray-200 dark:border-gray-600 cursor-not-allowed"
                : "bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-600 dark:text-red-400 border-red-200 dark:border-red-800"
            }`}
          >
            {t("resign")}
          </button>
          <button
            onClick={handleUndo}
            disabled={
              !!undoUsed ||
              !isMyTurn ||
              connectionStatus !== "connected" ||
              pendingUndoRequest !== null ||
              currentNode.moveIndex < 2
            }
            className={`flex-1 py-2 font-bold rounded-lg text-[10px] border uppercase tracking-tighter ${
              undoUsed ||
              !isMyTurn ||
              connectionStatus !== "connected" ||
              pendingUndoRequest !== null ||
              currentNode.moveIndex < 2
                ? "bg-gray-100 dark:bg-gray-700 text-gray-300 dark:text-gray-500 border-gray-200 dark:border-gray-600 cursor-not-allowed"
                : "bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700 dark:text-amber-400 border-amber-300 dark:border-amber-700"
            }`}
          >
            {t("undo")}
          </button>
        </div>
      )}

      {/* Leave button — always visible */}
      <button
        onClick={handleLeave}
        className="w-full py-2 text-sm text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors shrink-0"
      >
        {t("online.leave", { defaultValue: "Leave Game" })}
      </button>

      <div className="mt-2 text-center text-xs text-gray-400 shrink-0">
        Powered by{" "}
        <a
          href="https://github.com/zebra0303/zGo"
          target="_blank"
          rel="noreferrer"
          className="text-accent hover:underline"
        >
          zGo
        </a>
      </div>

      <ConfirmModal
        isOpen={dialog.isOpen}
        title={
          dialog.title || (dialog.type === "alert" ? t("alert") : t("confirm"))
        }
        message={dialog.message}
        // Always close local modal after confirmation to stay compatible with @zebra/core ConfirmModal
        onConfirm={() => {
          dialog.onConfirm();
          setDialog((prev) => ({ ...prev, isOpen: false }));
        }}
        onCancel={
          dialog.onCancel ||
          (() => setDialog((prev) => ({ ...prev, isOpen: false })))
        }
        variant={dialog.type === "alert" ? "info" : "warning"}
        showCancel={dialog.type === "confirm"}
        confirmLabel={t("ok")}
        cancelLabel={t("cancel")}
      />
    </div>
  );
};

export default OnlineSidebarWidget;

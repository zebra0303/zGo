import React, { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useGameStore } from "@/entities/match/model/store";
import { playNewGameSound } from "@/shared/lib/sound";
import { formatGameResultText } from "@/shared/lib/formatUtils";
import { useShallow } from "zustand/react/shallow";

const ChatHistoryModal = lazy(
  () => import("@/widgets/sidebar/ChatHistoryModal"),
);

interface GameStatusPanelProps {
  saveStatus: "idle" | "saving" | "saved" | "error";
  onSaveMatch: () => void;
}

const GameStatusPanel = ({ saveStatus, onSaveMatch }: GameStatusPanelProps) => {
  const { t } = useTranslation();
  const {
    currentPlayer,
    currentNode,
    isGameOver,
    isReviewMode,
    gameResultText,
    isScoring,
    deadStones,
    resetGame,
    reviewChat,
    soundEnabled,
    soundVolume,
  } = useGameStore(
    useShallow((s) => ({
      currentPlayer: s.currentPlayer,
      currentNode: s.currentNode,
      isGameOver: s.isGameOver,
      isReviewMode: s.isReviewMode,
      gameResultText: s.gameResultText,
      isScoring: s.isScoring,
      deadStones: s.deadStones,
      resetGame: s.resetGame,
      reviewChat: s.reviewChat,
      soundEnabled: s.soundEnabled,
      soundVolume: s.soundVolume,
    })),
  );
  const [showChatModal, setShowChatModal] = useState(false);

  const capturedByBlack = currentNode.capturedByBlack;
  const capturedByWhite = currentNode.capturedByWhite;

  if (isReviewMode) {
    return (
      <>
        <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 p-3 rounded-xl shadow-sm flex flex-col gap-3 mb-4">
          <div className="font-bold flex items-center justify-between">
            <span>{t("reviewModeOn")}</span>
            <button
              onClick={() => {
                playNewGameSound(soundEnabled, soundVolume);
                resetGame();
              }}
              className="text-xs text-amber-900 dark:text-amber-50 bg-amber-200 dark:bg-amber-800 hover:bg-amber-300 dark:hover:bg-amber-700 px-2 py-1 rounded transition-colors"
            >
              {t("backToGame")}
            </button>
          </div>
          {currentNode.children.length === 0 &&
            currentNode.id !== "root" &&
            (gameResultText || isScoring) && (
              <div className="text-sm font-extrabold text-amber-900 dark:text-amber-100 bg-amber-100/50 dark:bg-amber-900/40 rounded p-1.5 text-center">
                {isScoring
                  ? t("resultScoring")
                  : t("result", {
                      text: formatGameResultText(gameResultText, t),
                    })}
              </div>
            )}
          {reviewChat && reviewChat.chat.length > 0 && (
            <button
              onClick={() => setShowChatModal(true)}
              className="w-full text-xs text-amber-900 dark:text-amber-50 bg-amber-200/60 dark:bg-amber-800/60 hover:bg-amber-300 dark:hover:bg-amber-700 py-1.5 rounded-lg transition-colors flex items-center justify-center gap-1.5"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              {t("online.chatHistory")} ({reviewChat.chat.length})
            </button>
          )}
        </div>
        {showChatModal && reviewChat && (
          <Suspense fallback={null}>
            <ChatHistoryModal
              chat={reviewChat.chat}
              hostNickname={reviewChat.hostNickname}
              hostCharacter={reviewChat.hostCharacter}
              guestNickname={reviewChat.guestNickname}
              guestCharacter={reviewChat.guestCharacter}
              onClose={() => setShowChatModal(false)}
            />
          </Suspense>
        )}
      </>
    );
  }

  if (isGameOver) {
    return (
      <div className="bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 p-4 rounded-xl mb-4 shadow-inner text-center font-bold text-lg border border-red-200 dark:border-red-800">
        <div className="mb-2">{t("gameOver")}</div>
        {gameResultText ? (
          <div className="text-xl text-red-600 dark:text-red-400 mb-3 drop-shadow-sm font-extrabold">
            {formatGameResultText(gameResultText, t)}
          </div>
        ) : isScoring ? (
          <div className="text-sm text-gray-600 dark:text-gray-300 mb-3">
            {t("scoring")}
          </div>
        ) : null}
        <div className="text-xs mb-3 flex justify-center gap-4 text-gray-600 dark:text-gray-300 font-medium">
          <span className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-black border border-gray-500"></div>{" "}
            {t("capturedBlack", { count: capturedByBlack })}
          </span>
          <span className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-white border border-gray-300"></div>{" "}
            {t("capturedWhite", { count: capturedByWhite })}
          </span>
        </div>
        {deadStones && deadStones.length > 0 && (
          <div className="text-[10px] text-red-600 dark:text-red-400 font-bold mb-2 animate-pulse">
            ⚠️ {t("deadStonesIdentified", { count: deadStones.length })}
          </div>
        )}
        <button
          onClick={onSaveMatch}
          disabled={saveStatus !== "idle"}
          className="w-full py-2 bg-accent bg-accent-hover text-accent-foreground font-bold rounded transition-colors text-sm disabled:opacity-50"
        >
          {saveStatus === "idle"
            ? t("saveRecord")
            : saveStatus === "saving"
              ? t("saving")
              : saveStatus === "saved"
                ? t("saved")
                : t("saveFailed")}
        </button>
      </div>
    );
  }

  return (
    <div className="bg-gray-100 dark:bg-gray-800 p-4 rounded-xl mb-4 shadow-inner">
      <div className="flex items-center justify-between mb-2">
        <span className="text-gray-600 dark:text-gray-300 font-semibold">
          {t("currentTurn")}
        </span>
        <div className="flex items-center gap-2">
          <div
            className={`w-4 h-4 rounded-full shadow-sm border ${currentPlayer === "BLACK" ? "bg-black border-gray-800" : "bg-white border-gray-300"}`}
          ></div>
          <span className="font-bold text-lg">
            {currentPlayer === "BLACK" ? t("black") : t("white")}
          </span>
        </div>
      </div>
      <div className="mt-3 pt-2 border-t border-gray-200 dark:border-gray-700 flex justify-between text-[10px] font-bold text-gray-500 dark:text-gray-400">
        <span>{t("capturedBlack", { count: capturedByBlack })}</span>
        <span>{t("capturedWhite", { count: capturedByWhite })}</span>
      </div>
    </div>
  );
};

export default React.memo(GameStatusPanel);

import { create } from "zustand";
import {
  ChatMessage,
  CharacterType,
  ConnectionStatus,
  RoomInfo,
} from "./types";
import * as wsClient from "@/shared/api/wsClient";
import {
  useGameStore,
  startReviewAnalysis,
} from "@/entities/match/model/store";
import {
  playStoneSound,
  playPassSound,
  playWinSound,
  playLoseSound,
  playChatSendSound,
  playChatReceiveSound,
} from "@/shared/lib/sound";
import {
  API_BASE_URL as API_BASE,
  saveMatch,
  fetchAIScore,
  fetchWithAuth,
  setOnlineRoomToken,
} from "@/shared/api/gameApi";
import { useToastStore } from "@/shared/model/toastStore";
import i18n from "@/shared/config/i18n";
import { PlayerColor } from "@/shared/types/board";
import { obfuscate, deobfuscate } from "@zebra/core";

interface OnlineState {
  // Connection
  roomId: string | null;
  roomToken: string | null;
  connectionStatus: ConnectionStatus;

  // Room info
  roomInfo: RoomInfo | null;
  myRole: "host" | "guest" | null;
  myNickname: string;
  myCharacter: CharacterType | null;

  // Undo
  pendingUndoRequest: "sent" | "received" | null;

  // Notification (shown briefly to user)
  notification: string | null;

  // Chat
  chatMessages: ChatMessage[];

  // Actions
  createRoom: (
    nickname: string,
    character: CharacterType,
    boardSize: number,
    handicap: number,
    hostColor: "BLACK" | "WHITE",
  ) => Promise<string>;
  joinRoom: (
    roomId: string,
    nickname: string,
    character: CharacterType,
  ) => Promise<void>;
  connectWs: (roomId: string, roomToken: string) => void;
  disconnectWs: () => void;
  sendMove: (x: number, y: number) => boolean;
  sendPass: () => boolean;
  sendResign: () => void;
  sendLeave: () => void;
  sendChat: (message: string) => void;
  requestUndo: () => void;
  respondUndo: (accepted: boolean) => void;
  setRoomInfo: (info: RoomInfo | null) => void;
  setNotification: (msg: string | null) => void;
  restoreSession: () => boolean;
  reset: (delayDisconnectMs?: number) => void;
}

// Session persistence helpers
const SESSION_KEY = "zgo_online_session";

interface SessionData {
  roomId: string;
  roomToken: string;
  myRole: "host" | "guest";
  myNickname: string;
  myCharacter: CharacterType;
}

function saveSession(data: SessionData): void {
  try {
    const rawData = JSON.stringify(data);
    sessionStorage.setItem(SESSION_KEY, obfuscate(rawData));
  } catch {
    // Ignore storage errors
  }
}

function loadSession(): SessionData | null {
  try {
    const obfuscated = sessionStorage.getItem(SESSION_KEY);
    if (!obfuscated) return null;
    const raw = deobfuscate(obfuscated);
    if (!raw) return null;
    return JSON.parse(raw) as SessionData;
  } catch {
    return null;
  }
}

function clearSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore storage errors
  }
}

// Track pending timers so reset/disconnect never leaks stale review or notification callbacks
let reviewTimerId: ReturnType<typeof setTimeout> | null = null;
let notificationTimerId: ReturnType<typeof setTimeout> | null = null;

function clearPendingTimers(): void {
  if (reviewTimerId) {
    clearTimeout(reviewTimerId);
    reviewTimerId = null;
  }
  if (notificationTimerId) {
    clearTimeout(notificationTimerId);
    notificationTimerId = null;
  }
}

function scheduleNotificationClear(ms = 3000): void {
  if (notificationTimerId) {
    clearTimeout(notificationTimerId);
  }
  notificationTimerId = setTimeout(() => {
    notificationTimerId = null;
    useOnlineStore.getState().setNotification(null);
  }, ms);
}

/** Compare two move sequences element-by-element (not just by length). */
function movesEqual(
  a: ({ x: number; y: number } | null)[],
  b: ({ x: number; y: number } | null)[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const m1 = a[i];
    const m2 = b[i];
    if (m1 === null && m2 === null) continue;
    if (m1 === null || m2 === null) return false;
    if (m1.x !== m2.x || m1.y !== m2.y) return false;
  }
  return true;
}

/** Replay a server move list onto the local game store cleanly. */
function replayMovesIntoGameStore(
  moves: ({ x: number; y: number } | null)[],
  boardSize: number,
  handicap: number,
): void {
  const gameStore = useGameStore.getState();
  gameStore.setGameConfig({ gameMode: "Online", boardSize, handicap });
  gameStore.resetGame();
  for (const move of moves) {
    if (move === null) {
      gameStore.passTurn();
    } else {
      gameStore.placeStone(move.x, move.y);
    }
  }
}

const initialState = {
  roomId: null as string | null,
  roomToken: null as string | null,
  connectionStatus: "disconnected" as ConnectionStatus,
  roomInfo: null as RoomInfo | null,
  myRole: null as "host" | "guest" | null,
  myNickname: "",
  myCharacter: null as CharacterType | null,
  pendingUndoRequest: null as "sent" | "received" | null,
  notification: null as string | null,
  chatMessages: [] as ChatMessage[],
};

export const useOnlineStore = create<OnlineState>((set, get) => ({
  ...initialState,

  createRoom: async (nickname, character, boardSize, handicap, hostColor) => {
    const res = await fetchWithAuth(`${API_BASE}/online/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nickname,
        character,
        boardSize,
        handicap,
        hostColor,
      }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || "Failed to create room");
    }
    const { roomId, roomToken } = await res.json();

    setOnlineRoomToken(roomToken);
    set({
      roomId,
      roomToken,
      myRole: "host",
      myNickname: nickname,
      myCharacter: character,
    });

    saveSession({
      roomId,
      roomToken,
      myRole: "host",
      myNickname: nickname,
      myCharacter: character,
    });
    return roomId;
  },

  joinRoom: async (roomId, nickname, character) => {
    const res = await fetchWithAuth(`${API_BASE}/online/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nickname, character }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || "Failed to join room");
    }
    const { roomToken } = await res.json();

    setOnlineRoomToken(roomToken);
    set({
      roomId,
      roomToken,
      myRole: "guest",
      myNickname: nickname,
      myCharacter: character,
    });

    saveSession({
      roomId,
      roomToken,
      myRole: "guest",
      myNickname: nickname,
      myCharacter: character,
    });
  },

  connectWs: (roomId, roomToken) => {
    // Set up message handler
    wsClient.onMessage((msg) => {
      const state = get();
      handleWsMessage(msg, state, set);
    });

    wsClient.onStatusChange((status) => {
      set({ connectionStatus: status });
    });

    wsClient.connect(roomId, roomToken);
  },

  disconnectWs: () => {
    clearPendingTimers();
    wsClient.disconnect();
    set({ connectionStatus: "disconnected" });
  },

  // Gate outbound gameplay frames on active connection so disconnected optimistic moves cannot desync
  sendMove: (x, y) => {
    if (get().connectionStatus !== "connected") {
      useToastStore.getState().showToast(
        i18n.t("online.notConnected", {
          defaultValue: "Not connected to the server.",
        }),
        "warning",
      );
      return false;
    }
    wsClient.send("move", { x, y });
    return true;
  },

  sendPass: () => {
    if (get().connectionStatus !== "connected") {
      useToastStore.getState().showToast(
        i18n.t("online.notConnected", {
          defaultValue: "Not connected to the server.",
        }),
        "warning",
      );
      return false;
    }
    wsClient.send("pass");
    return true;
  },

  sendResign: () => {
    if (get().connectionStatus !== "connected") return;
    wsClient.send("resign");
  },

  sendLeave: () => {
    wsClient.send("leave");
  },

  sendChat: (message) => {
    if (get().connectionStatus !== "connected") return;
    wsClient.send("chat", { message });
  },

  requestUndo: () => {
    if (get().connectionStatus !== "connected") return;
    wsClient.send("undo_request");
    set({ pendingUndoRequest: "sent" });
  },

  respondUndo: (accepted) => {
    wsClient.send("undo_response", { accepted });
    set({ pendingUndoRequest: null });
  },

  setRoomInfo: (info) => set({ roomInfo: info }),

  setNotification: (msg) => set({ notification: msg }),

  restoreSession: () => {
    const session = loadSession();
    if (!session) return false;
    setOnlineRoomToken(session.roomToken);
    set({
      roomId: session.roomId,
      roomToken: session.roomToken,
      myRole: session.myRole,
      myNickname: session.myNickname,
      myCharacter: session.myCharacter,
    });
    return true;
  },

  reset: (delayDisconnectMs = 0) => {
    clearPendingTimers();
    setOnlineRoomToken(null);
    wsClient.disconnect(delayDisconnectMs);
    clearSession();
    set(initialState);
  },
}));

// Helper: extract moves from game tree
function getMovesFromTree(): ({ x: number; y: number } | null)[] {
  const gs = useGameStore.getState();
  const moves: ({ x: number; y: number } | null)[] = [];
  let node = gs.gameTree;
  while (node.children.length > 0) {
    node = node.children[0];
    moves.push(
      node.x !== null && node.y !== null ? { x: node.x, y: node.y } : null,
    );
  }
  return moves;
}

// Helper: enter review mode with current game state and auto-analyze
function enterReviewMode(
  winner?: PlayerColor | "DRAW" | null,
  precomputedDeadStones?: { x: number; y: number }[] | null,
): void {
  if (reviewTimerId) clearTimeout(reviewTimerId);
  reviewTimerId = setTimeout(() => {
    reviewTimerId = null;
    const gs = useGameStore.getState();
    const os = useOnlineStore.getState();
    const moves = getMovesFromTree();

    // Build reviewChat from live online session
    const reviewChat =
      os.chatMessages.length > 0
        ? {
            chat: os.chatMessages,
            hostNickname: os.roomInfo?.hostNickname,
            hostCharacter: os.roomInfo?.hostCharacter,
            guestNickname: os.roomInfo?.guestNickname ?? undefined,
            guestCharacter: os.roomInfo?.guestCharacter ?? undefined,
          }
        : null;

    gs.loadMatch(
      [null, ...moves],
      undefined,
      gs.gameResultText || undefined,
      gs.boardSize,
      gs.handicap,
      winner ?? null,
      reviewChat,
    );

    // Reuse server-computed dead stones if available so both players don't hammer /api/ai/score
    if (precomputedDeadStones !== undefined) {
      useGameStore.getState().setDeadStones(precomputedDeadStones);
    } else {
      fetchAIScore(moves, gs.boardSize, gs.handicap)
        .then((data) => {
          if (data.deadStones) {
            useGameStore.getState().setDeadStones(data.deadStones);
          }
        })
        .catch(() => {});
    }

    // Auto-trigger win rate analysis once for the host; guests rely on room token rate limits if needed
    startReviewAnalysis();
  }, 1500);
}

// Helper: save match (host/admin only to avoid guest 401) and enter review mode
function autoSaveAndReview(
  myColor: PlayerColor | null,
  winner: PlayerColor | "DRAW" | null | undefined,
  precomputedDeadStones?: { x: number; y: number }[] | null,
): void {
  const gs = useGameStore.getState();
  const os = useOnlineStore.getState();
  const moves = getMovesFromTree();

  // Only host holds admin session cookie required by POST /api/matches
  if (os.myRole === "host") {
    saveMatch({
      mode: "Online",
      aiDifficulty: null,
      humanColor: myColor,
      winner: winner ?? null,
      sgfData: JSON.stringify({
        moves: [null, ...moves],
        resultText: gs.gameResultText || undefined,
        resultWinner: winner ?? null,
        boardSize: gs.boardSize,
        handicap: gs.handicap,
        chat: os.chatMessages,
        hostNickname: os.roomInfo?.hostNickname,
        hostCharacter: os.roomInfo?.hostCharacter,
        guestNickname: os.roomInfo?.guestNickname,
        guestCharacter: os.roomInfo?.guestCharacter,
      }),
    }).catch(() => {});
  }

  enterReviewMode(winner ?? null, precomputedDeadStones);
}

// Resync room moves from HTTP endpoint when a WS error rejects an optimistic move
async function resyncRoomFromServer(
  roomId: string,
  set: (partial: Partial<OnlineState>) => void,
): Promise<void> {
  try {
    const res = await fetchWithAuth(`${API_BASE}/online/rooms/${roomId}`);
    if (!res.ok) return;
    const info = (await res.json()) as RoomInfo;
    set({ roomInfo: info, pendingUndoRequest: null });
    const localMoves = getMovesFromTree();
    if (!movesEqual(info.moves, localMoves)) {
      replayMovesIntoGameStore(info.moves, info.boardSize, info.handicap);
    }
  } catch {
    // Ignore resync network failures
  }
}

// Handle incoming WebSocket messages
function handleWsMessage(
  msg: { type: string; payload?: Record<string, unknown> },
  _state: OnlineState,
  set: (partial: Partial<OnlineState>) => void,
): void {
  const gameStore = useGameStore.getState();

  switch (msg.type) {
    case "room_state": {
      const p = msg.payload!;
      const chatList = Array.isArray(p.chat)
        ? (p.chat as ChatMessage[])
        : useOnlineStore.getState().chatMessages;
      if (Array.isArray(p.chat)) {
        set({ chatMessages: chatList });
      }

      const boardSize =
        typeof p.boardSize === "number" ? p.boardSize : gameStore.boardSize;
      const handicap =
        typeof p.handicap === "number" ? p.handicap : gameStore.handicap;
      const serverMoves = Array.isArray(p.moves)
        ? (p.moves as ({ x: number; y: number } | null)[])
        : null;
      const status = typeof p.status === "string" ? p.status : undefined;
      const winner = (p.winner as PlayerColor | "DRAW" | null) ?? null;
      const resultText =
        typeof p.resultText === "string" ? p.resultText : undefined;

      // Sync roomInfo metadata
      const currentState = useOnlineStore.getState();
      if (currentState.roomInfo) {
        const updatedInfo = { ...currentState.roomInfo };
        updatedInfo.boardSize = boardSize;
        updatedInfo.handicap = handicap;
        if (typeof p.undoHostUsed === "boolean")
          updatedInfo.undoHostUsed = p.undoHostUsed;
        if (typeof p.undoGuestUsed === "boolean")
          updatedInfo.undoGuestUsed = p.undoGuestUsed;
        if (status) updatedInfo.status = status as RoomInfo["status"];
        if (serverMoves) updatedInfo.moves = serverMoves;
        updatedInfo.winner = winner;
        updatedInfo.resultText = resultText ?? updatedInfo.resultText;
        set({ roomInfo: updatedInfo });
      }

      // Restore finished game into review mode cleanly on refresh/reconnect
      if (status === "finished" && serverMoves) {
        const latestRoom = useOnlineStore.getState().roomInfo;
        const reviewChat =
          chatList.length > 0
            ? {
                chat: chatList,
                hostNickname: latestRoom?.hostNickname,
                hostCharacter: latestRoom?.hostCharacter,
                guestNickname: latestRoom?.guestNickname ?? undefined,
                guestCharacter: latestRoom?.guestCharacter ?? undefined,
              }
            : null;
        gameStore.setGameConfig({ gameMode: "Online", boardSize, handicap });
        gameStore.loadMatch(
          [null, ...serverMoves],
          undefined,
          resultText,
          boardSize,
          handicap,
          winner,
          reviewChat,
        );
        break;
      }

      // Compare full move sequence (not just length) so any divergence/undo/rollback resyncs accurately
      if (serverMoves) {
        const localMoves = getMovesFromTree();
        if (
          !movesEqual(serverMoves, localMoves) ||
          gameStore.boardSize !== boardSize ||
          gameStore.handicap !== handicap
        ) {
          replayMovesIntoGameStore(serverMoves, boardSize, handicap);
        }
      }
      break;
    }

    case "game_start": {
      const state = useOnlineStore.getState();
      if (state.roomId) {
        fetchRoomInfo(state.roomId, set);
      }
      break;
    }

    case "move": {
      const p = msg.payload!;
      const x = p.x as number;
      const y = p.y as number;
      const color = p.color as PlayerColor;

      const state = useOnlineStore.getState();
      const myColor = getMyColor(state);
      if (color !== myColor) {
        gameStore.placeStone(x, y);
        const { soundEnabled, soundVolume } = gameStore;
        playStoneSound(soundEnabled, soundVolume);
      }
      break;
    }

    case "pass": {
      const p = msg.payload!;
      const color = p.color as PlayerColor;
      const state = useOnlineStore.getState();
      const myColor = getMyColor(state);
      if (color !== myColor) {
        gameStore.passTurn();
        const { soundEnabled, soundVolume } = gameStore;
        playPassSound(soundEnabled, soundVolume);

        set({ notification: "opponent_passed" });
        scheduleNotificationClear(3000);
      }
      break;
    }

    case "scoring_started": {
      set({ notification: "double_pass_review" });
      gameStore.setIsScoring(true);
      break;
    }

    case "game_over": {
      const p = msg.payload!;
      gameStore.resignGame();

      const state = useOnlineStore.getState();
      const myColor = getMyColor(state);
      const serverWinner = (p.winner as PlayerColor | "DRAW" | null) ?? null;

      if (state.roomInfo) {
        set({
          roomInfo: {
            ...state.roomInfo,
            status: "finished",
            winner: serverWinner,
            resultText:
              typeof p.resultText === "string"
                ? p.resultText
                : state.roomInfo.resultText,
          },
        });
      }

      if (p.reason === "resign") {
        const resignedBy = p.resignedBy as PlayerColor;
        const winner = p.winner as PlayerColor;
        gameStore.setWinner(winner);
        gameStore.setGameResultText(`${winner} wins (${resignedBy} resigned)`);

        const { soundEnabled, soundVolume } = gameStore;
        const isWinner = myColor === winner;
        if (isWinner) playWinSound(soundEnabled, soundVolume);
        else playLoseSound(soundEnabled, soundVolume);
        set({ notification: isWinner ? "resign_win" : "resign_lose" });

        autoSaveAndReview(myColor, winner);
      } else if (p.reason === "double_pass") {
        // Consume server-computed scoring result so both players do not duplicate KataGo scoring calls
        const serverDeadStones = Array.isArray(p.deadStones)
          ? (p.deadStones as { x: number; y: number }[])
          : null;
        const serverResultText =
          typeof p.resultText === "string" ? p.resultText : null;

        gameStore.setIsScoring(false);
        if (serverDeadStones) {
          gameStore.setDeadStones(serverDeadStones);
        }

        const { soundEnabled, soundVolume } = useGameStore.getState();
        if (serverWinner === "DRAW") {
          gameStore.setWinner("DRAW");
          gameStore.setGameResultText(serverResultText || "Draw");
          playWinSound(soundEnabled, soundVolume);
          set({ notification: "draw" });
        } else if (serverWinner === "BLACK" || serverWinner === "WHITE") {
          gameStore.setWinner(serverWinner);
          gameStore.setGameResultText(serverResultText || `${serverWinner}`);
          const isWinner = myColor === serverWinner;
          if (isWinner) playWinSound(soundEnabled, soundVolume);
          else playLoseSound(soundEnabled, soundVolume);
          set({ notification: isWinner ? "score_win" : "score_lose" });
        } else {
          gameStore.setGameResultText(
            serverResultText || "Cannot calculate result",
          );
          set({ notification: "double_pass_review" });
        }

        autoSaveAndReview(myColor, serverWinner, serverDeadStones);
      }
      break;
    }

    case "chat": {
      const p = msg.payload!;
      const chatMsg: ChatMessage = {
        sender: p.sender as "host" | "guest",
        message: p.message as string,
        createdAt: p.createdAt as string,
      };

      const onlineState = useOnlineStore.getState();
      const { soundEnabled, soundVolume } = useGameStore.getState();

      if (chatMsg.sender !== onlineState.myRole) {
        playChatReceiveSound(soundEnabled, soundVolume);
      } else {
        playChatSendSound(soundEnabled, soundVolume);
      }

      set({
        chatMessages: [...onlineState.chatMessages, chatMsg],
      });
      break;
    }

    case "undo_request": {
      set({ pendingUndoRequest: "received" });
      break;
    }

    case "undo_accepted": {
      set({ pendingUndoRequest: null, notification: null });
      const p = msg.payload!;
      const moves = p.moves as ({ x: number; y: number } | null)[];
      const undoUsedBy = p.undoUsedBy as "host" | "guest" | undefined;
      const state = useOnlineStore.getState();
      if (state.roomInfo) {
        replayMovesIntoGameStore(
          moves,
          state.roomInfo.boardSize,
          state.roomInfo.handicap,
        );
        const updatedRoomInfo = { ...state.roomInfo, moves };
        if (undoUsedBy === "host") updatedRoomInfo.undoHostUsed = true;
        if (undoUsedBy === "guest") updatedRoomInfo.undoGuestUsed = true;
        set({ roomInfo: updatedRoomInfo });
      }
      break;
    }

    case "undo_rejected": {
      set({ pendingUndoRequest: null, notification: "undo_rejected" });
      scheduleNotificationClear(3000);
      break;
    }

    case "room_closed": {
      const p = msg.payload!;
      const closedBy = p.by as "host" | "guest";
      const onlineState = useOnlineStore.getState();
      const iSentLeave = closedBy === onlineState.myRole;

      if (iSentLeave) {
        break;
      }

      const isPlaying = !gameStore.isReviewMode && !gameStore.isGameOver;
      if (isPlaying) {
        const myColor = getMyColor(onlineState);
        gameStore.resignGame();
        if (myColor) {
          gameStore.setWinner(myColor);
          gameStore.setGameResultText(`${myColor} wins (opponent left)`);
          const { soundEnabled, soundVolume } = gameStore;
          playWinSound(soundEnabled, soundVolume);
        }
        set({ notification: "opponent_left_win" });
        autoSaveAndReview(myColor, myColor as PlayerColor | undefined);
      } else {
        set({ notification: "opponent_left" });
      }

      onlineState.disconnectWs();
      break;
    }

    case "opponent_disconnected":
      break;

    case "opponent_reconnected":
      set({ notification: null });
      break;

    case "error": {
      const errorMsg =
        typeof msg.payload?.message === "string"
          ? msg.payload.message
          : "Online error";
      console.error("Online WS error:", errorMsg);
      useToastStore.getState().showToast(errorMsg, "error");
      // Resync local board from server so rejected optimistic moves/passes roll back cleanly
      const currentRoomId = useOnlineStore.getState().roomId;
      if (currentRoomId && !gameStore.isReviewMode) {
        void resyncRoomFromServer(currentRoomId, set);
      }
      break;
    }
  }
}

function getMyColor(state: OnlineState): PlayerColor | null {
  if (!state.roomInfo || !state.myRole) return null;
  if (state.myRole === "host") return state.roomInfo.hostColor as PlayerColor;
  return state.roomInfo.hostColor === "BLACK" ? "WHITE" : "BLACK";
}

async function fetchRoomInfo(
  roomId: string,
  set: (partial: Partial<OnlineState>) => void,
): Promise<void> {
  try {
    const res = await fetchWithAuth(`${API_BASE}/online/rooms/${roomId}`);
    if (!res.ok) return;
    const info = (await res.json()) as RoomInfo;
    set({ roomInfo: info });
  } catch {
    // Ignore fetch errors
  }
}

// Helper to get my color (exported for use in components)
export function getOnlineMyColor(): PlayerColor | null {
  const state = useOnlineStore.getState();
  return getMyColor(state);
}

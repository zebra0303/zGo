import { WebSocket } from "ws";
import { createMemoryRateLimiter } from "@zebra/core/server";
import db from "../db";
import { verifyRoomToken } from "../middleware/auth";
import {
  getRoom,
  setConnection,
  setPendingUndo,
  markRoomExplicitlyClosed,
  removeConnection,
  closeRoomConnections,
  sendToOpponent,
  sendToRoom,
  sendTo,
} from "./roomManager";
import { applyMove, replayMoves, PlayerColor } from "../lib/goLogic";
import { scorePositionWithKataGo } from "../katago/scoring";

interface RoomRow {
  id: string;
  status: string;
  board_size: number;
  handicap: number;
  host_color: string;
  moves: string;
  current_player: string;
  undo_host_used: number;
  undo_guest_used: number;
  winner: string | null;
  result_text: string | null;
}

interface WsMessage {
  type: string;
  payload?: Record<string, unknown>;
}

// General WS message rate limiter + dedicated chat rate limiter via @zebra/core/server
const wsMessageLimiter = createMemoryRateLimiter({
  windowMs: 10_000,
  max: 40,
});
const wsChatLimiter = createMemoryRateLimiter({
  windowMs: 10_000,
  max: 15,
});

/** Dispose rate limiter cleanup timers on server shutdown. */
export function disposeOnlineRateLimiters(): void {
  wsMessageLimiter.dispose();
  wsChatLimiter.dispose();
}

/**
 * Check whether the requester has at least one own move on the board eligible to undo.
 * - If it is the requester's turn, at least 2 moves must exist (requester's move + opponent's reply).
 * - If it is the opponent's turn, at least 1 move must exist (requester's own last move).
 */
export function canRequestOnlineUndo(
  movesLength: number,
  isRequesterTurn: boolean,
): boolean {
  if (movesLength < 1) return false;
  if (isRequesterTurn && movesLength < 2) return false;
  return true;
}

/** Return how many trailing moves to pop when an online undo request is accepted. */
export function getUndoRemoveCount(
  movesLength: number,
  isRequesterTurn: boolean,
): number {
  if (!canRequestOnlineUndo(movesLength, isRequesterTurn)) return 0;
  return isRequesterTurn ? 2 : 1;
}

let socketCounter = 0;

export function handleOnlineConnection(ws: WebSocket): void {
  const socketKey = `ws-${++socketCounter}`;
  let authenticated = false;
  let roomId: string | null = null;
  let role: "host" | "guest" | null = null;

  // Prevent unhandled socket error events from crashing the Node process
  ws.on("error", (err) => {
    console.warn("WebSocket error:", err.message);
  });

  // Auto-close if not authenticated within 10s
  const authTimeout = setTimeout(() => {
    if (!authenticated) {
      sendTo(ws, {
        type: "error",
        payload: { message: "Authentication timeout" },
      });
      ws.close(4001, "Authentication timeout");
    }
  }, 10000);
  authTimeout.unref?.();

  ws.on("message", (data) => {
    try {
      // Enforce general WS rate limit across all message types
      const rateKey = roomId && role ? `${roomId}:${role}` : socketKey;
      if (!wsMessageLimiter.check(rateKey).allowed) {
        return sendTo(ws, {
          type: "error",
          payload: { message: "Message rate limit exceeded" },
        });
      }

      let msg: WsMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return sendTo(ws, {
          type: "error",
          payload: { message: "Invalid JSON" },
        });
      }

      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
        return sendTo(ws, {
          type: "error",
          payload: { message: "Invalid message format" },
        });
      }

      if (!authenticated) {
        if (msg.type === "auth") {
          handleAuth(ws, msg, (r, ro) => {
            clearTimeout(authTimeout);
            authenticated = true;
            roomId = r;
            role = ro;
          });
        } else {
          sendTo(ws, {
            type: "error",
            payload: { message: "Not authenticated" },
          });
        }
        return;
      }

      if (!roomId || !role) return;

      switch (msg.type) {
        case "move":
          handleMove(ws, roomId, role, msg);
          break;
        case "pass":
          handlePass(ws, roomId, role);
          break;
        case "resign":
          handleResign(roomId, role);
          break;
        case "chat": {
          if (!wsChatLimiter.check(`${roomId}:${role}`).allowed) {
            sendTo(ws, {
              type: "error",
              payload: { message: "Chat rate limit exceeded" },
            });
            break;
          }
          handleChat(ws, roomId, role, msg);
          break;
        }
        case "undo_request":
          handleUndoRequest(ws, roomId, role);
          break;
        case "undo_response":
          handleUndoResponse(roomId, role, msg);
          break;
        case "leave":
          handleLeave(roomId, role);
          break;
        default:
          sendTo(ws, {
            type: "error",
            payload: { message: `Unknown type: ${msg.type}` },
          });
      }
    } catch (err) {
      // Catch unexpected errors inside message handler so malformed payloads never crash the server
      console.error("WS message dispatch error:", err);
      sendTo(ws, {
        type: "error",
        payload: { message: "Internal message processing error" },
      });
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimeout);
    if (roomId && role) {
      const currentRoom = getRoom(roomId);
      if (currentRoom && currentRoom[role] !== ws) return;
      const wasExplicitlyClosed = currentRoom?.explicitlyClosed ?? false;

      const room = db
        .prepare(`SELECT status FROM online_rooms WHERE id = ?`)
        .get(roomId) as { status: string } | undefined;

      removeConnection(roomId, role);

      // Avoid emitting duplicate room_closed after handleLeave or during post-game review
      if (!wasExplicitlyClosed && room?.status !== "finished") {
        sendToOpponent(roomId, role, { type: "opponent_disconnected" });
      }
    }
  });
}

function getColorForRole(room: RoomRow, role: "host" | "guest"): PlayerColor {
  if (role === "host") return room.host_color as PlayerColor;
  return room.host_color === "BLACK" ? "WHITE" : "BLACK";
}

function handleAuth(
  ws: WebSocket,
  msg: WsMessage,
  onSuccess: (roomId: string, role: "host" | "guest") => void,
): void {
  const token = msg.payload?.roomToken;
  if (typeof token !== "string" || !token) {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Missing roomToken" },
    });
  }

  try {
    const decoded = verifyRoomToken(token);
    const room = db
      .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
      .get(decoded.roomId) as RoomRow | undefined;

    if (!room) {
      sendTo(ws, {
        type: "error",
        payload: { message: "Room not found" },
      });
      ws.close(4004, "Room not found");
      return;
    }

    setConnection(decoded.roomId, decoded.role, ws);
    onSuccess(decoded.roomId, decoded.role);

    // Alias created_at to createdAt so client displays valid timestamps on reconnect
    const chatRows = db
      .prepare(
        `SELECT sender, message, created_at AS createdAt FROM online_chat WHERE room_id = ? ORDER BY id`,
      )
      .all(decoded.roomId);

    // Include boardSize, handicap, and resultText so reconnecting clients reconstruct state accurately
    sendTo(ws, {
      type: "room_state",
      payload: {
        status: room.status,
        boardSize: room.board_size,
        handicap: room.handicap,
        moves: JSON.parse(room.moves),
        currentPlayer: room.current_player,
        undoHostUsed: room.undo_host_used === 1,
        undoGuestUsed: room.undo_guest_used === 1,
        winner: room.winner,
        resultText: room.result_text,
        chat: chatRows,
      },
    });

    sendToOpponent(decoded.roomId, decoded.role, {
      type: "opponent_reconnected",
    });
  } catch {
    sendTo(ws, { type: "error", payload: { message: "Invalid token" } });
    ws.close(4001, "Invalid token");
  }
}

function handleMove(
  ws: WebSocket,
  roomId: string,
  role: "host" | "guest",
  msg: WsMessage,
): void {
  const room = db
    .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
    .get(roomId) as RoomRow | undefined;

  if (!room || room.status !== "playing") {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Game not in progress" },
    });
  }

  const myColor = getColorForRole(room, role);

  if (room.current_player !== myColor) {
    return sendTo(ws, { type: "error", payload: { message: "Not your turn" } });
  }

  // Strictly validate integer bounds so fractional/NaN coordinates cannot crash goLogic
  const x = msg.payload?.x;
  const y = msg.payload?.y;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    x >= room.board_size ||
    y < 0 ||
    y >= room.board_size
  ) {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Invalid coordinates" },
    });
  }

  const moves: ({ x: number; y: number } | null)[] = JSON.parse(room.moves);
  const { board, previousBoard } = replayMoves(
    moves,
    room.board_size,
    room.handicap,
  );

  const result = applyMove(board, x, y, myColor, previousBoard);
  if (!result.isValid) {
    return sendTo(ws, {
      type: "error",
      payload: { message: `Invalid move: ${result.reason}` },
    });
  }

  // Clear any stale pending undo when gameplay advances
  setPendingUndo(roomId, null);

  moves.push({ x, y });
  const nextPlayer: PlayerColor = myColor === "BLACK" ? "WHITE" : "BLACK";
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE online_rooms SET moves = ?, current_player = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(moves), nextPlayer, now, roomId);

  sendToRoom(roomId, {
    type: "move",
    payload: { x, y, color: myColor, captured: result.captured },
  });
}

function handlePass(
  ws: WebSocket,
  roomId: string,
  role: "host" | "guest",
): void {
  const room = db
    .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
    .get(roomId) as RoomRow | undefined;

  if (!room || room.status !== "playing") {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Game not in progress" },
    });
  }

  const myColor = getColorForRole(room, role);

  if (room.current_player !== myColor) {
    return sendTo(ws, { type: "error", payload: { message: "Not your turn" } });
  }

  setPendingUndo(roomId, null);

  const moves: ({ x: number; y: number } | null)[] = JSON.parse(room.moves);
  const lastMove = moves.length > 0 ? moves[moves.length - 1] : undefined;
  const isConsecutivePass = lastMove === null;

  moves.push(null);
  const nextPlayer: PlayerColor = myColor === "BLACK" ? "WHITE" : "BLACK";
  const now = new Date().toISOString();

  if (isConsecutivePass) {
    db.prepare(
      `UPDATE online_rooms SET moves = ?, current_player = ?, status = 'finished', updated_at = ? WHERE id = ?`,
    ).run(JSON.stringify(moves), nextPlayer, now, roomId);

    sendToRoom(roomId, {
      type: "pass",
      payload: { color: myColor },
    });

    // Notify clients scoring started, then compute KataGo score ONCE on server and broadcast final result
    sendToRoom(roomId, { type: "scoring_started" });
    void scorePositionWithKataGo(moves, room.board_size, room.handicap)
      .then((scoreResult) => {
        const finishedAt = new Date().toISOString();
        db.prepare(
          `UPDATE online_rooms SET winner = ?, result_text = ?, updated_at = ? WHERE id = ?`,
        ).run(scoreResult.winner, scoreResult.resultText, finishedAt, roomId);
        sendToRoom(roomId, {
          type: "game_over",
          payload: {
            reason: "double_pass",
            winner: scoreResult.winner,
            score: scoreResult.score,
            resultText: scoreResult.resultText,
            deadStones: scoreResult.deadStones,
          },
        });
      })
      .catch((err) => {
        console.warn("Server double-pass scoring failed:", err);
        sendToRoom(roomId, {
          type: "game_over",
          payload: {
            reason: "double_pass",
            winner: null,
            resultText: null,
            deadStones: [],
          },
        });
      });
  } else {
    db.prepare(
      `UPDATE online_rooms SET moves = ?, current_player = ?, updated_at = ? WHERE id = ?`,
    ).run(JSON.stringify(moves), nextPlayer, now, roomId);

    sendToRoom(roomId, {
      type: "pass",
      payload: { color: myColor },
    });
  }
}

function handleResign(roomId: string, role: "host" | "guest"): void {
  const room = db
    .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
    .get(roomId) as RoomRow | undefined;

  if (!room || room.status !== "playing") return;

  setPendingUndo(roomId, null);

  const myColor = getColorForRole(room, role);
  const winnerColor: PlayerColor = myColor === "BLACK" ? "WHITE" : "BLACK";
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE online_rooms SET status = 'finished', winner = ?, result_text = ?, updated_at = ? WHERE id = ?`,
  ).run(winnerColor, `${winnerColor} wins by resignation`, now, roomId);

  sendToRoom(roomId, {
    type: "game_over",
    payload: { winner: winnerColor, reason: "resign", resignedBy: myColor },
  });
}

function handleChat(
  ws: WebSocket,
  roomId: string,
  role: "host" | "guest",
  msg: WsMessage,
): void {
  const memRoom = getRoom(roomId);
  if (memRoom?.explicitlyClosed) {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Chat is closed for this room" },
    });
  }

  // Block chat once room is finished or missing so closed rooms cannot be spammed
  const room = db
    .prepare(`SELECT status FROM online_rooms WHERE id = ?`)
    .get(roomId) as { status: string } | undefined;
  if (!room || room.status === "finished") {
    return sendTo(ws, {
      type: "error",
      payload: { message: "Chat is disabled after game ends" },
    });
  }

  const message = msg.payload?.message;
  if (typeof message !== "string" || message.trim().length === 0) return;

  const trimmed = message.trim().slice(0, 200);
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO online_chat (room_id, sender, message, created_at) VALUES (?, ?, ?, ?)`,
  ).run(roomId, role, trimmed, now);

  sendToRoom(roomId, {
    type: "chat",
    payload: { sender: role, message: trimmed, createdAt: now },
  });
}

function handleUndoRequest(
  ws: WebSocket,
  roomId: string,
  role: "host" | "guest",
): void {
  const room = db
    .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
    .get(roomId) as RoomRow | undefined;

  if (!room || room.status !== "playing") return;

  const used = role === "host" ? room.undo_host_used : room.undo_guest_used;
  if (used) return;

  // Reject concurrent overlapping undo requests
  const memRoom = getRoom(roomId);
  if (memRoom?.pendingUndoBy) {
    return sendTo(ws, {
      type: "error",
      payload: { message: "An undo request is already pending" },
    });
  }

  const moves: ({ x: number; y: number } | null)[] = JSON.parse(room.moves);
  const myColor = getColorForRole(room, role);
  const isMyTurn = room.current_player === myColor;

  // Reject undo if requester has not played a move yet
  if (!canRequestOnlineUndo(moves.length, isMyTurn)) {
    return sendTo(ws, {
      type: "error",
      payload: { message: "No move available to undo" },
    });
  }

  // Record requester in room state so handleUndoResponse can verify legitimacy
  setPendingUndo(roomId, role);

  sendToOpponent(roomId, role, {
    type: "undo_request",
    payload: { from: role },
  });
}

function handleUndoResponse(
  roomId: string,
  role: "host" | "guest",
  msg: WsMessage,
): void {
  const accepted = msg.payload?.accepted === true;
  const requesterRole = role === "host" ? "guest" : "host";

  // Verify an actual pending undo request exists from the opponent (prevents arbitrary forced undos)
  const memRoom = getRoom(roomId);
  if (!memRoom || memRoom.pendingUndoBy !== requesterRole) {
    return;
  }
  setPendingUndo(roomId, null);

  if (!accepted) {
    sendToOpponent(roomId, role, { type: "undo_rejected" });
    return;
  }

  const room = db
    .prepare(`SELECT * FROM online_rooms WHERE id = ?`)
    .get(roomId) as RoomRow | undefined;

  if (!room || room.status !== "playing") return;

  const alreadyUsed =
    requesterRole === "host" ? room.undo_host_used : room.undo_guest_used;
  if (alreadyUsed) return;

  const moves: ({ x: number; y: number } | null)[] = JSON.parse(room.moves);
  const requesterColor = getColorForRole(room, requesterRole);
  const isRequesterTurn = room.current_player === requesterColor;
  const removeCount = getUndoRemoveCount(moves.length, isRequesterTurn);
  if (removeCount === 0) return;

  moves.splice(moves.length - removeCount, removeCount);

  const { currentPlayer } = replayMoves(moves, room.board_size, room.handicap);

  const undoColumn =
    requesterRole === "host" ? "undo_host_used" : "undo_guest_used";
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE online_rooms SET moves = ?, current_player = ?, ${undoColumn} = 1, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(moves), currentPlayer, now, roomId);

  sendToRoom(roomId, {
    type: "undo_accepted",
    payload: { moves, currentPlayer, undoUsedBy: requesterRole },
  });
}

function handleLeave(roomId: string, role: "host" | "guest"): void {
  const now = new Date().toISOString();

  markRoomExplicitlyClosed(roomId);

  db.prepare(
    `UPDATE online_rooms SET status = 'finished', updated_at = ? WHERE id = ?`,
  ).run(now, roomId);

  sendToRoom(roomId, {
    type: "room_closed",
    payload: { by: role },
  });

  // Close room sockets shortly after sending room_closed so clients cannot keep sockets open
  setTimeout(() => {
    closeRoomConnections(roomId, 4002, "Room closed");
  }, 50).unref?.();
}

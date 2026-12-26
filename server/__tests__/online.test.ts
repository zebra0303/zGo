import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";
import type { WebSocket } from "ws";
import { replayMoves, isValidHandicap, applyMove } from "../src/lib/goLogic";
import {
  canRequestOnlineUndo,
  getUndoRemoveCount,
  handleOnlineConnection,
} from "../src/ws/onlineHandler";
import { signRoomToken } from "../src/middleware/auth";
import db, { cleanupOldOnlineRooms } from "../src/db";

class MockWebSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: { type: string; payload?: Record<string, unknown> }[] = [];
  closedCode: number | null = null;

  send = vi.fn((raw: string) => {
    this.sent.push(JSON.parse(raw));
  });

  close = vi.fn((code?: number) => {
    this.closedCode = code ?? 1000;
    this.readyState = 3; // CLOSED
    this.emit("close");
  });

  receive(msg: object) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
}

describe("replayMoves with handicap stones & isValidHandicap", () => {
  it("validates handicap rules consistently", () => {
    expect(isValidHandicap(19, 0)).toBe(true);
    expect(isValidHandicap(19, 2)).toBe(true);
    expect(isValidHandicap(19, 9)).toBe(true);
    expect(isValidHandicap(9, 4)).toBe(true);

    // Reject handicap=1 and handicap > 0 on < 9x9
    expect(isValidHandicap(19, 1)).toBe(false);
    expect(isValidHandicap(9, 1)).toBe(false);
    expect(isValidHandicap(7, 2)).toBe(false);
    expect(isValidHandicap(7, 0)).toBe(true);
    expect(isValidHandicap(19, 10)).toBe(false);
    expect(isValidHandicap(19, -1)).toBe(false);
  });

  it("places initial black handicap stones before replaying moves", () => {
    const state = replayMoves([], 19, 4);
    expect(state.currentPlayer).toBe("WHITE");
    // 4-stone handicap on 19x19 occupies all four 4-4 star points
    expect(state.board[3][15]).toBe("BLACK");
    expect(state.board[15][3]).toBe("BLACK");
    expect(state.board[15][15]).toBe("BLACK");
    expect(state.board[3][3]).toBe("BLACK");

    // Attempting to play on top of an existing handicap stone must be rejected
    const occupied = applyMove(state.board, 3, 3, "WHITE", state.previousBoard);
    expect(occupied.isValid).toBe(false);
    expect(occupied.reason).toBe("Occupied");
  });

  it("replays moves starting with WHITE on top of handicap stones", () => {
    const state = replayMoves(
      [
        { x: 9, y: 9 }, // WHITE first move
        { x: 10, y: 10 }, // BLACK second move
      ],
      19,
      2,
    );
    expect(state.board[3][15]).toBe("BLACK");
    expect(state.board[15][3]).toBe("BLACK");
    expect(state.board[9][9]).toBe("WHITE");
    expect(state.board[10][10]).toBe("BLACK");
    expect(state.currentPlayer).toBe("WHITE");
  });
});

describe("online undo helpers & WS onlineHandler guards", () => {
  beforeEach(() => {
    db.prepare("DELETE FROM online_chat").run();
    db.prepare("DELETE FROM online_rooms").run();
  });

  it("enforces undo move-count rules based on whose turn it is", () => {
    // 0 moves: nobody can undo
    expect(canRequestOnlineUndo(0, true)).toBe(false);
    expect(canRequestOnlineUndo(0, false)).toBe(false);

    // 1 move played: requester whose turn it IS hasn't played yet -> rejected
    expect(canRequestOnlineUndo(1, true)).toBe(false);
    expect(getUndoRemoveCount(1, true)).toBe(0);

    // 1 move played: requester whose turn it is NOT just played -> allowed (pops 1)
    expect(canRequestOnlineUndo(1, false)).toBe(true);
    expect(getUndoRemoveCount(1, false)).toBe(1);

    // 2 moves played: requester whose turn it IS played move 1 -> allowed (pops 2)
    expect(canRequestOnlineUndo(2, true)).toBe(true);
    expect(getUndoRemoveCount(2, true)).toBe(2);
  });

  it("blocks undo before playing, concurrent undo requests, and chat after game finishes", () => {
    const roomId = "room-guard-test";
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO online_rooms
       (id, status, board_size, handicap, host_nickname, host_character, host_color, guest_nickname, guest_character, moves, current_player, created_at, updated_at)
       VALUES (?, 'playing', 9, 0, 'Host', 'fox', 'BLACK', 'Guest', 'cat', '[]', 'BLACK', ?, ?)`,
    ).run(roomId, now, now);

    const hostWs = new MockWebSocket();
    const guestWs = new MockWebSocket();
    handleOnlineConnection(hostWs as unknown as WebSocket);
    handleOnlineConnection(guestWs as unknown as WebSocket);

    hostWs.receive({
      type: "auth",
      payload: { roomToken: signRoomToken(roomId, "host") },
    });
    guestWs.receive({
      type: "auth",
      payload: { roomToken: signRoomToken(roomId, "guest") },
    });

    // room_state must include boardSize and handicap
    const hostRoomState = hostWs.sent.find((m) => m.type === "room_state");
    expect(hostRoomState?.payload?.boardSize).toBe(9);
    expect(hostRoomState?.payload?.handicap).toBe(0);

    // Undo on 0 moves rejected with error
    hostWs.sent = [];
    hostWs.receive({ type: "undo_request" });
    expect(hostWs.sent.some((m) => m.type === "error")).toBe(true);

    // Host (BLACK) plays move 1
    hostWs.receive({ type: "move", payload: { x: 4, y: 4 } });

    // Guest (WHITE) hasn't played yet (it is guest's turn with 1 move) -> undo rejected
    guestWs.sent = [];
    guestWs.receive({ type: "undo_request" });
    expect(guestWs.sent.some((m) => m.type === "error")).toBe(true);

    // Host requests undo after playing -> forwarded to guest; concurrent request blocked
    hostWs.sent = [];
    guestWs.sent = [];
    hostWs.receive({ type: "undo_request" });
    expect(guestWs.sent.some((m) => m.type === "undo_request")).toBe(true);

    hostWs.receive({ type: "undo_request" });
    expect(
      hostWs.sent.some(
        (m) =>
          m.type === "error" &&
          String(m.payload?.message).includes("already pending"),
      ),
    ).toBe(true);

    // Resign finishes the room -> chat after finish must be blocked
    hostWs.receive({ type: "resign" });
    guestWs.sent = [];
    guestWs.receive({ type: "chat", payload: { message: "late spam" } });
    expect(
      guestWs.sent.some(
        (m) =>
          m.type === "error" &&
          String(m.payload?.message).includes("disabled after game ends"),
      ),
    ).toBe(true);

    hostWs.close();
    guestWs.close();
  });

  it("cleans up expired waiting and stale rooms along with child online_chat rows", () => {
    const oldWaitingTs = new Date(
      Date.now() - 25 * 60 * 60 * 1000,
    ).toISOString();
    const oldFinishedTs = new Date(
      Date.now() - 31 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const freshTs = new Date().toISOString();

    db.prepare(
      `INSERT INTO online_rooms (id, status, board_size, handicap, host_nickname, host_character, host_color, created_at, updated_at)
       VALUES (?, 'waiting', 19, 0, 'H1', 'fox', 'BLACK', ?, ?)`,
    ).run("old-waiting", oldWaitingTs, oldWaitingTs);
    db.prepare(
      `INSERT INTO online_rooms (id, status, board_size, handicap, host_nickname, host_character, host_color, created_at, updated_at)
       VALUES (?, 'finished', 19, 0, 'H2', 'fox', 'BLACK', ?, ?)`,
    ).run("old-finished", oldFinishedTs, oldFinishedTs);
    db.prepare(
      `INSERT INTO online_rooms (id, status, board_size, handicap, host_nickname, host_character, host_color, created_at, updated_at)
       VALUES (?, 'playing', 19, 0, 'H3', 'fox', 'BLACK', ?, ?)`,
    ).run("active-room", freshTs, freshTs);

    // Attach chat messages to both expired rooms and the active room
    db.prepare(
      `INSERT INTO online_chat (room_id, sender, message, created_at) VALUES (?, 'host', 'hi', ?)`,
    ).run("old-waiting", oldWaitingTs);
    db.prepare(
      `INSERT INTO online_chat (room_id, sender, message, created_at) VALUES (?, 'host', 'gg', ?)`,
    ).run("old-finished", oldFinishedTs);
    db.prepare(
      `INSERT INTO online_chat (room_id, sender, message, created_at) VALUES (?, 'host', 'live', ?)`,
    ).run("active-room", freshTs);

    const res = cleanupOldOnlineRooms();
    expect(res).toEqual({ deletedWaiting: 1, deletedStale: 1 });

    const remainingRooms = db.prepare("SELECT id FROM online_rooms").all() as {
      id: string;
    }[];
    expect(remainingRooms.map((r) => r.id)).toEqual(["active-room"]);

    const remainingChats = db
      .prepare("SELECT room_id FROM online_chat")
      .all() as { room_id: string }[];
    expect(remainingChats.map((c) => c.room_id)).toEqual(["active-room"]);
  });
});

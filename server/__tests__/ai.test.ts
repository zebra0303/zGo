import { describe, it, expect } from "vitest";
import express from "express";
import http from "http";
import cookieParser from "cookie-parser";
import aiRouter, {
  computeCritique,
  isValidAiDifficulty,
  isValidBoardMatrix,
  isValidBoardParams,
  isValidCritiqueCoords,
  isValidTeacherVisits,
} from "../src/routes/ai";
import { signAdminToken } from "../src/middleware/auth";

const createBoard = (size: number): (string | null)[][] =>
  Array.from({ length: size }, () => Array(size).fill(null));

describe("AI route parameter validation", () => {
  it("validates boardSize, handicap consistency, and moves bounds", () => {
    expect(isValidBoardParams(19, 0, [{ x: 3, y: 3 }, null])).toBe(true);
    expect(isValidBoardParams(19, 2)).toBe(true);
    expect(isValidBoardParams(9, 4)).toBe(true);

    // Reject handicap 1 and handicap on small boards (<9)
    expect(isValidBoardParams(19, 1)).toBe(false);
    expect(isValidBoardParams(7, 2)).toBe(false);
    expect(isValidBoardParams(7, 0)).toBe(true);

    // Reject out-of-range moves
    expect(isValidBoardParams(9, 0, [{ x: 9, y: 0 }])).toBe(false);
    expect(isValidBoardParams(9, 0, [{ x: -1, y: 0 }])).toBe(false);
    expect(isValidBoardParams(9, 0, [{ x: 1.5, y: 0 }])).toBe(false);
  });

  it("validates teacherVisits strictly (10..2000, no NaN/Infinity)", () => {
    expect(isValidTeacherVisits(undefined)).toBe(true);
    expect(isValidTeacherVisits(10)).toBe(true);
    expect(isValidTeacherVisits(330)).toBe(true);
    expect(isValidTeacherVisits(2000)).toBe(true);

    expect(isValidTeacherVisits(9)).toBe(false);
    expect(isValidTeacherVisits(2001)).toBe(false);
    expect(isValidTeacherVisits(Number.NaN)).toBe(false);
    expect(isValidTeacherVisits(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidTeacherVisits("330")).toBe(false);
  });

  it("validates aiDifficulty strictly (integer 1..10)", () => {
    expect(isValidAiDifficulty(undefined)).toBe(true);
    expect(isValidAiDifficulty(1)).toBe(true);
    expect(isValidAiDifficulty(10)).toBe(true);
    expect(isValidAiDifficulty(0)).toBe(false);
    expect(isValidAiDifficulty(11)).toBe(false);
    expect(isValidAiDifficulty(5.5)).toBe(false);
    expect(isValidAiDifficulty(Number.NaN)).toBe(false);
  });

  it("validates board matrix shape and cell values", () => {
    const valid = createBoard(9);
    valid[0][0] = "BLACK";
    valid[0][1] = "WHITE";
    expect(isValidBoardMatrix(valid, 9)).toBe(true);
    expect(isValidBoardMatrix(valid, 19)).toBe(false);

    const invalidCell = createBoard(9);
    invalidCell[0][0] = "GREEN";
    expect(isValidBoardMatrix(invalidCell, 9)).toBe(false);
  });

  it("validates critique coordinates", () => {
    expect(isValidCritiqueCoords({ x: 3, y: 3 }, [{ x: 4, y: 4 }], 19)).toBe(
      true,
    );
    expect(isValidCritiqueCoords({ x: 19, y: 3 }, [{ x: 4, y: 4 }], 19)).toBe(
      false,
    );
    expect(isValidCritiqueCoords({ x: 3, y: 3 }, [{ x: -1, y: 4 }], 19)).toBe(
      false,
    );
  });
});

describe("POST /api/ai/critique (synchronous, no KataGo)", () => {
  it("computes critique directly via computeCritique helper", () => {
    const board = createBoard(9);
    // White stone at (1,1) surrounded on 3 sides -> capture at (2,1) is urgency 1
    board[0][1] = "BLACK";
    board[2][1] = "BLACK";
    board[1][0] = "BLACK";
    board[1][1] = "WHITE";

    const critique = computeCritique(
      board,
      "BLACK",
      { x: 4, y: 4 },
      [{ x: 2, y: 1 }],
      "en",
      9,
    );
    expect(critique).toBeTruthy();
    expect(critique).toContain("C8");
    expect(critique).toContain("E5");

    // Following recommended move yields null critique
    expect(
      computeCritique(
        board,
        "BLACK",
        { x: 2, y: 1 },
        [{ x: 2, y: 1 }],
        "en",
        9,
      ),
    ).toBeNull();
  });

  it("serves POST /api/ai/critique without requiring KataGo readiness", async () => {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/ai", aiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const token = signAdminToken();
      const board = createBoard(9);

      const res = await fetch(`http://127.0.0.1:${port}/api/ai/critique`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_token=${token}`,
        },
        body: JSON.stringify({
          board,
          currentPlayer: "BLACK",
          lastUserMove: { x: 4, y: 4 },
          lastRecommendations: [{ x: 2, y: 2 }],
          language: "en",
          boardSize: 9,
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { critique: string | null };
      expect(typeof data.critique).toBe("string");
      expect(data.critique).toContain("C7");

      // Invalid payload rejected with 400
      const badRes = await fetch(`http://127.0.0.1:${port}/api/ai/critique`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_token=${token}`,
        },
        body: JSON.stringify({
          board,
          currentPlayer: "BLACK",
          lastUserMove: { x: 99, y: 0 },
          lastRecommendations: [{ x: 2, y: 2 }],
          boardSize: 9,
        }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

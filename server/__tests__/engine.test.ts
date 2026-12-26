import { describe, it, expect } from "vitest";
import {
  parseKataGoStderrLine,
  type StderrParseState,
} from "../src/katago/engine";
import { parseFinalScore } from "../src/katago/scoring";

describe("KataGo stderr parsing (root vs candidate winrate)", () => {
  it("updates winRate from root search line and does NOT overwrite it with candidate move lines", () => {
    const state: StderrParseState = {
      isReady: false,
      winRate: 50,
      recommendations: [],
    };

    const readyRes = parseKataGoStderrLine(
      "GTP ready, beginning main protocol loop",
      state,
    );
    expect(readyRes.becameReady).toBe(true);
    expect(state.isReady).toBe(true);

    // Root search line reports +40c utility => ((0.4 + 1) / 2) * 100 = 70%
    parseKataGoStderrLine(
      ": T   0.00c W  40.00c S  +3.50c ( +3.5 L  0.00) N      100",
      state,
    );
    expect(state.winRate).toBeCloseTo(70.0, 2);

    // Candidate move lines (top move first, worst lowest-visit move last)
    parseKataGoStderrLine(
      "D4 : T   0.00c W  42.00c S  +3.80c ( +3.8 L  0.00) N       80",
      state,
    );
    parseKataGoStderrLine(
      "Q16 : T  -0.10c W  30.00c S  +2.00c ( +2.0 L  0.00) N       19",
      state,
    );
    parseKataGoStderrLine(
      "A1 : T  -0.90c W -90.00c S -25.00c (-25.0 L  0.00) N        1",
      state,
    );

    // Root winRate MUST remain 70%, NOT overwritten by A1's 5% winrate
    expect(state.winRate).toBeCloseTo(70.0, 2);
    expect(state.recommendations).toHaveLength(3);
    expect(state.recommendations[0]).toMatchObject({
      move: "D4",
      visits: 80,
    });
    expect(state.recommendations[0].winrate).toBeCloseTo(71.0, 2);
    expect(state.recommendations[2]).toMatchObject({
      move: "A1",
      visits: 1,
    });
    expect(state.recommendations[2].winrate).toBeCloseTo(5.0, 2);
  });

  it("resets recommendations when a new root line arrives", () => {
    const state: StderrParseState = {
      isReady: true,
      winRate: 50,
      recommendations: [{ move: "D4", winrate: 60, visits: 50 }],
    };

    parseKataGoStderrLine(": T 0.00 W 0.20 S +1.0 N 50", state);
    expect(state.recommendations).toEqual([]);
    expect(state.winRate).toBeCloseTo(60.0, 2);
  });

  it("clamps explicit winrate lines in both 0..1 and 0..100 formats", () => {
    const state: StderrParseState = {
      isReady: true,
      winRate: 50,
      recommendations: [],
    };
    parseKataGoStderrLine("winrate: 0.654", state);
    expect(state.winRate).toBeCloseTo(65.4, 2);

    parseKataGoStderrLine("winrate=120", state);
    expect(state.winRate).toBe(100);
  });
});

describe("parseFinalScore", () => {
  it("parses black, white, draw, and invalid score strings", () => {
    expect(parseFinalScore("B+3.5")).toEqual({
      winner: "BLACK",
      resultText: "Black +3.5",
    });
    expect(parseFinalScore("W+12.5")).toEqual({
      winner: "WHITE",
      resultText: "White +12.5",
    });
    expect(parseFinalScore("0")).toEqual({
      winner: "DRAW",
      resultText: "Draw",
    });
    expect(parseFinalScore("D+0")).toEqual({
      winner: "DRAW",
      resultText: "Draw",
    });
    expect(parseFinalScore("Score unavailable")).toEqual({
      winner: null,
      resultText: null,
    });
  });
});

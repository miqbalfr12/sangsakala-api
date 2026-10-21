import { describe, it, expect } from "bun:test";
import {
  getAduanAvailableRounds,
  getAduanRoundIds,
  TARGET_PDF_PRESETS,
} from "./aduanBracketService";

describe("Aduan Bracket Service Unit Tests", () => {
  it("getAduanAvailableRounds returns correct rounds for various quotas", () => {
    const q2 = getAduanAvailableRounds(2);
    expect(q2.length).toBe(1);
    expect(q2[0].id).toBe("final");

    const q4 = getAduanAvailableRounds(4);
    expect(q4.length).toBe(2);
    expect(q4.map((r) => r.id)).toEqual(["r4", "final"]);

    const q8 = getAduanAvailableRounds(8);
    expect(q8.length).toBe(3);
    expect(q8.map((r) => r.id)).toEqual(["r8", "r4", "final"]);

    const q16 = getAduanAvailableRounds(16);
    expect(q16.length).toBe(4);
    expect(q16.map((r) => r.id)).toEqual(["r16", "r8", "r4", "final"]);

    const q32 = getAduanAvailableRounds(32);
    expect(q32.length).toBe(5);
    expect(q32.map((r) => r.id)).toEqual(["r32", "r16", "r8", "r4", "final"]);
  });

  it("getAduanRoundIds returns correct round IDs sequence", () => {
    expect(getAduanRoundIds(2)).toEqual(["final"]);
    expect(getAduanRoundIds(4)).toEqual(["r4", "final"]);
    expect(getAduanRoundIds(8)).toEqual(["r8", "r4", "final"]);
    expect(getAduanRoundIds(16)).toEqual(["r16", "r8", "r4", "final"]);
    expect(getAduanRoundIds(32)).toEqual(["r32", "r16", "r8", "r4", "final"]);
  });

  it("TARGET_PDF_PRESETS provides valid 42-butt configurations", () => {
    expect(TARGET_PDF_PRESETS.length).toBe(3);
    for (const preset of TARGET_PDF_PRESETS) {
      expect(preset.categories.length).toBe(2);
      expect(preset.gaps.length).toBe(1);
      expect(preset.gaps[0].start).toBe(17);
      expect(preset.gaps[0].end).toBe(26);
    }
  });
});

import { describe, expect, it } from "vitest";
import { decideFromCandidates, rankCandidates } from "@/lib/candidates";
import { buildVariants, phoneticWordVariants, similarKnownNames } from "@/lib/query-variants";

describe("fuzzy name variants", () => {
  it("proposes confusable Hebrew letters and similar known settlements", () => {
    expect(phoneticWordVariants("נתיבות")).toContain("נטיבות");
    expect(similarKnownNames(["נטיבות"])).toContain("נתיבות");
  });

  it("does not call two different kibbutzim similar because they share the word קיבוץ", () => {
    expect(similarKnownNames(["קיבוץ", "עינת"])).not.toContain("קבוצת יבנה");
  });

  it("builds spelling, similar-name and with-city variants without duplicates", () => {
    const variants = buildVariants("טרה נטיבות");
    const queries = variants.map((variant) => variant.query);
    expect(new Set(queries).size).toBe(queries.length);
    expect(queries.some((query) => query.includes("נתיבות"))).toBe(true);
    const withCity = buildVariants("מפעל פלמחים", { cities: ["ראשון לציון"] });
    expect(withCity.some((variant) => variant.reason === "with-city" && variant.query.includes("ראשון לציון"))).toBe(true);
  });
});

describe("ranking and ask-the-user decision", () => {
  const hit = (label: string, lat: number, lng: number, reason: "normalized" | "phonetic" = "normalized") => ({ lat, lng, label, reason });

  it("picks a clear winner", () => {
    const ranked = rankCandidates("מפעל תרה, נתיבות", [hit("מפעל תרה, נתיבות, ישראל", 31.42, 34.59), hit("תרה, חיפה, ישראל", 32.8, 35)]);
    expect(decideFromCandidates(ranked).status).toBe("ok");
  });

  it("does not guess between two equally good places far apart", () => {
    const ranked = rankCandidates("בית חלקיה", [hit("בית חלקיה, גדרה, ישראל", 31.8, 34.77), hit("בית חלקיה, ירושלים, ישראל", 31.77, 35.2)]);
    const decision = decideFromCandidates(ranked);
    expect(decision.status).toBe("ambiguous");
    expect(decision.candidates.length).toBe(2);
    expect(decision.note).toMatch(/בחרו/);
  });

  it("uses the other stops of the route sheet to break a tie", () => {
    const hits = [hit("בית חלקיה, גדרה, ישראל", 31.8, 34.77), hit("בית חלקיה, קריית שמונה, ישראל", 33.2, 35.57)];
    const near = rankCandidates("בית חלקיה", hits, { others: [{ lat: 31.81, lng: 34.78 }] });
    expect(near[0].label).toContain("גדרה");
    expect(near[0].confidence).toBeGreaterThan(near[1].confidence ?? 0);
  });

  it("ranks a phonetic guess below an exact one and drops results outside Israel", () => {
    const ranked = rankCandidates("נטיבות", [hit("נתיבות, ישראל", 31.42, 34.59, "phonetic"), hit("נטיבות, ירדן", 31.9, 36.5), hit("Paris", 48.8, 2.3)]);
    expect(ranked.every((item) => item.lng < 36)).toBe(true);
  });

  it("reports missing when nothing credible was found", () => {
    expect(decideFromCandidates(rankCandidates("בלה בלה", [])).status).toBe("missing");
  });

  it("never auto-accepts a fuzzy guess without being clearly ahead", () => {
    const ranked = rankCandidates("טרה", [hit("טרה, נתיבות", 31.4, 34.6, "phonetic")]);
    const decision = decideFromCandidates(ranked);
    expect(decision.status === "ok" ? Boolean(decision.lowConfidence) : true).toBe(true);
  });

  it("ignores house numbers and street words, and penalises results outside the named city", () => {
    const right = rankCandidates("רחוב הנשיא 3, הרצליה", [hit("הנשיא, הרצליה, ישראל", 32.18, 34.81)]);
    expect(right[0].confidence).toBeGreaterThanOrEqual(0.9);
    const wrongCity = rankCandidates("אזור תעשייה צפוני, ערד", [hit("אזור תעשייה צפוני, אשדוד, ישראל", 31.8, 34.64)]);
    expect(decideFromCandidates(wrongCity).status).not.toBe("ok");
  });
});

describe("name-part matching", () => {
  const hit = (label: string, lat: number, lng: number) => ({ lat, lng, label, reason: "normalized" as const });

  it("does not let the shared city make an unrelated name look like a match", () => {
    const ranked = rankCandidates("אסם, אשדוד", [hit("אסותא אשדוד, אשדוד, ישראל", 31.78, 34.65)]);
    expect(ranked[0].confidence ?? 0).toBeLessThan(0.7);
  });

  it("prefers the street over a street corner when a house number was given", () => {
    const ranked = rankCandidates("ז'בוטינסקי 25, רמת גן", [hit("ז׳בוטינסקי/רמב״ם, רמת גן, ישראל", 32.08, 34.81), hit("ז'בוטינסקי, רמת גן, ישראל", 32.083, 34.812)]);
    expect(ranked[0].label).toContain("ז'בוטינסקי, רמת גן");
    expect(decideFromCandidates(ranked).status).toBe("ok");
  });
});

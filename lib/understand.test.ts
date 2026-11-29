import { describe, expect, it } from "vitest";
import { classifyLine, expandAbbreviations, splitScripts } from "@/lib/hebrew-abbrev";
import { composeAddress, dominantCity, parseSheet } from "@/lib/understand";

const sheet = (stops: unknown[], extra: object = {}) => JSON.stringify({ sheet: { region: "השרון", cities: ["כפר סבא"] }, stops, ...extra });

describe("whole-sheet understanding", () => {
  it("keeps company, street and mixed lines apart and leaves phones and notes out of the address", () => {
    const parsed = parseSheet(
      sheet([
        { role: "stop", kind: "company_or_site", name: "מפעל אלפא בע\"מ", city: "", confidence: 0.9, raw: "מפעל אלפא" },
        { role: "stop", kind: "street_address", street: "הרצל", house_number: "10", city: "כפר סבא", confidence: 0.95, raw: "הרצל 10 כפר סבא" },
        { role: "stop", kind: "mixed", name: "סוללה", street: "ז'בוטינסקי", house_number: "5", city: "ראש העין", phone: "050-1234567", contact: "דני", note: "עד 10:00", raw: "x" },
      ]),
    );
    expect(parsed.stops.map((stop) => stop.understanding?.kind)).toEqual(["company_or_site", "street_address", "mixed"]);
    expect(parsed.stops[0].name).toBe("מפעל אלפא");
    expect(parsed.stops[1].address).toBe("הרצל 10, כפר סבא");
    expect(parsed.stops[2].address).toBe("ז'בוטינסקי 5, ראש העין");
    expect(parsed.stops[2].phone).toBe("050-1234567");
    expect(parsed.stops[2].note).toBe("עד 10:00");
    expect(parsed.stops[2].address).not.toContain("050");
    expect(parsed.meta).toMatchObject({ region: "השרון", cities: ["כפר סבא"] });
  });

  it("keeps the company and the industrial zone apart", () => {
    const parsed = parseSheet(sheet([{ kind: "company_or_site", name: 'אלביט מערכות - אזה"ת מת"ם', city: "חיפה" }]));
    expect(parsed.stops[0].understanding?.name).toBe("אלביט מערכות");
    expect(parsed.stops[0].understanding?.region).toBe('אזור תעשייה מת"ם');
  });

  it("trusts the fields over a wrong kind label", () => {
    const parsed = parseSheet(sheet([{ kind: "company_or_site", name: "", street: "הנשיא", house_number: "3", city: "הרצליה" }]));
    expect(parsed.stops[0].understanding?.kind).toBe("street_address");
    const named = parseSheet(sheet([{ kind: "street_address", name: "טרה", street: "", city: "נתיבות" }]));
    expect(named.stops[0].understanding?.kind).toBe("company_or_site");
    expect(named.stops[0].address).toBe("טרה, נתיבות");
  });

  it("reports start and end rows without turning them into stops", () => {
    const parsed = parseSheet(
      sheet([
        { role: "start", name: "המשרד", city: "כפר סבא" },
        { role: "stop", name: "טרה", city: "נתיבות" },
        { role: "end", name: "המחסן", city: "הוד השרון" },
      ]),
    );
    expect(parsed.stops).toHaveLength(1);
    expect(parsed.meta.start).toContain("כפר סבא");
    expect(parsed.meta.end).toContain("הוד השרון");
  });

  it("fills a missing city only when the sheet clearly agrees", () => {
    const u = (city: string, inferred = false) => ({ understanding: { kind: "street_address" as const, name: "", street: "א", houseNumber: "1", city, cityInferred: inferred, region: "", confidence: 1, raw: "" } });
    expect(dominantCity([u("כפר סבא"), u("כפר סבא"), u("")])).toBe("כפר סבא");
    expect(dominantCity([u("כפר סבא"), u("חיפה"), u("")])).toBe("");
    expect(dominantCity([u("כפר סבא", true), u("")])).toBe("");
  });

  it("composes searchable addresses by kind", () => {
    expect(composeAddress({ kind: "company_or_site", name: "טרה", street: "", houseNumber: "", city: "נתיבות" })).toBe("טרה, נתיבות");
    expect(composeAddress({ kind: "street_address", name: "", street: "הרצל", houseNumber: "10", city: "כפר סבא" })).toBe("הרצל 10, כפר סבא");
  });
});

describe("Hebrew abbreviations and offline classification", () => {
  it("expands sheet abbreviations and drops P.O. boxes and company suffixes", () => {
    expect(expandAbbreviations('אזה"ת ברקן, ת.ד. 123 בע"מ')).toBe("אזור תעשייה ברקן");
    expect(expandAbbreviations("רח' הרצל 5 ת\"א")).toBe("רחוב הרצל 5 תל אביב");
    expect(expandAbbreviations("ק. גת")).toBe("קריית גת");
    expect(expandAbbreviations("Tara Dairy Ltd, נתיבות")).toBe("Tara Dairy, נתיבות");
  });

  it("classifies lines without a model", () => {
    expect(classifyLine("הרצל 10, כפר סבא").kind).toBe("street_address");
    expect(classifyLine("מפעל פלסאון").kind).toBe("company_or_site");
    expect(classifyLine("Tara Dairy נתיבות").kind).toBe("company_or_site");
    expect(classifyLine("סוללה בע\"מ, הרצל 5, ראשון לציון").kind).toBe("mixed");
  });

  it("splits a mixed-script name", () => {
    expect(splitScripts("Tara טרה Dairy")).toEqual({ hebrew: "טרה", latin: "Tara Dairy" });
  });
});

describe("tolerant parsing", () => {
  it("accepts a Hebrew acronym with an unescaped quote inside a JSON string", () => {
    const raw = '{"sheet":{"region":"","cities":[]},"stops":[{"kind":"company_or_site","name":"אסם","region":"אזה"ת צפוני","city":"אשדוד"}]}';
    const parsed = parseSheet(raw);
    expect(parsed.stops[0].understanding?.city).toBe("אשדוד");
    expect(parsed.stops[0].understanding?.region).toBe('אזה"ת צפוני');
  });
});

describe("model output cleanup", () => {
  it("turns Arabic look-alike letters inside a Hebrew word back into Hebrew", () => {
    const parsed = parseSheet(sheet([{ kind: "company_or_site", name: "מפעל פל\u0633\u0627ون", city: "" }]));
    expect(parsed.stops[0].understanding?.name).toBe("מפעל פלסאון");
  });
});

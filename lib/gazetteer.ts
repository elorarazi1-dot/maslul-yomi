import { phraseSkeleton, similarity, tokenize } from "@/lib/text-match";

/**
 * A short list of well-known Israeli sites that free geocoders do not find by Hebrew name.
 * Coordinates were checked against OpenStreetMap. `approximate` entries are reported as a
 * low-confidence match so the review screen asks for a quick confirmation.
 */
export interface GazetteerPlace {
  aliases: string[];
  label: string;
  lat: number;
  lng: number;
  approximate?: string;
  alternatives?: { lat: number; lng: number; label: string }[];
}

/** Words that describe the kind of place but not which one. Ignored when matching. */
export const GENERIC_WORDS = new Set(["בסיס", "מחנה", "מפעל", "אתר", "מתחם"]);

export const GAZETTEER: GazetteerPlace[] = [
  {
    aliases: ["כור שורק", "כור גרעיני שורק", "המרכז למחקר גרעיני שורק", "מכון שורק", "ממג שורק"],
    label: "המרכז למחקר גרעיני שורק (כור שורק), יבנה",
    lat: 31.8973,
    lng: 34.7005,
  },
  {
    aliases: ["בית נבאלא", "בית נבלא", "בית נבאללה", "מחנה בן עמי", "בסיס בן עמי", "בן עמי"],
    label: "מחנה בן עמי (בית נבאלא), ליד שוהם ובית נחמיה",
    lat: 31.9794,
    lng: 34.9426,
    approximate: "הוצמד לבסיס מחנה בן עמי (בית נבאלא). אשרו שזה הבסיס שהתכוונתם אליו.",
    alternatives: [{ lat: 31.9758, lng: 34.9551, label: "מושב בית נחמיה" }],
  },
  {
    aliases: ["פארק נמלי ישראל", "פארק נמלי ישראל אשדוד", "נמלי ישראל פארק", "פארק נמלי ישראל פארק לוגיסטי"],
    label: "פארק נמלי ישראל, עורף נמל אשדוד",
    lat: 31.8414,
    lng: 34.6683,
    approximate: "זה פארק לוגיסטי גדול בצפון אשדוד. אם יש מפעל או מגרש מסוים, תקנו או סמנו על המפה.",
    alternatives: [{ lat: 31.8363, lng: 34.6663, label: "נמלי ישראל, נמל אשדוד" }],
  },
  {
    aliases: ["טרה נתיבות", "מחלבת טרה נתיבות", "טרה נעם", "טרה פארק נעם", "טרה פארק תעשיות נעם נתיבות"],
    label: "מחלבת טרה, פארק תעשיות נ.ע.מ, נתיבות",
    lat: 31.4129,
    lng: 34.6155,
    approximate: "המיקום הוא מרכז פארק התעשייה נ.ע.מ בנתיבות, שם נמצאת מחלבת טרה. אשרו או סמנו מדויק על המפה.",
  },
];

interface Prepared {
  place: GazetteerPlace;
  keys: string[];
}

const PREPARED: Prepared[] = GAZETTEER.map((place) => ({
  place,
  keys: place.aliases.map((alias) => key(tokenize(alias))),
}));

function key(tokens: string[]): string {
  return phraseSkeleton(tokens.filter((token) => !GENERIC_WORDS.has(token)));
}

export interface GazetteerHit {
  place: GazetteerPlace;
  exact: boolean;
  score: number;
}

/** Match a whole phrase (typos allowed) against the gazetteer. */
export function matchGazetteer(tokens: string[]): GazetteerHit | null {
  const own = key(tokens);
  if (!own) return null;
  let best: { place: GazetteerPlace; score: number } | null = null;
  for (const item of PREPARED) {
    for (const alias of item.keys) {
      const score = alias === own ? 1 : similarity(alias, own);
      if (score >= 0.78 && (!best || score > best.score)) best = { place: item.place, score };
    }
  }
  return best ? { place: best.place, exact: best.score === 1, score: best.score } : null;
}

export function lookupGazetteer(text: string): GazetteerHit | null {
  return matchGazetteer(tokenize(text));
}

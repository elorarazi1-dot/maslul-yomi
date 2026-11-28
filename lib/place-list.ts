import { allSettlementNames } from "@/lib/cities";
import { GENERIC_WORDS, matchGazetteer } from "@/lib/gazetteer";
import { phraseSkeleton, similarity, tokenize } from "@/lib/text-match";
import type { StopDraft } from "@/lib/types";

/**
 * Plain list of places and addresses -> stops. No names, phones, notes or times.
 * One item per line, comma, semicolon or numbered entry. A single run-on line of place
 * names is split with a small lexicon (gazetteer, settlements, place keywords).
 */

/** Words that open a new place name. */
const START_WORDS = new Set([
  "כור", "פארק", "מפעל", "מפעלי", "קיבוץ", "מושב", "מחלבת", "מחנה", "בסיס", "צומת", "נמל", "תחנת",
  "קניון", "מכון", "חוות", "אוניברסיטת", "מכללת", "מרכז", "אזור", "בית", "כפר", "תל", "רמת", "נווה",
  "גבעת", "קרית", "קריית", "עין", "אור", "בני", "מגדל", "הר", "נחל", "גן", "קבוצת", "שער",
]);
/** Company names; a town right after one is its location ("טרה נתיבות"). */
const BRANDS = new Set(["טרה", "תנובה", "שטראוס", "אסם", "אוסם", "אלביט", "רפאל", "כיל", "פז", "בזן", "זוגלובק", "מכתשים", "טבע", "סונול", "דלק"]);
/** Start words that are followed by exactly one more word (בית חלקיה, כפר סבא...). */
const PREFIX_ONE_WORD = new Set(["בית", "כפר", "תל", "רמת", "נווה", "גבעת", "קרית", "קריית", "עין", "אור", "בני", "מגדל", "הר", "נחל", "גן", "קבוצת", "שער"]);
const NOT_A_PLACE = /^(בית\s+(קפה|ספר|חולים|מרקחת|כנסת))/;

const SETTLEMENT_TOKENS = allSettlementNames().map((name) => ({
  name,
  tokens: tokenize(name),
  key: phraseSkeleton(name),
}));

function settlementMatch(tokens: string[], start: number): { length: number; name: string; exact: boolean } | null {
  for (let length = Math.min(3, tokens.length - start); length >= 1; length -= 1) {
    const window = tokens.slice(start, start + length);
    const own = phraseSkeleton(window);
    if (!own) continue;
    for (const item of SETTLEMENT_TOKENS) {
      if (item.tokens.length !== length) continue;
      if (item.key === own) return { length, name: item.name, exact: window.join(" ") === item.name };
      if ((length >= 2 || own.length >= 4) && similarity(item.key, own) >= 0.78) {
        return { length, name: item.name, exact: false };
      }
    }
  }
  return null;
}

function settlementAt(tokens: string[], start: number): number {
  return settlementMatch(tokens, start)?.length ?? 0;
}

/** Fix a misspelled town inside a place query ("טרה נטיבות" -> "טרה נתיבות"). */
export function spellFix(text: string): string {
  const tokens = tokenize(text);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const match = settlementMatch(tokens, i);
    if (match && !match.exact && match.length >= 1 && !START_WORDS.has(tokens[i])) {
      out.push(match.name);
      i += match.length;
    } else {
      out.push(tokens[i]);
      i += 1;
    }
  }
  return out.join(" ");
}

export function isPlaceLike(text: string): boolean {
  const tokens = tokenize(text);
  if (tokens.length === 0) return false;
  if (matchGazetteer(tokens)) return true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (START_WORDS.has(tokens[i]) || BRANDS.has(tokens[i])) return true;
    if (settlementAt(tokens, i) > 0) return true;
  }
  return false;
}

/** Split one run-on line of place names into chunks. */
export function splitRunOn(line: string): string[] {
  const tokens = tokenize(line);
  const chunks: string[][] = [];
  let needsLocation = false;
  let i = 0;
  while (i < tokens.length) {
    // 1. Known sites (typos allowed), longest window first.
    let hit = 0;
    let bestScore = 0;
    for (let length = Math.min(5, tokens.length - i); length >= 1; length -= 1) {
      let end = i + length;
      const window = tokens.slice(i, end);
      if (window.every((token) => GENERIC_WORDS.has(token))) continue;
      const found = matchGazetteer(window);
      if (found && found.score > bestScore) {
        bestScore = found.score;
        while (end < tokens.length && GENERIC_WORDS.has(tokens[end])) end += 1;
        hit = end - i;
      }
    }
    if (hit > 0) {
      chunks.push(tokens.slice(i, i + hit));
      needsLocation = false;
      i += hit;
      continue;
    }

    const word = tokens[i];
    const current = chunks[chunks.length - 1];

    // 2. Settlement names. They finish a brand/keyword chunk ("טרה נתיבות") or stand alone.
    const settle = settlementAt(tokens, i);
    if (settle > 0 && !(PREFIX_ONE_WORD.has(word) && settle === 1)) {
      if (current && needsLocation) current.push(...tokens.slice(i, i + settle));
      else chunks.push(tokens.slice(i, i + settle));
      needsLocation = false;
      i += settle;
      continue;
    }

    // 3. A lone generic word ("בסיס") before another place word belongs to the previous chunk.
    const next = tokens[i + 1];
    if (GENERIC_WORDS.has(word) && current && (next == null || START_WORDS.has(next) || BRANDS.has(next) || settlementAt(tokens, i + 1) > 0)) {
      current.push(word);
      i += 1;
      continue;
    }

    // 4. Words that open a new place.
    if (BRANDS.has(word) || (START_WORDS.has(word) && !NOT_A_PLACE.test(tokens.slice(i, i + 2).join(" ")))) {
      const take = PREFIX_ONE_WORD.has(word) && next ? 2 : 1;
      chunks.push(tokens.slice(i, i + take));
      needsLocation = !PREFIX_ONE_WORD.has(word);
      i += take;
      continue;
    }

    // 5. Anything else continues the current place.
    if (current) current.push(word);
    else chunks.push([word]);
    i += 1;
  }
  return chunks.map((chunk) => chunk.join(" "));
}

function looksLikeSheet(text: string): boolean {
  if (/(?:^|\D)0\d{1,2}[-\s]?\d{7}(?:\D|$)/.test(text)) return true;
  if (/\d{1,2}:\d{2}/.test(text)) return true;
  if (/איש\s*קשר|טלפון/.test(text)) return true;
  return /\s[—–]\s/.test(text);
}

function cleanItem(item: string): string {
  return item
    .replace(/^\s*\d{1,2}\s*[\.\)\-–]\s+/, "")
    .replace(/^[\s,،;:\-–—•*]+|[\s,،;:\-–—•*]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Returns null when the text looks like a full sheet (names, phones, notes), so the sheet parser runs instead. */
export function parsePlaceList(text: string): StopDraft[] | null {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\u00a0/g, " ").trim();
  if (!normalized || looksLikeSheet(normalized)) return null;

  const items: string[] = [];
  for (const rawLine of normalized.split("\n")) {
    const line = cleanItem(rawLine);
    if (!line) continue;
    const semi = line.split(/\s*;\s*/).filter(Boolean);
    for (const part of semi) {
      const commas = part.split(/\s*[,،]\s*/).filter(Boolean);
      if (commas.length > 1 && commas.every((piece) => isPlaceLike(piece) && !/\d/.test(piece))) {
        items.push(...commas);
      } else {
        items.push(part);
      }
    }
  }

  let list = items.map(cleanItem).filter(Boolean);
  if (list.length === 1 && !/\d/.test(list[0]) && !/(רחוב|רח['׳]|שדרות|שד['׳]|דרך|סמטה|כיכר)/.test(list[0])) {
    const chunks = splitRunOn(list[0]);
    if (chunks.length > 1) list = chunks;
  }
  if (list.length === 0) return null;

  return list.map((address, index) => ({
    id: `parsed-${index + 1}`,
    name: "",
    address,
    note: "",
    when: "",
    contact: "",
    phone: "",
  }));
}

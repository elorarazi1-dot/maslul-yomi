/**
 * Typo-tolerant Hebrew matching. Words are reduced to a "skeleton" (no vowel letters,
 * no doubled letters, no quotes) so spellings like נבאללה / נבאלא / נאבבללה compare close.
 */

const FINALS: Record<string, string> = { ך: "כ", ם: "מ", ן: "נ", ף: "פ", ץ: "צ" };

export function skeleton(word: string): string {
  const base = word
    .replace(/[\u0591-\u05C7]/g, "")
    .replace(/["'׳״`’‘“”\-–.]/g, "")
    .toLowerCase()
    .replace(/[ךםןףץ]/g, (ch) => FINALS[ch] ?? ch);
  const noVowels = base.replace(/[וי]/g, "");
  const core = noVowels.length >= 2 ? noVowels : base;
  return core.replace(/(.)\1+/g, "$1").replace(/ה$/, "א").replace(/ת$/, "ה");
}

export function tokenize(text: string): string[] {
  return text
    .replace(/[,;،|\/()]/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

export function phraseSkeleton(text: string | string[]): string {
  const tokens = Array.isArray(text) ? text : tokenize(text);
  return tokens.map(skeleton).filter(Boolean).join(" ");
}

/** Damerau-Levenshtein (adjacent swaps count as one edit). */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = Array<number>(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[rows - 1][cols - 1];
}

/** 1 = identical skeletons, 0 = unrelated. Short strings must match exactly. */
export function similarity(a: string, b: string): number {
  const x = phraseSkeleton(a);
  const y = phraseSkeleton(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const longest = Math.max(x.length, y.length);
  if (Math.min(x.length, y.length) < 4) return 0;
  const distance = editDistance(x, y);
  return Math.max(0, 1 - distance / longest);
}

export function isFuzzyMatch(a: string, b: string, minSimilarity = 0.78): boolean {
  return similarity(a, b) >= minSimilarity;
}

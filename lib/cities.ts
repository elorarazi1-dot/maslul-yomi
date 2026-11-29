/** Longer names first so "פתח תקווה" wins over shorter fragments. */
export const ISRAELI_CITIES = [
  "מודיעין-מכבים-רעות",
  "מודיעין מכבים רעות",
  "תל אביב-יפו",
  "הרצליה פיתוח",
  "קרית מוצקין",
  "קריית מוצקין",
  "קרית ביאליק",
  "קריית ביאליק",
  "קרית שמונה",
  "קריית שמונה",
  "ראשון לציון",
  "פתח תקווה",
  "פתח-תקווה",
  "גבעת שמואל",
  "אור יהודה",
  "הוד השרון",
  "רמת השרון",
  "כפר סבא",
  "כפר יונה",
  "ראש העין",
  "בני ברק",
  "נס ציונה",
  "באר שבע",
  "תל אביב",
  "רמת גן",
  "גבעתיים",
  "קרית אונו",
  "קריית אונו",
  "קרית גת",
  "קריית גת",
  "קרית אתא",
  "קריית אתא",
  "קרית ים",
  "קריית ים",
  "רעננה",
  "הרצליה",
  "נתניה",
  "ירושלים",
  "אשקלון",
  "רחובות",
  "חדרה",
  "חיפה",
  "חולון",
  "בת ים",
  "אשדוד",
  "מודיעין",
  "רמלה",
  "יהוד",
  "לוד",
  "אילת",
  "טבריה",
  "עפולה",
  "נצרת",
].sort((a, b) => b.length - a.length);

export function cityOf(address: string): string {
  const haystack = address.replace(/[-–]/g, " ");
  for (const city of ISRAELI_CITIES) {
    if (haystack.includes(city)) return city;
  }
  return "";
}

export function containsCity(text: string): boolean {
  return cityOf(text) !== "";
}

/** Extra towns, moshavim and kibbutzim, used to split a typed list of places. */
export const MORE_SETTLEMENTS = [
  "בית חלקיה", "בית נחמיה", "בית דגן", "בית שמש", "בית שאן", "בית אריה", "בית שמאי", "בית עזרא",
  "בית גמליאל", "בית עובד", "בית חנן", "בית הלוי", "בית יצחק", "בית הגדי",
  "נתיבות", "נוף הגליל", "שדרות", "אופקים", "דימונה", "ערד", "מצפה רמון", "ירוחם", "קרית מלאכי", "קריית מלאכי",
  "יבנה", "גן יבנה", "גדרה", "מזכרת בתיה", "קדימה", "צורן", "שוהם", "אלעד", "טירת כרמל", "נשר",
  "עכו", "נהריה", "כרמיאל", "צפת", "מגדל העמק", "יקנעם", "זכרון יעקב", "בנימינה", "פרדס חנה",
  "אור עקיבא", "קיסריה", "טירה", "טייבה", "קלנסווה", "כפר קאסם", "באקה אל גרבייה", "אום אל פחם",
  "מבשרת ציון", "מעלה אדומים", "אריאל", "מודיעין עילית", "מבשרת", "תל נוף", "תל השומר", "נחשונים",
  "כפר ורבורג", "כפר חב\"ד", "כפר מנחם", "כפר אחים", "כפר בילו", "כפר ביל\"ו", "כפר הנגיד", "כפר טרומן",
  "גן שורק", "נחלת יהודה", "שדה עוזיהו", "באר טוביה", "קבוצת יבנה", "ניצן", "משמר השבעה", "גני תקווה",
  "אזור", "סביון", "כוכב יאיר", "עמק חפר", "נתניה", "אשכול", "שער הנגב", "להבים", "עומר", "רהט",
  "תל אביב", "יפו", "בת חפר", "אבן יהודה", "קדרון", "ביל\"ו", "חצור", "גן שמואל", "עין שמר",
  "מעיין צבי", "חדרה", "עתלית", "עין חרוד", "כפר תבור", "מגדל", "עפולה", "יוקנעם",
];

const SETTLEMENT_SET = new Set(
  [...ISRAELI_CITIES, ...MORE_SETTLEMENTS].map((name) => name.replace(/[-–]/g, " ")),
);

export function isSettlementName(phrase: string): boolean {
  return SETTLEMENT_SET.has(phrase.replace(/[-–]/g, " ").trim());
}

export function allSettlementNames(): string[] {
  return [...SETTLEMENT_SET];
}

/** The longest town, moshav or kibbutz name that appears as whole words in the text, or "". */
export function namedSettlement(text: string): string {
  const padded = ` ${text.replace(/[-–,.()״"׳']/g, " ").replace(/\s+/g, " ")} `;
  let best = "";
  for (const name of SETTLEMENT_SET) {
    if (name.length < 3 || name.length <= best.length) continue;
    if (padded.includes(` ${name} `)) best = name;
  }
  return best || cityOf(text);
}

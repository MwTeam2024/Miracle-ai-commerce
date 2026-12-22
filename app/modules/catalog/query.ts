// Turns a shopper's message (English, Hindi words in Latin script, Hinglish) into search filters.
// Ported from universal-agent/core/shop-core.js and extended with minimum price, colours and sizes.
// Pure functions: no database, no model. A model (agent/llm) may add keywords, never prices or ids.

const STOP = new Set(
  (
    "i me my we a an the for of to and or in on with want need show find get buy give please plz pls " +
    "some any good best nice cheap cheapest new under below upto up within less than max maximum budget " +
    "price prices cost rs inr rupee rupees rupaye rupay rupye only around about is are am it this that " +
    "above over more min minimum least between from starting " +
    "mujhe muje mjhe hame hume humko chahiye chaiye chahie dikhao dikha dikhado dikhaiye do de dena dedo batao " +
    "bata koi kuch ek ke ka ki ko se me mein mai main andar tak kam niche neeche upar uper zyada jyada " +
    "wala wali wale acha achha accha sasta sasti saste hai h hain kya krna karna lena lelo order kar kr bhi " +
    "aur ya yaar bhai hi hello hey hii namaste ji sir madam can you size colour color rang liye lie product " +
    "products item items cheez cheeze saman samaan hazar hazaar hajar thousand dollar dollars usd " +
    "store shop shops buy kharidna kharidni"
  ).split(/\s+/),
);

// Common Hindi product words → English, so search works even when no model is running.
export const HINDI_WORDS: Record<string, string> = {
  joota: "shoes", joote: "shoes", juta: "shoes", jute: "shoes", jooti: "shoes", jutti: "shoes",
  chappal: "sandal", chappals: "sandal", ghadi: "watch", ghari: "watch", kameez: "shirt", kamiz: "shirt",
  patloon: "trousers", thaila: "bag", jhola: "bag", batua: "wallet", chashma: "sunglasses", topi: "cap",
  sadi: "saree", sari: "saree", angoothi: "ring", anguthi: "ring", payal: "anklet", jhumka: "earrings",
  jhumke: "earrings", haar: "necklace", chudi: "bangles", choodi: "bangles", chudiyan: "bangles",
  chadar: "bedsheet", takiya: "pillow", khilona: "toy", khilone: "toys", kitab: "book", kitaab: "book",
  kapde: "clothes", kapda: "cloth", bistar: "bed", parda: "curtain", purse: "purse", jacket: "jacket",
};

// Colour words (English and Hindi) → English colour name used in product options and titles.
export const COLOURS: Record<string, string> = {
  red: "red", lal: "red", laal: "red", black: "black", kala: "black", kaala: "black", kali: "black",
  white: "white", safed: "white", sufed: "white", blue: "blue", neela: "blue", nila: "blue", neeli: "blue",
  green: "green", hara: "green", hari: "green", yellow: "yellow", peela: "yellow", pila: "yellow", peeli: "yellow",
  pink: "pink", gulabi: "pink", brown: "brown", bhura: "brown", orange: "orange", narangi: "orange",
  purple: "purple", baingani: "purple", jamuni: "purple", grey: "grey", gray: "grey", sleti: "grey",
  gold: "gold", golden: "gold", sunehra: "gold", silver: "silver", chandi: "silver", navy: "navy",
  maroon: "maroon", beige: "beige", cream: "cream", olive: "olive",
};

const LETTER_SIZES = new Set(["xxs", "xs", "s", "m", "l", "xl", "xxl", "xxxl", "2xl", "3xl", "4xl"]);

export type ShopperQuery = {
  keywords: string[];
  minPrice: number | null;
  maxPrice: number | null;
  colours: string[];
  sizes: string[];
};

const toNumber = (s: string) => Number(String(s).replace(/,/g, ""));

/** Table lookup that ignores Object.prototype keys ("constructor" is a word a shopper can type). */
const lookup = <T>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

export function cleanText(message: string): string {
  return String(message || "")
    .toLowerCase()
    .replace(/₹/g, " rs ")
    .replace(/\$/g, " usd ")
    // "2k", "1.5k" -> 2000, 1500 ; "2 hazar" -> 2000
    .replace(/(\d+(?:\.\d+)?)\s*k\b/g, (_, n) => String(Math.round(Number(n) * 1000)))
    .replace(/(\d+(?:\.\d+)?)\s*(?:hazar|hazaar|hajar|thousand)\b/g, (_, n) => String(Math.round(Number(n) * 1000)));
}

function firstMatch(text: string, patterns: RegExp[]): number | null {
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const n = toNumber(m[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

const CUR = "(?:rs\\.?|inr|rupees?|rupaye|rupay|usd|dollars?)?";

export function parseShopperQuery(message: string): ShopperQuery {
  let text = cleanText(message);

  let minPrice: number | null = null;
  let maxPrice: number | null = null;

  // "between 500 and 1000", "500 se 1000 tak", "500-1000"
  const range = text.match(new RegExp(`(?:between\\s+)?${CUR}\\s*(\\d[\\d,]*)\\s*(?:and|to|se|-|–)\\s*${CUR}\\s*(\\d[\\d,]*)\\s*(?:tak|ke\\s+beech|ke\\s+bich)?`));
  // A range needs a price marker or prices of at least 50, so "iphone 15 to 16" is not read as a budget.
  const isPriceRange =
    range &&
    toNumber(range[2]) > toNumber(range[1]) &&
    (/between|tak|beech|bich|rs|inr|usd|rupee|rupay|dollar/.test(range[0]) || toNumber(range[1]) >= 50);
  if (range && isPriceRange) {
    minPrice = toNumber(range[1]);
    maxPrice = toNumber(range[2]);
    text = text.replace(range[0], " ");
  } else {
    maxPrice = firstMatch(text, [
      // "2000 ke andar", "2000 tak", "2000 se kam", "2000 rs under"
      new RegExp(`(\\d[\\d,]*)\\s*${CUR}\\s*(?:ke\\s+andar|ke\\s+under|ke\\s+niche|ke\\s+neeche|tak|se\\s+kam|under|below|max|or\\s+less)`),
      // "under 2000", "below rs 500", "budget 1500"
      new RegExp(`(?:under|below|upto|up\\s+to|within|less\\s+than|max(?:imum)?|budget)\\s*${CUR}\\s*(\\d[\\d,]*)`),
    ]);
    minPrice = firstMatch(text, [
      new RegExp(`(?:above|over|more\\s+than|min(?:imum)?|at\\s+least|starting(?:\\s+from)?)\\s*${CUR}\\s*(\\d[\\d,]*)`),
      new RegExp(`(\\d[\\d,]*)\\s*${CUR}\\s*(?:se\\s+upar|se\\s+uper|se\\s+zyada|se\\s+jyada|or\\s+more|plus|\\+)`),
    ]);
    if (maxPrice === null && minPrice === null) {
      // A bare "rs 999" means about that much: treat it as a budget.
      maxPrice = firstMatch(text, [/(?:rs\.?|inr|usd)\s*(\d[\d,]*)/]);
    }
  }

  const colours: string[] = [];
  const sizes: string[] = [];
  const keywords: string[] = [];
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = words[i - 1];
    const colour = lookup(COLOURS, w);
    if (colour) {
      if (!colours.includes(colour)) colours.push(colour);
      continue;
    }
    // "size m", "size 9", "uk 8", "xl"
    if ((prev === "size" || prev === "uk" || prev === "us" || prev === "eu") && /^[a-z0-9]{1,4}$/.test(w)) {
      if (!sizes.includes(w)) sizes.push(w);
      continue;
    }
    if (LETTER_SIZES.has(w) && w.length >= 2) {
      if (!sizes.includes(w)) sizes.push(w);
      continue;
    }
    if (w.length < 2 || STOP.has(w) || /^\d+$/.test(w)) continue;
    const word = lookup(HINDI_WORDS, w) ?? w;
    if (!keywords.includes(word)) keywords.push(word);
    if (keywords.length >= 6) break;
  }
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) [minPrice, maxPrice] = [maxPrice, minPrice];
  return { keywords, minPrice, maxPrice, colours, sizes };
}

/** "shoes" → "shoe", "watches" → "watch": used for LIKE matching so singular and plural both match. */
export function stem(word: string): string {
  if (word.length > 4 && /(ches|shes|sses|xes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** True when the message is written in Hinglish (several Hindi function words). */
export function looksHinglish(message: string): boolean {
  const hits = cleanText(message)
    .split(/[^a-z]+/)
    .filter((w) => /^(mujhe|chahiye|dikhao|hai|kya|ka|ki|ke|ko|se|mein|tak|wala|wali|kitne|kitna|karo|kar|do|batao|nahi|haan|acha|accha)$/.test(w));
  return hits.length >= 2;
}

// ---------------------------------------------------------------- simple intents for the guided agent

const ORDINALS: Record<string, number> = {
  pehla: 1, pahla: 1, pehle: 1, first: 1, "1st": 1,
  doosra: 2, dusra: 2, dusre: 2, doosre: 2, second: 2, "2nd": 2,
  teesra: 3, tisra: 3, third: 3, "3rd": 3,
  chautha: 4, chotha: 4, fourth: 4, "4th": 4,
  panchva: 5, fifth: 5, "5th": 5,
};

export type Intent =
  | { type: "none" }
  | { type: "greet" }
  | { type: "help" }
  | { type: "pick"; index: number; qty: number }
  | { type: "cart" }
  | { type: "checkout" }
  | { type: "policies" }
  | { type: "track"; orderName: string | null }
  | { type: "compare" }
  | { type: "search" };

export function detectIntent(message: string): Intent {
  const t = String(message || "").trim().toLowerCase().replace(/[!?.।]+$/g, "").trim();
  if (!t) return { type: "none" };
  let m = t.match(/^#?(\d{1,2})(?:\s*(?:x|×|\*|qty|pcs?|pieces?|nos?)\s*(\d{1,2})|\s+(\d{1,2})\s*(?:pcs?|pieces?|nos?))?$/);
  if (m) return { type: "pick", index: Number(m[1]), qty: Number(m[2] || m[3] || 1) };
  m = t.match(/^(?:add\s+)?([a-z0-9]+)(?:\s+(?:wala|wali|wale|one))?(?:\s*(?:x|×)\s*(\d{1,2}))?(?:\s+(?:add|add karo|to cart|cart me daalo))?$/);
  const ordinal = m ? lookup(ORDINALS, m[1]) : undefined;
  if (m && ordinal) return { type: "pick", index: ordinal, qty: Number(m[2] || 1) };
  if (/^(hi+|hello|hey|helo|namaste|namaskar|good (morning|evening|afternoon))( there| ji)?$/.test(t)) return { type: "greet" };
  if (/^(help|madad|kaise|how does this work|what can you do)\b/.test(t)) return { type: "help" };
  if (/^((show|view|see|open|my|mera|meri)\s+)?(cart|basket)(\s+(dikhao|dikha|batao|kholo|me kya hai|mein kya hai|please))?$/.test(t)) {
    return { type: "cart" };
  }
  if (/^(checkout|check out|go to checkout|place (the )?order|buy now|pay|payment|order (karo|kar do|kardo|place karo|confirm)|checkout karo|payment karo)$/.test(t)) {
    return { type: "checkout" };
  }
  if (/\b(return|refund|exchange|shipping|delivery) (policy|policies)\b|\bpolicy\b|\bwapas\b|\bwapsi\b/.test(t)) return { type: "policies" };
  m = t.match(/\b(?:track|where is|status of|kahan hai|kaha hai|status)\b.*?(#?\d{3,})?$/);
  if (m && /\b(order|parcel|package|delivery)\b/.test(t)) return { type: "track", orderName: m[1] ? `#${m[1].replace("#", "")}` : null };
  if (/^(compare|difference|farak|fark|antar)\b/.test(t)) return { type: "compare" };
  return { type: "search" };
}

// Which AI tool an order came from.
//  - AGENTIC_CHECKOUT: the order was placed inside an AI app through Shopify's agentic storefronts; the Admin API
//    names the app that created the order (Order.app.name). Shopify does not document these names, so we match
//    words ("ChatGPT", "OpenAI", "Copilot", "Gemini", "Perplexity", "Meta AI").
//  - REFERRAL: the buyer came from an AI app to the online store and paid there: the referrer of a visit
//    (Order.customerJourneySummary, or referring_site in the webhook) is the AI app, or utm_source names it
//    (ChatGPT adds utm_source=chatgpt.com to links).
// Google AI Mode sends buyers from google.com like normal search, so those visits cannot be told apart.

export const AI_SOURCES = {
  chatgpt: "ChatGPT",
  copilot: "Microsoft Copilot",
  gemini: "Google Gemini",
  perplexity: "Perplexity",
  claude: "Claude",
  meta: "Meta AI",
  grok: "Grok",
  deepseek: "DeepSeek",
  mistral: "Mistral Le Chat",
  you: "You.com",
} as const;

export type AiSource = keyof typeof AI_SOURCES;
export type AiVia = "AGENTIC_CHECKOUT" | "REFERRAL";

const HOSTS: [RegExp, AiSource][] = [
  [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$/, "chatgpt"],
  [/(^|\.)perplexity\.ai$/, "perplexity"],
  [/^(gemini|bard)\.google\.com$/, "gemini"],
  [/(^|\.)copilot\.microsoft\.com$|^copilot\.cloud\.microsoft$|(^|\.)copilot\.com$/, "copilot"],
  [/(^|\.)claude\.ai$/, "claude"],
  [/(^|\.)meta\.ai$/, "meta"],
  [/(^|\.)grok\.com$/, "grok"],
  [/(^|\.)deepseek\.com$/, "deepseek"],
  [/^chat\.mistral\.ai$/, "mistral"],
  [/(^|\.)you\.com$/, "you"],
];

/** Host of a URL or bare host name, lower case; null if it is neither. */
export function hostOf(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function sourceFromHost(value: string | null | undefined): AiSource | null {
  const host = hostOf(value);
  if (!host) return null;
  for (const [re, key] of HOSTS) if (re.test(host)) return key;
  return null;
}

/** utm_source values AI apps use ("chatgpt.com", "perplexity", "copilot.com"...). */
export function sourceFromUtm(value: string | null | undefined): AiSource | null {
  const v = (value ?? "").trim().toLowerCase();
  if (!v) return null;
  const byHost = sourceFromHost(v);
  if (byHost) return byHost;
  if (/^(chatgpt|openai)\b/.test(v)) return "chatgpt";
  if (/^perplexity\b/.test(v)) return "perplexity";
  if (/^copilot\b/.test(v)) return "copilot";
  if (/^(gemini|bard)\b/.test(v)) return "gemini";
  if (/^claude\b/.test(v)) return "claude";
  if (/^meta[._-]?ai\b/.test(v)) return "meta";
  if (/^grok\b/.test(v)) return "grok";
  if (/^deepseek\b/.test(v)) return "deepseek";
  return null;
}

/** utm_source from a landing page path or URL ("/products/x?utm_source=chatgpt.com"). */
export function utmSourceOf(landing: string | null | undefined): string | null {
  const v = (landing ?? "").trim();
  if (!v) return null;
  try {
    return new URL(v, "https://store.invalid").searchParams.get("utm_source");
  } catch {
    return null;
  }
}

/** The app that created the order (agentic checkout). */
export function sourceFromAppName(name: string | null | undefined): AiSource | null {
  const v = (name ?? "").toLowerCase();
  if (!v) return null;
  if (/chatgpt|openai/.test(v)) return "chatgpt";
  if (/copilot/.test(v)) return "copilot";
  if (/gemini|ai mode/.test(v)) return "gemini";
  if (/perplexity/.test(v)) return "perplexity";
  if (/\bmeta ai\b|\bmuse\b/.test(v)) return "meta";
  if (/\bclaude\b|anthropic/.test(v)) return "claude";
  return null;
}

export type Visit = { referrerUrl?: string | null; landingPage?: string | null; utmSource?: string | null; source?: string | null };

export type AttributionInput = {
  appName?: string | null;
  /** referring_site / landing_site from the webhook, or the journey's visits (first visit first). */
  visits?: Visit[];
};

export type Attribution = { source: AiSource; via: AiVia };

export function classifyOrder(input: AttributionInput): Attribution | null {
  const byApp = sourceFromAppName(input.appName);
  if (byApp) return { source: byApp, via: "AGENTIC_CHECKOUT" };
  for (const v of input.visits ?? []) {
    const s =
      sourceFromHost(v.referrerUrl) ??
      sourceFromUtm(v.utmSource) ??
      sourceFromUtm(utmSourceOf(v.landingPage)) ??
      // Shopify's own source label for the visit ("chatgpt.com", "Perplexity"...)
      sourceFromUtm(v.source);
    if (s) return { source: s, via: "REFERRAL" };
  }
  return null;
}

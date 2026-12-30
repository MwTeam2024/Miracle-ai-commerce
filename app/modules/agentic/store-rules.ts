// Store-level requirements of Shopify's agentic storefronts, and what that means for each AI channel.
//
// From help.shopify.com (read 2026-12-28): shopify-catalog/requirements (Starter plan or higher, not in private
// mode, not a development store, account in good standing) and agentic-storefronts (Terms of service, Privacy policy
// and Return and refund policy filled in; Agentic Storefronts Supplemental Terms accepted; each channel has its own
// countries). What the Admin API cannot tell us (terms accepted, account standing, the channel switched on) is shown
// as "check in Shopify" with a link to Sales channels → Agentic.

export type StoreFacts = {
  shopDomain: string;
  isDevStore: boolean;
  plan: string | null;
  /** null: not checked yet */
  passwordProtected: boolean | null;
  /** Shopify policy types we read (TERMS_OF_SERVICE, PRIVACY_POLICY, REFUND_POLICY...); null: not read yet */
  policyTypes: string[] | null;
  /** Countries the store ships to (ISO codes); null: unknown */
  shipsTo: string[] | null;
};

export type CheckState = "ok" | "fail" | "unknown" | "manual";

export type StoreCheck = { id: string; state: CheckState; title: string; detail: string; url?: string };

export type ChannelState = "ready" | "store_blocked" | "country" | "unknown";

export type AgenticChannel = {
  key: "chatgpt" | "copilot" | "google" | "meta";
  name: string;
  /** Buyer countries the store must sell to (at least one); null: Shopify lists none we can check. */
  countries: string[] | null;
  checkout: string;
  extra?: string;
};

export const AGENTIC_CHANNELS: AgenticChannel[] = [
  {
    key: "chatgpt",
    name: "ChatGPT",
    countries: ["US"],
    checkout: "Buyers pay inside ChatGPT (agentic checkout) or on your store's checkout in ChatGPT's browser.",
  },
  {
    key: "copilot",
    name: "Microsoft Copilot",
    countries: ["US"],
    checkout: "Buyers pay inside Copilot (“Pay now”).",
  },
  {
    key: "google",
    name: "Google AI Mode and Gemini",
    countries: ["US", "CA", "AU"],
    checkout: "Buyers pay inside AI Mode or Gemini (“Pay now”); otherwise they go to your store.",
    extra: "Needs a Google Merchant Center account linked in Sales channels → Agentic (products come through the Google & YouTube channel).",
  },
  {
    key: "meta",
    name: "Meta",
    countries: null,
    checkout: "Buyers pay on Meta, or on your checkout in Meta's browser.",
    extra: "Available in the countries where Meta's shopping (Muse) runs; Shopify shows whether your store qualifies.",
  },
];

const COUNTRY_NAMES: Record<string, string> = { US: "United States", CA: "Canada", AU: "Australia" };
const countryList = (codes: string[]) => codes.map((c) => COUNTRY_NAMES[c] ?? c).join(", ");

export const REQUIRED_POLICIES: { type: string; name: string }[] = [
  { type: "TERMS_OF_SERVICE", name: "Terms of service" },
  { type: "PRIVACY_POLICY", name: "Privacy policy" },
  { type: "REFUND_POLICY", name: "Return and refund policy" },
];

const INELIGIBLE_PLAN = /pause|frozen|cancel|dormant|closed|fraudulent/i;

export function agenticAdminUrl(shopDomain: string) {
  return `https://admin.shopify.com/store/${shopDomain.replace(/\.myshopify\.com$/i, "")}/apps/agentic`;
}

export function adminUrl(shopDomain: string, path: string) {
  return `https://admin.shopify.com/store/${shopDomain.replace(/\.myshopify\.com$/i, "")}/${path.replace(/^\//, "")}`;
}

export function checkStore(f: StoreFacts): { checks: StoreCheck[]; storeOk: boolean | null; channels: (AgenticChannel & { state: ChannelState; reason: string })[] } {
  const checks: StoreCheck[] = [];

  // Plan and development stores
  if (f.isDevStore) {
    checks.push({
      id: "plan",
      state: "fail",
      title: "Development store",
      detail: "Shopify leaves development stores out of AI channels. A live store on the Starter plan or higher is needed.",
    });
  } else if (f.plan && INELIGIBLE_PLAN.test(f.plan)) {
    checks.push({ id: "plan", state: "fail", title: `Plan: ${f.plan}`, detail: "The store must be on an active Starter plan or higher.", url: adminUrl(f.shopDomain, "settings/plan") });
  } else {
    checks.push({ id: "plan", state: f.plan ? "ok" : "unknown", title: f.plan ? `Plan: ${f.plan}` : "Plan", detail: "Starter plan or higher is needed." });
  }

  // Password (private mode)
  checks.push(
    f.passwordProtected === null
      ? { id: "password", state: "unknown", title: "Store password", detail: "Not checked yet: click “Check again”." }
      : f.passwordProtected
        ? {
            id: "password",
            state: "fail",
            title: "The online store has a password",
            detail: "Password-protected stores are left out. Remove the password when the store is ready to sell.",
            url: adminUrl(f.shopDomain, "online_store/preferences"),
          }
        : { id: "password", state: "ok", title: "No store password", detail: "Buyers and AI channels can open the store." },
  );

  // Policies
  if (f.policyTypes === null) {
    checks.push({ id: "policies", state: "unknown", title: "Store policies", detail: "Not read yet: click “Check again”." });
  } else {
    const have = new Set(f.policyTypes.map((t) => t.toUpperCase()));
    const missing = REQUIRED_POLICIES.filter((p) => !have.has(p.type));
    checks.push(
      missing.length
        ? {
            id: "policies",
            state: "fail",
            title: `Missing: ${missing.map((p) => p.name).join(", ")}`,
            detail: "Every AI channel needs the Terms of service, Privacy policy and Return and refund policy.",
            url: adminUrl(f.shopDomain, "settings/legal"),
          }
        : { id: "policies", state: "ok", title: "Required policies are filled in", detail: REQUIRED_POLICIES.map((p) => p.name).join(", ") + "." },
    );
  }

  // What only Shopify knows
  checks.push({
    id: "agentic",
    state: "manual",
    title: "Agentic channel and terms",
    detail:
      "Open Sales channels → Agentic: accept the Agentic Storefronts Supplemental Terms, keep “Manage for me” or switch on each AI channel. Shopify also checks account standing (verified email, two-step login, identity and business verification, low chargebacks, paid invoices).",
    url: agenticAdminUrl(f.shopDomain),
  });

  const fails = checks.filter((c) => c.state === "fail").length;
  const unknowns = checks.filter((c) => c.state === "unknown").length;
  const storeOk = fails > 0 ? false : unknowns > 0 ? null : true;

  const channels = AGENTIC_CHANNELS.map((ch) => {
    if (storeOk === false) return { ...ch, state: "store_blocked" as const, reason: "Fix the store requirements above first." };
    if (ch.countries) {
      if (!f.shipsTo) return { ...ch, state: "unknown" as const, reason: `Needs sales to ${countryList(ch.countries)}; we could not read where the store ships.` };
      const ok = ch.countries.some((c) => f.shipsTo!.includes(c));
      if (!ok) return { ...ch, state: "country" as const, reason: `Only for stores that sell to ${countryList(ch.countries)}.` };
    }
    if (storeOk === null) return { ...ch, state: "unknown" as const, reason: "Some store checks have not run yet." };
    return {
      ...ch,
      state: "ready" as const,
      reason: ch.countries
        ? `The store meets the requirements we can check (sells to ${countryList(ch.countries.filter((c) => f.shipsTo!.includes(c)))}). Shopify makes the final decision.`
        : "The store meets the requirements we can check. Shopify shows whether Meta is available for it.",
    };
  });

  return { checks, storeOk, channels };
}

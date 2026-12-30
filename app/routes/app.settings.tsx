import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useFetcher, useLoaderData, useNavigation } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { fmtDate } from "../components/ui";
import { recomputeExclusions } from "../modules/catalog/store.server";
import { auditMerchantAction, requireMerchant } from "../modules/dashboard/merchant.server";
import { merchantPolicies, syncPolicies, type StorePolicy } from "../modules/merchants/policies.server";
import { codVerifyDeliveryReady } from "../modules/commerce/cod-verify.server";
import { smsSender } from "../modules/payments/otp.server";
import { mcpUrl, siteUrl } from "../env.server";
import { buyerLoginReadiness } from "../modules/customers/customer-login.server";
import { normalizeSlug, slugFromShop } from "../modules/marketplace/slug";
import { checkStoreProfile, saveStoreProfile } from "../modules/marketplace/store-profile.server";

// Settings: which AI surfaces are on, store page and buyer login, language and tone, payments (Cash on Delivery),
// policies, privacy.

const money = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .refine((v) => v === null || /^\d{1,8}(\.\d{1,2})?$/.test(v), "Enter an amount like 5000 or 49.50");

const SettingsForm = z.object({
  aiShoppingEnabled: z.boolean(),
  widgetEnabled: z.boolean(),
  mcpEnabled: z.boolean(),
  onlinePaymentEnabled: z.boolean(),
  codEnabled: z.boolean(),
  codOtpMode: z.enum(["sms", "test"]),
  codMaxAmount: money,
  codDeliveryCharge: money,
  codVerifyEnabled: z.boolean(),
  codVerifyHours: z.coerce.number().int().min(1, "At least 1 hour").max(72, "At most 72 hours"),
  codVerifyAutoCancel: z.boolean(),
  language: z.enum(["en", "hinglish"]),
  assistantName: z.string().trim().min(2, "At least 2 letters").max(40),
  assistantNotes: z.string().trim().max(1000, "At most 1000 characters"),
  excludedTags: z
    .string()
    .max(500)
    .transform((v) => [...new Set(v.split(",").map((t) => t.trim()).filter(Boolean))].slice(0, 30)),
  messageRetentionDays: z.coerce.number().int().min(1, "At least 1 day").max(90, "At most 90 days"),
  policyNote: z.string().trim().max(1500, "At most 1500 characters"),
  slug: z.string().max(63, "At most 63 characters").transform(normalizeSlug),
  isListed: z.boolean(),
  description: z.string().trim().max(300, "At most 300 characters"),
  logoUrl: z.string().trim().max(500, "At most 500 characters"),
});

/** Store fields (merchants table), saved apart from the settings row. */
const STORE_FIELDS = new Set(["slug", "isListed", "description", "logoUrl"]);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { merchant, db } = await requireMerchant(request);
  if (!merchant || !db || !merchant.settings) return { ready: false as const };
  const s = merchant.settings;
  const offline = await db.shopifyCredential.findFirst({ where: { kind: "OFFLINE_SESSION" }, select: { scope: true } });
  const policies = (Array.isArray(s.policies) ? s.policies : []) as unknown as StorePolicy[];
  return {
    ready: true as const,
    isDevStore: merchant.isDevStore,
    country: merchant.country,
    smsConfigured: Boolean(smsSender()),
    scopes: (offline?.scope ?? "").split(",").filter(Boolean),
    settings: {
      aiShoppingEnabled: s.aiShoppingEnabled,
      widgetEnabled: s.widgetEnabled,
      mcpEnabled: s.mcpEnabled,
      onlinePaymentEnabled: s.onlinePaymentEnabled,
      codEnabled: s.codEnabled,
      codOtpMode: s.codOtpMode,
      codMaxAmount: s.codMaxAmount?.toString() ?? "",
      codDeliveryCharge: s.codDeliveryCharge?.toString() ?? "",
      codVerifyEnabled: s.codVerifyEnabled,
      codVerifyHours: s.codVerifyHours,
      codVerifyAutoCancel: s.codVerifyAutoCancel,
      language: s.language,
      assistantName: s.assistantName,
      assistantNotes: s.assistantNotes ?? "",
      excludedTags: s.excludedTags.join(", "),
      messageRetentionDays: s.messageRetentionDays,
      policyNote: merchantPolicies(s.policies)[0]?.summary ?? "",
    },
    store: {
      slug: merchant.slug ?? slugFromShop(merchant.shopDomain),
      isListed: merchant.isListed,
      description: merchant.description ?? "",
      logoUrl: merchant.logoUrl ?? "",
      siteUrl: siteUrl(),
      mcpUrl: mcpUrl(),
      shopDomain: merchant.shopDomain,
      buyerLogin: await buyerLoginReadiness(merchant.shopDomain),
    },
    shopifyPolicies: policies.filter((p) => p.source === "shopify"),
    policiesSyncedAt: s.policiesSyncedAt?.toISOString() ?? null,
    currency: merchant.currency ?? "INR",
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant, db } = await requireMerchant(request);
  if (!merchant || !db || !merchant.settings) return { ok: false, message: "Store is not registered yet.", errors: {} as Record<string, string> };
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "sync-policies") {
    const r = await syncPolicies(merchant.id, admin);
    return { ok: true, message: `${r.count} policies read from Shopify`, errors: {} };
  }
  if (intent === "delete-conversations") {
    const r = await db.conversation.deleteMany({});
    await auditMerchantAction(merchant.id, "privacy.delete_conversations", { count: r.count });
    return { ok: true, message: `${r.count} conversations deleted`, errors: {} };
  }

  const parsed = SettingsForm.safeParse({
    aiShoppingEnabled: form.has("aiShoppingEnabled"),
    widgetEnabled: form.has("widgetEnabled"),
    mcpEnabled: form.has("mcpEnabled"),
    onlinePaymentEnabled: form.has("onlinePaymentEnabled"),
    codEnabled: form.has("codEnabled"),
    codOtpMode: String(form.get("codOtpMode") ?? "sms"),
    codMaxAmount: String(form.get("codMaxAmount") ?? ""),
    codDeliveryCharge: String(form.get("codDeliveryCharge") ?? ""),
    codVerifyEnabled: form.has("codVerifyEnabled"),
    codVerifyHours: String(form.get("codVerifyHours") ?? "24"),
    codVerifyAutoCancel: form.has("codVerifyAutoCancel"),
    language: String(form.get("language") ?? "en"),
    assistantName: String(form.get("assistantName") ?? ""),
    assistantNotes: String(form.get("assistantNotes") ?? ""),
    excludedTags: String(form.get("excludedTags") ?? ""),
    messageRetentionDays: String(form.get("messageRetentionDays") ?? "30"),
    policyNote: String(form.get("policyNote") ?? ""),
    slug: String(form.get("slug") ?? ""),
    isListed: form.has("isListed"),
    description: String(form.get("description") ?? ""),
    logoUrl: String(form.get("logoUrl") ?? ""),
  });
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const i of parsed.error.issues) errors[String(i.path[0])] ??= i.message;
    return { ok: false, message: "Please fix the marked fields.", errors };
  }
  const v = parsed.data;
  const errors: Record<string, string> = {};
  if (v.codOtpMode === "test" && !merchant.isDevStore) errors.codOtpMode = "Test codes work only on development stores.";
  if (v.codEnabled && merchant.country !== "IN") errors.codEnabled = "Cash on Delivery through this app is for stores in India.";
  if (v.codEnabled && v.codOtpMode === "sms" && !smsSender()) errors.codEnabled = "No SMS provider is set up for this app yet, so buyers cannot get a code.";
  if (v.codVerifyEnabled && !codVerifyDeliveryReady(merchant, v.codOtpMode)) {
    errors.codVerifyEnabled = "No SMS provider that can send links is set up yet. On a development store choose the Test option above.";
  }
  const profile = await checkStoreProfile(merchant, v);
  Object.assign(errors, profile.errors);
  const logoUrl = profile.data.logoUrl;
  if (Object.keys(errors).length) return { ok: false, message: "Please fix the marked fields.", errors };

  if (!(await saveStoreProfile(merchant.id, profile.data))) {
    return { ok: false, message: "Please fix the marked fields.", errors: { slug: "Another store already uses this address." } };
  }

  const s = merchant.settings;
  const shopifyPolicies = (Array.isArray(s.policies) ? (s.policies as unknown as StorePolicy[]) : []).filter((p) => p.source === "shopify");
  const policies: StorePolicy[] = [
    ...shopifyPolicies,
    ...(v.policyNote ? [{ type: "MERCHANT_NOTE", title: "Store notes", url: null, summary: v.policyNote, source: "merchant" as const }] : []),
  ];
  await db.merchantSetting.update({
    where: { merchantId: merchant.id },
    data: {
      aiShoppingEnabled: v.aiShoppingEnabled,
      widgetEnabled: v.widgetEnabled,
      mcpEnabled: v.mcpEnabled,
      onlinePaymentEnabled: v.onlinePaymentEnabled,
      codEnabled: v.codEnabled,
      codOtpMode: v.codOtpMode,
      codMaxAmount: v.codMaxAmount === null ? null : new Prisma.Decimal(v.codMaxAmount),
      codDeliveryCharge: v.codDeliveryCharge === null ? null : new Prisma.Decimal(v.codDeliveryCharge),
      codVerifyEnabled: v.codVerifyEnabled,
      codVerifyHours: v.codVerifyHours,
      codVerifyAutoCancel: v.codVerifyAutoCancel,
      language: v.language,
      assistantName: v.assistantName,
      assistantNotes: v.assistantNotes || null,
      excludedTags: v.excludedTags,
      messageRetentionDays: v.messageRetentionDays,
      policies: policies as unknown as Prisma.InputJsonValue,
    },
  });
  if (v.excludedTags.join("|") !== s.excludedTags.join("|")) await recomputeExclusions(db, merchant.id, v.excludedTags);

  const before: Record<string, unknown> = { ...s, slug: merchant.slug, isListed: merchant.isListed, description: merchant.description, logoUrl: merchant.logoUrl };
  const changed = Object.entries({ ...v, logoUrl })
    .filter(([k]) => k !== "assistantNotes" && k !== "policyNote" && (STORE_FIELDS.has(k) || k in s))
    .filter(([k, val]) => String(before[k] ?? "") !== String(Array.isArray(val) ? val : (val ?? "")))
    .map(([k]) => k);
  await auditMerchantAction(merchant.id, "settings.update", { changed });
  return { ok: true, message: "Settings saved", errors: {} };
};

export default function Settings() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const fetcher = useFetcher<typeof action>();
  const nav = useNavigation();
  const shopify = useAppBridge();

  useEffect(() => {
    const r = fetcher.data ?? result;
    if (r?.message) shopify.toast.show(r.message, { isError: !r.ok });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, fetcher.data]);

  if (!data.ready) {
    return (
      <s-page heading="Settings">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }
  const s = data.settings;
  const err = (k: string) => result?.errors?.[k];
  const saving = nav.state === "submitting";

  return (
    <s-page heading="Settings">
      <Form method="post">
        <s-section heading="AI shopping">
          <s-stack gap="base">
            <s-checkbox name="aiShoppingEnabled" label="AI shopping is on" details="Off: no AI surface shows this store." defaultChecked={s.aiShoppingEnabled} />
            <s-checkbox name="widgetEnabled" label="Chat on my store" details="The chat button (also switch on the app embed in the theme editor)." defaultChecked={s.widgetEnabled} />
            <s-checkbox
              name="mcpEnabled"
              label="Outside AI assistants"
              details="ChatGPT, Claude and other agents using our MCP server may show and sell my products."
              defaultChecked={s.mcpEnabled}
            />
            <s-checkbox name="onlinePaymentEnabled" label="Offer payment links" details="Buyers may ask for a Shopify payment link instead of the checkout page." defaultChecked={s.onlinePaymentEnabled} />
            <s-text-field
              name="excludedTags"
              label="Never show products with these tags"
              details="Comma separated, for example: wholesale, hidden"
              defaultValue={s.excludedTags}
              {...(err("excludedTags") ? { error: err("excludedTags") } : {})}
            />
          </s-stack>
        </s-section>

        <s-section heading="Store page and buyer login">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              Buyers find you at {data.store.siteUrl}/stores/{data.store.slug} (marketplace) or your own link {data.store.siteUrl}/s/{data.store.slug}.
              AI apps (ChatGPT, Claude and others) connect to {data.store.mcpUrl}/mcp/store/{data.store.shopDomain}.
              Buyers browse and check out as guests, or log in with their account at your store (it fills in their details at checkout and shows their orders). Store chat and Buy links work as before.
            </s-paragraph>
            {data.store.buyerLogin.ready ? (
              <s-banner tone="success">Buyer login is ready: your store offers customer account login.</s-banner>
            ) : (
              <s-banner tone="warning">Buyers cannot log in yet, so AI apps and your store page cannot take orders. {data.store.buyerLogin.problem}</s-banner>
            )}
            <s-text-field
              name="slug"
              label="Store address"
              details="Lowercase letters, numbers and hyphens. Changing it breaks links you already shared."
              defaultValue={data.store.slug}
              {...(err("slug") ? { error: err("slug") } : {})}
            />
            <s-checkbox name="isListed" label="Show my store in the marketplace" details="Off: only your own link and direct connections find it." defaultChecked={data.store.isListed} />
            <s-text-area
              name="description"
              label="Short description"
              details="What you sell, in one or two sentences (marketplace and AI apps)."
              defaultValue={data.store.description}
              {...(err("description") ? { error: err("description") } : {})}
            />
            <s-text-field name="logoUrl" label="Logo image (https address)" defaultValue={data.store.logoUrl} {...(err("logoUrl") ? { error: err("logoUrl") } : {})} />
          </s-stack>
        </s-section>

        <s-section heading="Assistant">
          <s-stack gap="base">
            <s-select name="language" label="Language" value={s.language}>
              <s-option value="en">English</s-option>
              <s-option value="hinglish">Hinglish (Hindi in English letters)</s-option>
            </s-select>
            <s-text-field name="assistantName" label="Assistant name" defaultValue={s.assistantName} {...(err("assistantName") ? { error: err("assistantName") } : {})} />
            <s-text-area
              name="assistantNotes"
              label="Notes for the assistant"
              details="Tone and sizing help, for example: 'Our kurtas run small; suggest one size up.' The assistant uses these as style hints only."
              rows={4}
              defaultValue={s.assistantNotes}
              {...(err("assistantNotes") ? { error: err("assistantNotes") } : {})}
            />
          </s-stack>
        </s-section>

        <s-section heading="Cash on Delivery (India)">
          <s-stack gap="base">
            {!data.smsConfigured && !data.isDevStore && (
              <s-banner tone="warning">No SMS provider is set up for this app yet, so Cash on Delivery cannot send codes.</s-banner>
            )}
            <s-checkbox
              name="codEnabled"
              label="Offer Cash on Delivery"
              details="Orders are created as Shopify draft orders with payment due on delivery, after the buyer confirms a one-time code."
              defaultChecked={s.codEnabled}
              {...(err("codEnabled") ? { error: err("codEnabled") } : {})}
            />
            <s-select name="codOtpMode" label="Confirmation code" value={s.codOtpMode} {...(err("codOtpMode") ? { error: err("codOtpMode") } : {})}>
              <s-option value="sms">SMS to the buyer’s mobile</s-option>
              {data.isDevStore && <s-option value="test">Test: show the code in this app’s admin, never to the AI (development stores only)</s-option>}
            </s-select>
            <s-text-field
              name="codMaxAmount"
              label={`Highest COD order (${data.currency})`}
              details="Empty: no limit"
              defaultValue={s.codMaxAmount}
              {...(err("codMaxAmount") ? { error: err("codMaxAmount") } : {})}
            />
            <s-text-field
              name="codDeliveryCharge"
              label={`COD delivery charge (${data.currency})`}
              details="Added as the shipping line. Empty: the store's own shipping rates."
              defaultValue={s.codDeliveryCharge}
              {...(err("codDeliveryCharge") ? { error: err("codDeliveryCharge") } : {})}
            />
          </s-stack>
        </s-section>

        <s-section heading="Confirm COD orders from your checkout">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              For Cash on Delivery orders placed on your own checkout, from any source (also buyers sent by ChatGPT or other AI
              apps). The buyer gets a link by SMS and confirms or cancels the order. The order is tagged in Shopify (“COD:
              awaiting confirmation”, “COD: confirmed”, “COD: cancelled by buyer”, “COD: not confirmed”). It uses the
              Confirmation code setting above: on a development store with Test, the link is shown in Carts and orders.
            </s-paragraph>
            <s-checkbox
              name="codVerifyEnabled"
              label="Ask buyers to confirm Cash on Delivery orders"
              defaultChecked={s.codVerifyEnabled}
              {...(err("codVerifyEnabled") ? { error: err("codVerifyEnabled") } : {})}
            />
            <s-number-field
              name="codVerifyHours"
              label="Hours to confirm"
              min={1}
              max={72}
              defaultValue={String(s.codVerifyHours)}
              {...(err("codVerifyHours") ? { error: err("codVerifyHours") } : {})}
            />
            <s-checkbox
              name="codVerifyAutoCancel"
              label="Cancel the order when the buyer cancels it or does not confirm in time"
              details="Off: the order is only tagged and you decide."
              defaultChecked={s.codVerifyAutoCancel}
            />
          </s-stack>
        </s-section>

        <s-section heading="Store policies">
          <s-paragraph color="subdued">
            Assistants read these to answer delivery, return and refund questions. Shopify policies are read from Settings → Policies
            {data.policiesSyncedAt ? ` (last read ${fmtDate(data.policiesSyncedAt)})` : ""}.
          </s-paragraph>
          {data.shopifyPolicies.length === 0 ? (
            <s-paragraph>No Shopify policies found yet.</s-paragraph>
          ) : (
            <s-unordered-list>
              {data.shopifyPolicies.map((p) => (
                <s-list-item key={p.type}>
                  {p.title}: <s-text color="subdued">{p.summary.slice(0, 160)}…</s-text>
                </s-list-item>
              ))}
            </s-unordered-list>
          )}
          <s-box paddingBlock="base">
            <s-button type="button" onClick={() => fetcher.submit({ intent: "sync-policies" }, { method: "POST" })}>
              Read policies from Shopify again
            </s-button>
          </s-box>
          <s-text-area
            name="policyNote"
            label="Extra notes for buyers"
            details="For example delivery times or exchange rules not in your Shopify policies."
            rows={3}
            defaultValue={s.policyNote}
            {...(err("policyNote") ? { error: err("policyNote") } : {})}
          />
        </s-section>

        <s-section heading="Privacy">
          <s-stack gap="base">
            <s-number-field
              name="messageRetentionDays"
              label="Keep chat messages for (days)"
              min={1}
              max={90}
              defaultValue={String(s.messageRetentionDays)}
              {...(err("messageRetentionDays") ? { error: err("messageRetentionDays") } : {})}
            />
            <s-paragraph color="subdued">
              We store no card details. Buyer phone numbers and emails are kept only as one-way hashes; Cash on Delivery addresses are
              encrypted and deleted once the order exists. Shopify’s customer data requests are handled automatically.
            </s-paragraph>
            <s-box>
              <s-button type="button" tone="critical" onClick={() => fetcher.submit({ intent: "delete-conversations" }, { method: "POST" })}>
                Delete all chat history now
              </s-button>
            </s-box>
          </s-stack>
        </s-section>

        <s-section heading="Permissions">
          <s-paragraph color="subdued">
            Staff who can open this app in Shopify admin can change these settings (Shopify admin → Settings → Users). The app has these
            Shopify permissions:
          </s-paragraph>
          <s-paragraph>{data.scopes.length ? data.scopes.join(", ") : "-"}</s-paragraph>
        </s-section>

        <s-box paddingBlock="base">
          <s-button type="submit" variant="primary" {...(saving ? { loading: true } : {})}>
            Save settings
          </s-button>
        </s-box>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

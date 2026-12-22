import { adminQuery, type AdminGraphql } from "../shopify/admin.server";
import { CommerceError } from "../commerce/errors";

// Admin API draft orders: exact totals (draftOrderCalculate, nothing is created), Cash on Delivery orders
// ("Due on fulfillment" payment terms, then draftOrderComplete) and payment links (invoiceUrl).
// Ported from miracle-ai-shopping-agent/app/agent/store.server.js (tested on the dev store 2026-12-18).
// Never complete a COD draft with a payment gateway: that marks the order PAID.

export type DraftLine = { variantGid: string; quantity: number };
export type DraftAddress = {
  firstName?: string;
  lastName?: string;
  address1?: string;
  city?: string;
  provinceCode?: string;
  provinceName?: string;
  zip?: string;
  countryCode: string;
  phone?: string;
};

export type DraftOptions = {
  lines: DraftLine[];
  address?: DraftAddress | null;
  shippingCharge?: { amount: string; currencyCode: string; title: string } | null;
  discountCodes?: string[];
  email?: string | null;
  // set only when creating
  paymentTermsTemplateId?: string | null;
  tags?: string[];
  note?: string;
  attributes?: { key: string; value: string }[];
};

const basicsCache = new Map<string, { at: number; fulfillmentTermsId: string | null; currency: string }>();

/** Shop currency and the "Due on fulfillment" payment terms template (cached for an hour). */
export async function draftBasics(admin: AdminGraphql, merchantId: string) {
  const hit = basicsCache.get(merchantId);
  if (hit && Date.now() - hit.at < 3600_000) return hit;
  const data = await adminQuery(
    admin,
    `#graphql
    query DraftBasics {
      shop { currencyCode }
      paymentTermsTemplates(paymentTermsType: FULFILLMENT) { id name }
    }`,
  );
  const basics = { at: Date.now(), currency: data.shop.currencyCode as string, fulfillmentTermsId: (data.paymentTermsTemplates?.[0]?.id as string) ?? null };
  basicsCache.set(merchantId, basics);
  return basics;
}

export function draftInput(o: DraftOptions) {
  const input: Record<string, unknown> = {
    lineItems: o.lines.map((l) => ({ variantId: l.variantGid, quantity: l.quantity })),
  };
  if (o.address) {
    const a = o.address;
    input.shippingAddress = {
      ...(a.firstName ? { firstName: a.firstName } : {}),
      ...(a.lastName ? { lastName: a.lastName } : {}),
      ...(a.address1 ? { address1: a.address1 } : {}),
      ...(a.city ? { city: a.city } : {}),
      ...(a.provinceCode ? { provinceCode: a.provinceCode } : {}),
      ...(a.zip ? { zip: a.zip } : {}),
      countryCode: a.countryCode,
      ...(a.phone ? { phone: a.phone } : {}),
    };
    if (a.phone) input.phone = a.phone;
  }
  if (o.email) input.email = o.email;
  if (o.shippingCharge) {
    input.shippingLine = {
      title: o.shippingCharge.title,
      priceWithCurrency: { amount: o.shippingCharge.amount, currencyCode: o.shippingCharge.currencyCode },
    };
  }
  if (o.discountCodes?.length) input.discountCodes = o.discountCodes;
  if (o.tags?.length) input.tags = o.tags;
  if (o.note) input.note = o.note;
  if (o.attributes?.length) input.customAttributes = o.attributes;
  if (o.paymentTermsTemplateId) input.paymentTerms = { paymentTermsTemplateId: o.paymentTermsTemplateId };
  return input;
}

/** Retries without the parts Shopify rejects (state code, phone), like the tested demo app. */
async function mutateWithFallback(admin: AdminGraphql, query: string, field: string, input: any, address?: DraftAddress | null) {
  let cur = input;
  for (let attempt = 0; attempt < 3; attempt++) {
    const data = await adminQuery(admin, query, { input: cur });
    const payload = data[field];
    const errs: { field?: string[]; message: string }[] = payload?.userErrors ?? [];
    if (!errs.length) return payload;
    const text = errs.map((e) => `${(e.field ?? []).join(".")} ${e.message}`).join(" | ");
    if (cur.shippingAddress?.provinceCode && /province|state|zone/i.test(text)) {
      const { provinceCode: _p, ...rest } = cur.shippingAddress;
      cur = { ...cur, shippingAddress: { ...rest, ...(address?.provinceName ? { address2: address.provinceName } : {}) } };
      continue;
    }
    if (cur.phone && /phone/i.test(text)) {
      const { phone: _ph, ...rest } = cur;
      cur = { ...rest, shippingAddress: cur.shippingAddress ? { ...cur.shippingAddress, phone: undefined } : undefined };
      continue;
    }
    if (/inventory|stock|available/i.test(text)) throw new CommerceError("OUT_OF_STOCK", "An item is out of stock.", undefined, { shopify: text });
    if (/discount/i.test(text)) throw new CommerceError("INVALID", "The discount code cannot be used for this order.", undefined, { shopify: text });
    throw new CommerceError("UNAVAILABLE", "The store could not prepare this order.", undefined, { shopify: text, field });
  }
  throw new CommerceError("UNAVAILABLE", "The store could not prepare this order.");
}

const TOTALS = `
  currencyCode
  taxesIncluded
  subtotalPriceSet { shopMoney { amount currencyCode } }
  totalPriceSet { shopMoney { amount currencyCode } }
  totalShippingPriceSet { shopMoney { amount } }
  totalTaxSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }`;

const CALCULATE = `#graphql
  mutation DraftCalculate($input: DraftOrderInput!) {
    draftOrderCalculate(input: $input) {
      calculatedDraftOrder {
        ${TOTALS}
        availableShippingRates { handle title price { amount currencyCode } }
        lineItems { title variantTitle quantity originalTotalSet { shopMoney { amount } } }
      }
      userErrors { field message }
    }
  }`;

export type DraftTotals = {
  currency: string;
  taxesIncluded: boolean;
  subtotal: string;
  shipping: string;
  tax: string;
  discounts: string;
  total: string;
  shippingRates: { handle: string; title: string; amount: string; currency: string }[];
  lines: { title: string; variantTitle: string | null; quantity: number; total: string }[];
};

function totalsFrom(o: any): DraftTotals {
  const lines = (o.lineItems?.nodes ?? o.lineItems ?? []) as any[];
  return {
    currency: o.currencyCode ?? o.totalPriceSet.shopMoney.currencyCode,
    taxesIncluded: Boolean(o.taxesIncluded),
    subtotal: o.subtotalPriceSet.shopMoney.amount,
    shipping: o.totalShippingPriceSet.shopMoney.amount,
    tax: o.totalTaxSet.shopMoney.amount,
    discounts: o.totalDiscountsSet?.shopMoney?.amount ?? "0",
    total: o.totalPriceSet.shopMoney.amount,
    shippingRates: (o.availableShippingRates ?? []).map((r: any) => ({
      handle: r.handle,
      title: r.title,
      amount: r.price.amount,
      currency: r.price.currencyCode,
    })),
    lines: lines.map((l) => ({
      title: l.title,
      variantTitle: l.variantTitle && l.variantTitle !== "Default Title" ? l.variantTitle : null,
      quantity: l.quantity,
      total: l.originalTotalSet.shopMoney.amount,
    })),
  };
}

export async function calculateDraft(admin: AdminGraphql, o: DraftOptions): Promise<DraftTotals> {
  const payload = await mutateWithFallback(admin, CALCULATE, "draftOrderCalculate", draftInput(o), o.address);
  if (!payload?.calculatedDraftOrder) throw new CommerceError("UNAVAILABLE", "The store could not calculate the total.");
  return totalsFrom(payload.calculatedDraftOrder);
}

const CREATE = `#graphql
  mutation DraftCreate($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder {
        id
        name
        invoiceUrl
        ${TOTALS}
        lineItems(first: 50) { nodes { title variantTitle quantity originalTotalSet { shopMoney { amount } } } }
      }
      userErrors { field message }
    }
  }`;

export async function createDraft(admin: AdminGraphql, o: DraftOptions) {
  const payload = await mutateWithFallback(admin, CREATE, "draftOrderCreate", draftInput(o), o.address);
  const d = payload?.draftOrder;
  if (!d?.id) throw new CommerceError("UNAVAILABLE", "The store could not prepare this order.");
  return { id: d.id as string, name: d.name as string, invoiceUrl: (d.invoiceUrl as string) ?? null, totals: totalsFrom(d) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function completeDraft(admin: AdminGraphql, draftId: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const data = await adminQuery(
      admin,
      `#graphql
      mutation DraftComplete($id: ID!) {
        draftOrderComplete(id: $id) {
          draftOrder {
            order { id name displayFinancialStatus totalPriceSet { shopMoney { amount currencyCode } } }
          }
          userErrors { field message }
        }
      }`,
      { id: draftId },
    );
    const { draftOrder, userErrors } = data.draftOrderComplete;
    if (!userErrors.length && draftOrder?.order) return draftOrder.order as { id: string; name: string; displayFinancialStatus: string; totalPriceSet: { shopMoney: { amount: string; currencyCode: string } } };
    if (userErrors.some((e: any) => /ready|calculat|processing/i.test(e.message))) {
      await sleep(1500); // Shopify is still calculating the draft
      continue;
    }
    if (userErrors.some((e: any) => /inventory|stock|available/i.test(e.message))) {
      throw new CommerceError("OUT_OF_STOCK", "An item went out of stock.", undefined, { shopify: userErrors });
    }
    throw new CommerceError("UNAVAILABLE", "The store could not place the order.", undefined, { shopify: userErrors });
  }
  throw new CommerceError("UNAVAILABLE", "The store could not place the order. Please try again.");
}

export async function deleteDraft(admin: AdminGraphql, draftId: string) {
  const data = await adminQuery(
    admin,
    `#graphql
    mutation DraftDelete($input: DraftOrderDeleteInput!) {
      draftOrderDelete(input: $input) { deletedId userErrors { field message } }
    }`,
    { input: { id: draftId } },
  );
  return data.draftOrderDelete?.deletedId ?? null;
}

/** null = the draft was deleted. order is set once the buyer paid the invoice. */
export async function draftStatus(admin: AdminGraphql, draftId: string) {
  const data = await adminQuery(
    admin,
    `#graphql
    query DraftStatus($id: ID!) {
      draftOrder(id: $id) {
        status
        order { id name }
      }
    }`,
    { id: draftId },
  );
  return data.draftOrder as { status: string; order: { id: string; name: string } | null } | null;
}

import { adminFor } from "../merchants/access.server";
import { formatMoney } from "../catalog/money";
import { calculateDraft } from "../payments/draft-orders.server";
import { toGid } from "../shopify/gid";
import { loadCart } from "./cart.server";
import { CommerceError } from "./errors";

// Shipping and tax estimates for a cart. The Storefront cart (2026-10) has no tax total, so the estimate comes
// from the Admin API draftOrderCalculate, which creates nothing. Final amounts are set by Shopify checkout.

export type EstimateInput = { country: string; province?: string | null; city?: string | null; zip?: string | null };

export async function estimateShipping(cartId: string, where: EstimateInput, merchantId?: string) {
  const cart = await loadCart(cartId, merchantId);
  if (!cart.items.length) throw new CommerceError("INVALID", "The cart is empty.");
  const country = String(where.country ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new CommerceError("INVALID", "Please give the country.", "address.country must be a 2-letter ISO code such as IN or US");
  }
  const admin = await adminFor(cart.merchantId);
  const totals = await calculateDraft(admin, {
    lines: cart.items.map((i) => ({ variantGid: toGid("ProductVariant", i.shopifyVariantId), quantity: i.quantity })),
    address: {
      countryCode: country,
      provinceCode: where.province?.trim().toUpperCase().slice(0, 5) || undefined,
      city: where.city?.trim().slice(0, 60) || undefined,
      zip: where.zip?.trim().slice(0, 12) || undefined,
    },
    discountCodes: cart.discountCodes,
  });
  const cur = totals.currency;
  return {
    cart_id: cart.id,
    currency: cur,
    subtotal_text: formatMoney(totals.subtotal, cur),
    discounts_text: Number(totals.discounts) > 0 ? formatMoney(totals.discounts, cur) : null,
    shipping_options: totals.shippingRates.map((r) => ({ title: r.title, price: r.amount, price_text: formatMoney(r.amount, r.currency) })),
    tax_text: formatMoney(totals.tax, cur),
    taxes_included: totals.taxesIncluded,
    estimated_total_without_shipping_text: formatMoney(totals.total, cur),
    note:
      totals.shippingRates.length === 0
        ? "The store shows no shipping rate for this address. The buyer will see delivery options at checkout."
        : "Estimate only. The final shipping and tax are shown at checkout.",
  };
}

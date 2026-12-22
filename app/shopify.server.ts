import "./env.server"; // loads .env before anything reads process.env
import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { systemDb } from "./db.server";
import { ensureDevScheduler } from "./modules/jobs/queue.server";
import { onboardMerchant } from "./modules/merchants/onboarding.server";
import { initMonitoring } from "./modules/observability/log.server";
import { EncryptedSessionStorage } from "./modules/shopify/session-storage.server";

// Web process start-up: error reporting, and (development without Redis) the job schedules on timers.
void initMonitoring();
ensureDevScheduler();

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new EncryptedSessionStorage(systemDb),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    // Runs after install and after every new token. Onboarding is idempotent.
    afterAuth: async ({ session, admin }) => {
      await onboardMerchant(session.shop, admin);
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

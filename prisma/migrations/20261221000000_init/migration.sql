-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "MerchantStatus" AS ENUM ('INSTALLING', 'ACTIVE', 'PAUSED', 'UNINSTALLED', 'DELETED');

-- CreateEnum
CREATE TYPE "CredentialKind" AS ENUM ('OFFLINE_SESSION', 'ONLINE_SESSION', 'STOREFRONT_TOKEN');

-- CreateEnum
CREATE TYPE "ProductStatus" AS ENUM ('ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED');

-- CreateEnum
CREATE TYPE "SyncSource" AS ENUM ('BULK_SYNC', 'WEBHOOK', 'RECONCILE', 'LIVE_CHECK');

-- CreateEnum
CREATE TYPE "SyncKind" AS ENUM ('FULL', 'PRODUCT', 'INVENTORY', 'RECONCILE');

-- CreateEnum
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING', 'PROCESSING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "PlatformKind" AS ENUM ('EXTERNAL_AI', 'OWN_SURFACE', 'SHOPIFY');

-- CreateEnum
CREATE TYPE "ConnectionStatus" AS ENUM ('NOT_CHECKED', 'NATIVE_SHOPIFY', 'NEEDS_MERCHANT_ACTION', 'NEEDS_OUR_REVIEW', 'ACTIVE', 'NOT_IN_REGION', 'UNSUPPORTED', 'ERROR', 'DISABLED');

-- CreateEnum
CREATE TYPE "SubmissionStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WIDGET', 'MCP', 'API', 'LINK');

-- CreateEnum
CREATE TYPE "MessageRole" AS ENUM ('USER', 'ASSISTANT', 'TOOL', 'SYSTEM');

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('OPEN', 'CLOSED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CartStatus" AS ENUM ('OPEN', 'CHECKOUT_CREATED', 'CONVERTED', 'ABANDONED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CheckoutMode" AS ENUM ('SHOPIFY_CHECKOUT', 'COD_DRAFT_ORDER', 'PAYMENT_LINK', 'PROTOCOL_CHECKOUT');

-- CreateEnum
CREATE TYPE "CheckoutStatus" AS ENUM ('CREATED', 'AWAITING_CONFIRMATION', 'HANDED_OFF', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'FAILED');

-- CreateEnum
CREATE TYPE "ConfirmationMethod" AS ENUM ('BUTTON', 'OTP', 'PLATFORM');

-- CreateEnum
CREATE TYPE "PaymentKind" AS ENUM ('SHOPIFY_CHECKOUT', 'COD', 'PAYMENT_LINK', 'PROTOCOL');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'COD_PENDING', 'AUTHORIZED', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'VOIDED', 'FAILED');

-- CreateEnum
CREATE TYPE "ActionStatus" AS ENUM ('OK', 'DENIED', 'INVALID', 'ERROR');

-- CreateEnum
CREATE TYPE "WebhookStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('MERCHANT_USER', 'AGENT', 'BUYER', 'SYSTEM', 'SHOPIFY');

-- CreateEnum
CREATE TYPE "BillingStatus" AS ENUM ('PENDING', 'ACTIVE', 'CANCELLED', 'DECLINED', 'EXPIRED', 'FROZEN');

-- CreateTable
CREATE TABLE "merchants" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "shopifyShopId" BIGINT,
    "name" TEXT NOT NULL,
    "primaryDomain" TEXT,
    "email" TEXT,
    "currency" VARCHAR(3),
    "country" VARCHAR(2),
    "timezone" TEXT,
    "shopifyPlan" TEXT,
    "isDevStore" BOOLEAN NOT NULL DEFAULT false,
    "status" "MerchantStatus" NOT NULL DEFAULT 'INSTALLING',
    "onboardingStep" TEXT,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uninstalledAt" TIMESTAMP(3),
    "dataDeleteAfter" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merchants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shopify_credentials" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "kind" "CredentialKind" NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessTokenEnc" TEXT NOT NULL,
    "refreshTokenEnc" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),
    "userId" BIGINT,
    "onlineInfoEnc" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopify_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merchant_settings" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "aiShoppingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "widgetEnabled" BOOLEAN NOT NULL DEFAULT true,
    "mcpEnabled" BOOLEAN NOT NULL DEFAULT true,
    "language" TEXT NOT NULL DEFAULT 'en',
    "codEnabled" BOOLEAN NOT NULL DEFAULT false,
    "codMaxAmount" DECIMAL(12,2),
    "codOtpMode" TEXT NOT NULL DEFAULT 'sms',
    "codDeliveryCharge" DECIMAL(12,2),
    "onlinePaymentEnabled" BOOLEAN NOT NULL DEFAULT true,
    "excludedTags" TEXT[],
    "policies" JSONB,
    "policiesSyncedAt" TIMESTAMP(3),
    "assistantName" TEXT NOT NULL DEFAULT 'Shopping assistant',
    "assistantNotes" TEXT,
    "messageRetentionDays" INTEGER NOT NULL DEFAULT 30,
    "readiness" JSONB,
    "readinessCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merchant_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "shopifyProductId" BIGINT NOT NULL,
    "handle" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "descriptionText" TEXT,
    "productType" TEXT,
    "vendor" TEXT,
    "tags" TEXT[],
    "status" "ProductStatus" NOT NULL,
    "publishedOnline" BOOLEAN NOT NULL DEFAULT false,
    "onlineStoreUrl" TEXT,
    "featuredImageUrl" TEXT,
    "images" JSONB,
    "options" JSONB,
    "metafields" JSONB,
    "category" TEXT,
    "minPrice" DECIMAL(12,2),
    "maxPrice" DECIMAL(12,2),
    "currency" VARCHAR(3) NOT NULL,
    "available" BOOLEAN NOT NULL DEFAULT false,
    "excluded" BOOLEAN NOT NULL DEFAULT false,
    "manuallyExcluded" BOOLEAN NOT NULL DEFAULT false,
    "syncError" TEXT,
    "shopifyUpdatedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "searchText" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_variants" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "shopifyVariantId" BIGINT NOT NULL,
    "inventoryItemId" BIGINT,
    "title" TEXT NOT NULL,
    "sku" TEXT,
    "barcode" TEXT,
    "price" DECIMAL(12,2) NOT NULL,
    "compareAtPrice" DECIMAL(12,2),
    "currency" VARCHAR(3) NOT NULL,
    "selectedOptions" JSONB NOT NULL,
    "imageUrl" TEXT,
    "availableForSale" BOOLEAN NOT NULL DEFAULT false,
    "inventoryQuantity" INTEGER,
    "inventoryPolicy" TEXT,
    "requiresShipping" BOOLEAN NOT NULL DEFAULT true,
    "taxable" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL DEFAULT 1,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_variants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_snapshots" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "locationId" BIGINT,
    "available" INTEGER NOT NULL,
    "source" "SyncSource" NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_runs" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "kind" "SyncKind" NOT NULL,
    "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
    "bulkOperationId" TEXT,
    "objectCount" INTEGER,
    "productsUpserted" INTEGER NOT NULL DEFAULT 0,
    "productsDeleted" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_platforms" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "PlatformKind" NOT NULL,
    "capabilities" JSONB NOT NULL,
    "factsCheckedAt" TIMESTAMP(3),
    "docsUrl" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_platforms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merchant_platform_connections" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "platformId" TEXT NOT NULL,
    "status" "ConnectionStatus" NOT NULL DEFAULT 'NOT_CHECKED',
    "statusReason" TEXT,
    "merchantSteps" JSONB,
    "capabilities" JSONB,
    "enabledByMerchant" BOOLEAN NOT NULL DEFAULT true,
    "externalRef" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merchant_platform_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_submissions" (
    "id" TEXT NOT NULL,
    "platformId" TEXT NOT NULL,
    "merchantId" TEXT,
    "kind" TEXT NOT NULL,
    "status" "SubmissionStatus" NOT NULL DEFAULT 'DRAFT',
    "reference" TEXT,
    "payload" JSONB,
    "submittedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT,
    "platformId" TEXT,
    "channel" "Channel" NOT NULL,
    "externalRef" TEXT,
    "buyerRef" TEXT,
    "locale" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" "MessageRole" NOT NULL,
    "content" TEXT NOT NULL,
    "toolName" TEXT,
    "toolCallId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commerce_sessions" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "conversationId" TEXT,
    "buyerRef" TEXT,
    "status" "SessionStatus" NOT NULL DEFAULT 'OPEN',
    "consentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "commerce_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "carts" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "commerceSessionId" TEXT,
    "shopifyCartId" TEXT,
    "checkoutUrl" TEXT,
    "status" "CartStatus" NOT NULL DEFAULT 'OPEN',
    "platformKey" TEXT,
    "currency" VARCHAR(3) NOT NULL,
    "subtotal" DECIMAL(12,2),
    "totalEstimate" DECIMAL(12,2),
    "discountCodes" TEXT[],
    "buyerCountry" VARCHAR(2),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "carts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_items" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "cartId" TEXT NOT NULL,
    "variantId" TEXT,
    "shopifyVariantId" BIGINT NOT NULL,
    "shopifyLineId" TEXT,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "titleSnapshot" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checkouts" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "commerceSessionId" TEXT,
    "cartId" TEXT,
    "mode" "CheckoutMode" NOT NULL,
    "status" "CheckoutStatus" NOT NULL DEFAULT 'CREATED',
    "platformKey" TEXT,
    "channel" "Channel",
    "idempotencyKey" TEXT NOT NULL,
    "checkoutUrl" TEXT,
    "shopifyDraftOrderId" BIGINT,
    "invoiceUrl" TEXT,
    "currency" VARCHAR(3) NOT NULL,
    "subtotal" DECIMAL(12,2),
    "shippingTotal" DECIMAL(12,2),
    "taxTotal" DECIMAL(12,2),
    "total" DECIMAL(12,2),
    "buyerConfirmedAt" TIMESTAMP(3),
    "confirmationMethod" "ConfirmationMethod",
    "buyerDataEnc" TEXT,
    "buyerPhoneHash" TEXT,
    "otpHash" TEXT,
    "otpExpiresAt" TIMESTAMP(3),
    "otpAttempts" INTEGER NOT NULL DEFAULT 0,
    "otpSends" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "checkouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "shopifyOrderId" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "checkoutId" TEXT,
    "platformId" TEXT,
    "channel" "Channel",
    "financialStatus" TEXT,
    "fulfillmentStatus" TEXT,
    "currency" VARCHAR(3) NOT NULL,
    "totalPrice" DECIMAL(12,2) NOT NULL,
    "refundedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cancelledAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "shopifyUpdatedAt" TIMESTAMP(3),
    "buyerPhoneHash" TEXT,
    "buyerEmailHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transactions" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "checkoutId" TEXT,
    "orderId" TEXT,
    "kind" "PaymentKind" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "gateway" TEXT,
    "externalRef" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_actions" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT,
    "conversationId" TEXT,
    "platformKey" TEXT,
    "toolName" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "output" JSONB,
    "status" "ActionStatus" NOT NULL,
    "errorCode" TEXT,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT,
    "shopDomain" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "webhookId" TEXT NOT NULL,
    "apiVersion" TEXT,
    "payload" JSONB,
    "status" "WebhookStatus" NOT NULL DEFAULT 'RECEIVED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT,
    "actorType" "ActorType" NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "ip" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_plans" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priceAmount" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "interval" TEXT NOT NULL,
    "trialDays" INTEGER NOT NULL DEFAULT 0,
    "features" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_records" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "planId" TEXT,
    "shopifySubscriptionId" TEXT,
    "status" "BillingStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "test" BOOLEAN NOT NULL DEFAULT false,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "merchants_shopDomain_key" ON "merchants"("shopDomain");

-- CreateIndex
CREATE UNIQUE INDEX "merchants_shopifyShopId_key" ON "merchants"("shopifyShopId");

-- CreateIndex
CREATE INDEX "shopify_credentials_shop_idx" ON "shopify_credentials"("shop");

-- CreateIndex
CREATE INDEX "shopify_credentials_merchantId_kind_idx" ON "shopify_credentials"("merchantId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "merchant_settings_merchantId_key" ON "merchant_settings"("merchantId");

-- CreateIndex
CREATE INDEX "products_merchantId_available_excluded_idx" ON "products"("merchantId", "available", "excluded");

-- CreateIndex
CREATE INDEX "products_merchantId_minPrice_idx" ON "products"("merchantId", "minPrice");

-- CreateIndex
CREATE INDEX "products_search_text_trgm" ON "products" USING GIN ("searchText" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "products_merchantId_shopifyProductId_key" ON "products"("merchantId", "shopifyProductId");

-- CreateIndex
CREATE INDEX "product_variants_merchantId_inventoryItemId_idx" ON "product_variants"("merchantId", "inventoryItemId");

-- CreateIndex
CREATE INDEX "product_variants_productId_idx" ON "product_variants"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "product_variants_merchantId_shopifyVariantId_key" ON "product_variants"("merchantId", "shopifyVariantId");

-- CreateIndex
CREATE INDEX "inventory_snapshots_merchantId_variantId_capturedAt_idx" ON "inventory_snapshots"("merchantId", "variantId", "capturedAt");

-- CreateIndex
CREATE UNIQUE INDEX "sync_runs_bulkOperationId_key" ON "sync_runs"("bulkOperationId");

-- CreateIndex
CREATE INDEX "sync_runs_merchantId_startedAt_idx" ON "sync_runs"("merchantId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ai_platforms_key_key" ON "ai_platforms"("key");

-- CreateIndex
CREATE UNIQUE INDEX "merchant_platform_connections_merchantId_platformId_key" ON "merchant_platform_connections"("merchantId", "platformId");

-- CreateIndex
CREATE INDEX "platform_submissions_platformId_status_idx" ON "platform_submissions"("platformId", "status");

-- CreateIndex
CREATE INDEX "conversations_merchantId_startedAt_idx" ON "conversations"("merchantId", "startedAt");

-- CreateIndex
CREATE INDEX "conversations_expiresAt_idx" ON "conversations"("expiresAt");

-- CreateIndex
CREATE INDEX "messages_conversationId_createdAt_idx" ON "messages"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "commerce_sessions_merchantId_status_idx" ON "commerce_sessions"("merchantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "carts_shopifyCartId_key" ON "carts"("shopifyCartId");

-- CreateIndex
CREATE INDEX "carts_merchantId_status_idx" ON "carts"("merchantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "cart_items_cartId_shopifyVariantId_key" ON "cart_items"("cartId", "shopifyVariantId");

-- CreateIndex
CREATE UNIQUE INDEX "checkouts_idempotencyKey_key" ON "checkouts"("idempotencyKey");

-- CreateIndex
CREATE INDEX "checkouts_merchantId_status_idx" ON "checkouts"("merchantId", "status");

-- CreateIndex
CREATE INDEX "checkouts_merchantId_buyerPhoneHash_createdAt_idx" ON "checkouts"("merchantId", "buyerPhoneHash", "createdAt");

-- CreateIndex
CREATE INDEX "orders_merchantId_createdAt_idx" ON "orders"("merchantId", "createdAt");

-- CreateIndex
CREATE INDEX "orders_merchantId_name_idx" ON "orders"("merchantId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "orders_merchantId_shopifyOrderId_key" ON "orders"("merchantId", "shopifyOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_idempotencyKey_key" ON "payment_transactions"("idempotencyKey");

-- CreateIndex
CREATE INDEX "payment_transactions_merchantId_status_idx" ON "payment_transactions"("merchantId", "status");

-- CreateIndex
CREATE INDEX "agent_actions_merchantId_createdAt_idx" ON "agent_actions"("merchantId", "createdAt");

-- CreateIndex
CREATE INDEX "agent_actions_toolName_createdAt_idx" ON "agent_actions"("toolName", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_webhookId_key" ON "webhook_events"("webhookId");

-- CreateIndex
CREATE INDEX "webhook_events_shopDomain_topic_receivedAt_idx" ON "webhook_events"("shopDomain", "topic", "receivedAt");

-- CreateIndex
CREATE INDEX "webhook_events_status_idx" ON "webhook_events"("status");

-- CreateIndex
CREATE INDEX "audit_logs_merchantId_createdAt_idx" ON "audit_logs"("merchantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_plans_key_key" ON "subscription_plans"("key");

-- CreateIndex
CREATE UNIQUE INDEX "billing_records_shopifySubscriptionId_key" ON "billing_records"("shopifySubscriptionId");

-- CreateIndex
CREATE INDEX "billing_records_merchantId_status_idx" ON "billing_records"("merchantId", "status");

-- AddForeignKey
ALTER TABLE "shopify_credentials" ADD CONSTRAINT "shopify_credentials_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchant_settings" ADD CONSTRAINT "merchant_settings_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_snapshots" ADD CONSTRAINT "inventory_snapshots_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_snapshots" ADD CONSTRAINT "inventory_snapshots_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchant_platform_connections" ADD CONSTRAINT "merchant_platform_connections_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchant_platform_connections" ADD CONSTRAINT "merchant_platform_connections_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "ai_platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_submissions" ADD CONSTRAINT "platform_submissions_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "ai_platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_submissions" ADD CONSTRAINT "platform_submissions_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "ai_platforms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commerce_sessions" ADD CONSTRAINT "commerce_sessions_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commerce_sessions" ADD CONSTRAINT "commerce_sessions_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_commerceSessionId_fkey" FOREIGN KEY ("commerceSessionId") REFERENCES "commerce_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "carts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_commerceSessionId_fkey" FOREIGN KEY ("commerceSessionId") REFERENCES "commerce_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "carts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "checkouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "ai_platforms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "checkouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_records" ADD CONSTRAINT "billing_records_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_records" ADD CONSTRAINT "billing_records_planId_fkey" FOREIGN KEY ("planId") REFERENCES "subscription_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;


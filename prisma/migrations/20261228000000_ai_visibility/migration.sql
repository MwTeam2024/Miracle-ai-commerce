-- AI visibility (docs/08-ai-visibility.md): Shopify Catalog checks per product, AI attribution of outside orders,
-- the countries the store ships to. Only new columns and indexes; existing rows keep working (checks are filled in
-- at the next sync or when the AI visibility page opens).

-- CreateEnum
CREATE TYPE "AiOrderVia" AS ENUM ('AGENTIC_CHECKOUT', 'REFERRAL');

-- AlterTable
ALTER TABLE "merchant_settings" ADD COLUMN     "aiOrdersScannedAt" TIMESTAMP(3),
ADD COLUMN     "shipsToCountries" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "shopInfoCheckedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "aiSource" TEXT,
ADD COLUMN     "aiVia" "AiOrderVia";

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "aiCheckedAt" TIMESTAMP(3),
ADD COLUMN     "aiEligible" BOOLEAN,
ADD COLUMN     "aiIssues" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "aiScore" INTEGER,
ADD COLUMN     "hiddenFromSearch" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reviewCount" INTEGER,
ADD COLUMN     "reviewRating" DECIMAL(4,2);

-- CreateIndex
CREATE INDEX "orders_merchantId_aiSource_createdAt_idx" ON "orders"("merchantId", "aiSource", "createdAt");

-- CreateIndex
CREATE INDEX "products_merchantId_aiEligible_aiScore_idx" ON "products"("merchantId", "aiEligible", "aiScore");


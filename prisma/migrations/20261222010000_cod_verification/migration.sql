-- CreateEnum
CREATE TYPE "CodVerificationStatus" AS ENUM ('PENDING', 'CONFIRMED', 'DECLINED', 'EXPIRED', 'NO_PHONE', 'FAILED');

-- AlterTable
ALTER TABLE "merchant_settings" ADD COLUMN     "codVerifyAutoCancel" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "codVerifyEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "codVerifyHours" INTEGER NOT NULL DEFAULT 24;

-- CreateTable
CREATE TABLE "cod_verifications" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "shopifyOrderId" BIGINT NOT NULL,
    "orderName" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "CodVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "tokenHash" TEXT,
    "linkTestEnc" TEXT,
    "phoneMasked" TEXT,
    "phoneHash" TEXT,
    "error" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cod_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cod_verifications_tokenHash_key" ON "cod_verifications"("tokenHash");

-- CreateIndex
CREATE INDEX "cod_verifications_status_expiresAt_idx" ON "cod_verifications"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "cod_verifications_merchantId_shopifyOrderId_key" ON "cod_verifications"("merchantId", "shopifyOrderId");

-- AddForeignKey
ALTER TABLE "cod_verifications" ADD CONSTRAINT "cod_verifications_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "merchants"("id") ON DELETE CASCADE ON UPDATE CASCADE;


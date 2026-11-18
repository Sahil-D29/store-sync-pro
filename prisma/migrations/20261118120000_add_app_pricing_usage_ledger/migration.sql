ALTER TABLE "Subscription"
ADD COLUMN "planDisplayName" TEXT,
ADD COLUMN "recurringAmount" TEXT,
ADD COLUMN "recurringCurrency" TEXT,
ADD COLUMN "usageMeterHandle" TEXT,
ADD COLUMN "usageQuantity" TEXT,
ADD COLUMN "usageCostAmount" TEXT,
ADD COLUMN "usageCostCurrency" TEXT,
ADD COLUMN "currentPeriodStart" TIMESTAMP(3);

CREATE TYPE "BillingUsageEventStatus" AS ENUM ('PENDING', 'ACCEPTED');

CREATE TABLE "BillingUsageCycle" (
  "id" TEXT NOT NULL,
  "shopDomain" TEXT NOT NULL,
  "shopifyShopGid" TEXT NOT NULL,
  "meterHandle" TEXT NOT NULL,
  "cycleStart" TIMESTAMP(3) NOT NULL,
  "cycleEnd" TIMESTAMP(3) NOT NULL,
  "reportedQuantity" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BillingUsageCycle_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BillingUsageEvent" (
  "id" TEXT NOT NULL,
  "cycleId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "delta" INTEGER NOT NULL,
  "activeProductCount" INTEGER NOT NULL,
  "status" "BillingUsageEventStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "acceptedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BillingUsageEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BillingUsageCycle_shopDomain_cycleStart_meterHandle_key"
ON "BillingUsageCycle"("shopDomain", "cycleStart", "meterHandle");
CREATE INDEX "BillingUsageCycle_shopDomain_cycleEnd_idx"
ON "BillingUsageCycle"("shopDomain", "cycleEnd");
CREATE UNIQUE INDEX "BillingUsageEvent_idempotencyKey_key"
ON "BillingUsageEvent"("idempotencyKey");
CREATE INDEX "BillingUsageEvent_status_createdAt_idx"
ON "BillingUsageEvent"("status", "createdAt");
CREATE INDEX "BillingUsageEvent_cycleId_createdAt_idx"
ON "BillingUsageEvent"("cycleId", "createdAt");

ALTER TABLE "BillingUsageEvent"
ADD CONSTRAINT "BillingUsageEvent_cycleId_fkey"
FOREIGN KEY ("cycleId") REFERENCES "BillingUsageCycle"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

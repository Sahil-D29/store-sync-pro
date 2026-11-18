import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { ACTIVE_PRODUCTS_METER_HANDLE } from "./billing.server";
import { createLogger } from "../utils/logger.server";

const log = createLogger("AppPricingUsage");
const TOKEN_URL = "https://api.shopify.com/auth/access_token";
const EVENTS_URL = "https://api.shopify.com/app/unstable/events";

let cachedToken: { value: string; refreshAt: number } | null = null;

export type UsageReconcileResult = {
  activeProductCount: number;
  reportedDelta: number;
  skippedReason: string | null;
  warning: string | null;
};

export function calculateUsageDelta(
  activeProductCount: number,
  reportedQuantity: number
) {
  return activeProductCount - reportedQuantity;
}

function requiredCredential(name: "SHOPIFY_API_KEY" | "SHOPIFY_API_SECRET") {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

async function getAppEventsAccessToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedToken && cachedToken.refreshAt > Date.now()) {
    return cachedToken.value;
  }

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Dorec-Store-Sync-App-Events/1.0",
    },
    body: JSON.stringify({
      client_id: requiredCredential("SHOPIFY_API_KEY"),
      client_secret: requiredCredential("SHOPIFY_API_SECRET"),
      grant_type: "client_credentials",
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body?.access_token) {
    throw new Error(
      `Shopify App Events authentication failed (${response.status}): ${JSON.stringify(body).slice(0, 500)}`
    );
  }

  cachedToken = {
    value: body.access_token,
    // Shopify tokens expire after 60 minutes. Refresh five minutes early.
    refreshAt: Date.now() + 55 * 60 * 1000,
  };
  return cachedToken.value;
}

async function countActiveDestinationProducts(shopDomain: string) {
  return prisma.productMapping.count({
    where: {
      status: "SYNCED",
      destProductGid: { not: null },
      OR: [
        { sourceStore: { ownerShop: shopDomain } },
        { sourceStore: { shopDomain } },
      ],
    },
  });
}

async function updateCachedProductCount(
  shopDomain: string,
  activeProductCount: number
) {
  await prisma.usageTracker.upsert({
    where: { shopDomain },
    update: {
      syncedProductCount: activeProductCount,
      lastCountedAt: new Date(),
    },
    create: { shopDomain, syncedProductCount: activeProductCount },
  });
}

async function sendEvent(event: {
  id: string;
  idempotencyKey: string;
  delta: number;
  createdAt: Date;
  cycle: { shopifyShopGid: string; meterHandle: string };
}) {
  const perform = async (forceRefresh = false) => {
    const token = await getAppEventsAccessToken(forceRefresh);
    return fetch(EVENTS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "Dorec-Store-Sync-App-Events/1.0",
      },
      body: JSON.stringify({
        shop_id: event.cycle.shopifyShopGid,
        event_handle: event.cycle.meterHandle,
        timestamp: event.createdAt.toISOString(),
        idempotency_key: event.idempotencyKey,
        attributes: { value: event.delta },
      }),
    });
  };

  let response = await perform();
  if (response.status === 401) response = await perform(true);

  if (response.status !== 202) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Shopify App Events rejected usage (${response.status}): ${body.slice(0, 500)}`
    );
  }

  await prisma.billingUsageEvent.update({
    where: { id: event.id },
    data: {
      status: "ACCEPTED",
      attempts: { increment: 1 },
      acceptedAt: new Date(),
      lastError: null,
    },
  });
}

async function flushPendingCycleEvents(cycleId: string): Promise<string | null> {
  const events = await prisma.billingUsageEvent.findMany({
    where: { cycleId, status: "PENDING" },
    include: {
      cycle: { select: { shopifyShopGid: true, meterHandle: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  for (const event of events) {
    try {
      await sendEvent(event);
    } catch (error) {
      const message = (error as Error).message;
      await prisma.billingUsageEvent.update({
        where: { id: event.id },
        data: { attempts: { increment: 1 }, lastError: message },
      });
      log.warn(`Usage event ${event.idempotencyKey} remains pending: ${message}`);
      return message;
    }
  }

  return null;
}

async function createUsageDelta(
  shopDomain: string,
  shopifyShopGid: string,
  meterHandle: string,
  cycleStart: Date,
  cycleEnd: Date,
  activeProductCount: number
) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${shopDomain}))`;

          const cycle = await tx.billingUsageCycle.upsert({
            where: {
              shopDomain_cycleStart_meterHandle: {
                shopDomain,
                cycleStart,
                meterHandle,
              },
            },
            update: { cycleEnd, shopifyShopGid },
            create: {
              shopDomain,
              shopifyShopGid,
              meterHandle,
              cycleStart,
              cycleEnd,
            },
          });

          const delta = calculateUsageDelta(
            activeProductCount,
            cycle.reportedQuantity
          );
          if (delta === 0) return { cycleId: cycle.id, delta: 0 };

          await tx.billingUsageEvent.create({
            data: {
              cycleId: cycle.id,
              idempotencyKey: `ap_${randomUUID()}`,
              delta,
              activeProductCount,
            },
          });
          await tx.billingUsageCycle.update({
            where: { id: cycle.id },
            data: { reportedQuantity: activeProductCount },
          });

          return { cycleId: cycle.id, delta };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
      );
    } catch (error) {
      if (
        attempt < 2 &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034"
      ) {
        continue;
      }
      throw error;
    }
  }

  throw new Error("Could not serialize Shopify usage reconciliation");
}

/**
 * Reconcile the active destination-product snapshot with Shopify App Pricing.
 * This intentionally runs only on merchant/app activity; quiet cycles are not
 * billed, per the selected product policy.
 */
export async function reconcileAppPricingUsage(
  shopDomain: string
): Promise<UsageReconcileResult> {
  let activeProductCount = 0;

  try {
    activeProductCount = await countActiveDestinationProducts(shopDomain);
    await updateCachedProductCount(shopDomain, activeProductCount);

    const subscription = await prisma.subscription.findUnique({
      where: { shopDomain },
    });

    if (!subscription?.shopifyShopGid) {
      return {
        activeProductCount,
        reportedDelta: 0,
        skippedReason: "Shopify shop ID is not cached yet",
        warning: null,
      };
    }
    if (
      subscription.usageMeterHandle !== ACTIVE_PRODUCTS_METER_HANDLE ||
      !subscription.currentPeriodStart ||
      !subscription.currentPeriodEnd
    ) {
      return {
        activeProductCount,
        reportedDelta: 0,
        skippedReason: subscription.trialEndsAt
          ? "Usage is not reported while the plan is in trial"
          : "The active plan does not include the configured product meter",
        warning: null,
      };
    }
    const now = Date.now();
    if (
      now < subscription.currentPeriodStart.getTime() ||
      now >= subscription.currentPeriodEnd.getTime()
    ) {
      return {
        activeProductCount,
        reportedDelta: 0,
        skippedReason: "The cached Shopify billing cycle needs to be refreshed",
        warning: null,
      };
    }

    const created = await createUsageDelta(
      shopDomain,
      subscription.shopifyShopGid,
      subscription.usageMeterHandle,
      subscription.currentPeriodStart,
      subscription.currentPeriodEnd,
      activeProductCount
    );
    const warning = await flushPendingCycleEvents(created.cycleId);

    return {
      activeProductCount,
      reportedDelta: created.delta,
      skippedReason: null,
      warning,
    };
  } catch (error) {
    const warning = (error as Error).message;
    log.warn(`Usage reconciliation failed for ${shopDomain}: ${warning}`);
    return {
      activeProductCount,
      reportedDelta: 0,
      skippedReason: null,
      warning,
    };
  }
}

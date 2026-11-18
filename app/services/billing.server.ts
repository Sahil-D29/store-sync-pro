import type { BillingPlan, SubscriptionStatus } from "@prisma/client";
import prisma from "../db.server";
import { createShopifyAdminHttpError } from "../utils/shopify-api-error.server";

export const BILLING_PLANS = {
  FREE: {
    name: "Free",
    price: 0,
    productLimit: 50,
    trialDays: 0,
  },
  BASIC: {
    name: "Basic",
    price: 5,
    productLimit: 200,
    trialDays: 7,
  },
  PRO: {
    name: "Pro",
    price: 15,
    productLimit: 500,
    trialDays: 7,
  },
  ENTERPRISE: {
    name: "Enterprise",
    price: 50,
    productLimit: Infinity,
    trialDays: 7,
  },
} as const;

export const ACTIVE_PRODUCTS_METER_HANDLE =
  process.env.SHOPIFY_USAGE_METER_HANDLE || "active_synced_products";

const GET_SHOPIFY_BILLING_CONTEXT_QUERY = `#graphql
  query ShopifyBillingContext {
    shop {
      id
      myshopifyDomain
    }
    currentAppInstallation {
      app {
        id
      }
    }
  }
`;

const GET_ADMIN_ACTIVE_SUBSCRIPTIONS_QUERY = `#graphql
  query AdminActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        createdAt
        currentPeriodEnd
        trialDays
      }
    }
  }
`;

const GET_ACTIVE_APP_PRICING_SUBSCRIPTION_QUERY = `#graphql
  query ActiveSubscription($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      billingPeriod
      cancelAtEndOfCycle
      trialEndsAt
      currentBillingCycle {
        startTime
        endTime
      }
      items {
        handle
        description
        price {
          __typename
          active
          currency
          ... on FlatRatePrice {
            amount
          }
          ... on TieredPrice {
            tiersMode
            tiers {
              upTo
              amountPerUnit
              amount
            }
          }
        }
        usage {
          quantity
          cost {
            amount
            currencyCode
          }
        }
      }
      legacySubscriptionId
    }
  }
`;

const PLAN_HANDLE_ENV_KEYS: Record<BillingPlan, string> = {
  FREE: "SHOPIFY_PLAN_HANDLE_FREE",
  BASIC: "SHOPIFY_PLAN_HANDLE_BASIC",
  PRO: "SHOPIFY_PLAN_HANDLE_PRO",
  ENTERPRISE: "SHOPIFY_PLAN_HANDLE_ENTERPRISE",
};

type ShopifyAdminClient = {
  graphql: (q: string, options?: any) => Promise<Response>;
};

type ShopifyBillingContext = {
  shopId: string;
  shopDomain: string;
  appId: string;
};

export type PartnerSubscriptionItem = {
  handle?: string | null;
  description?: string | null;
  price?: {
    __typename?: string | null;
    active?: boolean | null;
    currency?: string | null;
    amount?: string | null;
    tiersMode?: string | null;
    tiers?: Array<{
      upTo?: string | null;
      amountPerUnit?: string | null;
      amount?: string | null;
    }> | null;
  } | null;
  usage?: {
    quantity?: string | null;
    cost?: {
      amount?: string | null;
      currencyCode?: string | null;
    } | null;
  } | null;
};

type PartnerActiveSubscription = {
  trialEndsAt?: string | null;
  cancelAtEndOfCycle?: boolean | null;
  currentBillingCycle?: {
    startTime?: string | null;
    endTime?: string | null;
  } | null;
  items?: PartnerSubscriptionItem[] | null;
  legacySubscriptionId?: string | null;
};

type AdminActiveSubscription = {
  id: string;
  name?: string | null;
  status?: string | null;
  createdAt?: string | null;
  currentPeriodEnd?: string | null;
  trialDays?: number | null;
};

type SyncResult = {
  subscription: Awaited<ReturnType<typeof getSubscription>>;
  warning: string | null;
  pricing: ShopifyPricingDetails | null;
};

export type ShopifyPricingDetails = {
  shopId: string;
  planHandle: string | null;
  planDisplayName: string;
  recurringAmount: string | null;
  recurringCurrency: string | null;
  meterHandle: string | null;
  usageQuantity: string | null;
  usageCostAmount: string | null;
  usageCostCurrency: string | null;
  cycleStart: Date | null;
  cycleEnd: Date | null;
  trialEndsAt: Date | null;
};

function productLimitForPlan(plan: BillingPlan): number {
  return plan === "ENTERPRISE" ? 999999999 : BILLING_PLANS[plan].productLimit;
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function hasPartnerApiCredentials(): boolean {
  return Boolean(
    process.env.SHOPIFY_PARTNER_ORG_ID &&
      process.env.SHOPIFY_PARTNER_ACCESS_TOKEN
  );
}

function appPricingConfigWarning(): string | null {
  const missingRequired = [
    "SHOPIFY_PARTNER_ORG_ID",
    "SHOPIFY_PARTNER_ACCESS_TOKEN",
  ].filter((key) => !process.env[key]);

  if (missingRequired.length > 0) {
    return `Shopify App Pricing sync is not fully configured. Missing ${missingRequired.join(
      ", "
    )}.`;
  }

  const missingPlanHandles = Object.values(PLAN_HANDLE_ENV_KEYS).filter(
    (key) => !process.env[key]
  );
  const missingOptional = [
    !process.env.SHOPIFY_APP_HANDLE ? "SHOPIFY_APP_HANDLE" : null,
    ...missingPlanHandles,
  ].filter(Boolean);

  if (missingOptional.length > 0) {
    return `Shopify App Pricing is using fallback plan mapping. Set ${missingOptional.join(
      ", "
    )} for exact App Store review behavior.`;
  }

  return null;
}

export function getShopifyAppPricingConfigWarning(): string | null {
  return appPricingConfigWarning();
}

function getManagedPricingUrl(shopDomain: string): string {
  const shopHandle = shopDomain.replace(/\.myshopify\.com$/, "");
  const appHandle = process.env.SHOPIFY_APP_HANDLE || "store-sync-auto";
  return `https://admin.shopify.com/store/${shopHandle}/charges/${appHandle}/pricing_plans`;
}

export function getShopifyManagedPricingUrl(shopDomain: string): string {
  return getManagedPricingUrl(shopDomain);
}

function normalizePlanHandle(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase();
}

function planFromConfiguredHandle(handle: string | null | undefined): BillingPlan | null {
  const normalized = normalizePlanHandle(handle);
  if (!normalized) return null;

  for (const [plan, envKey] of Object.entries(PLAN_HANDLE_ENV_KEYS) as Array<
    [BillingPlan, string]
  >) {
    if (normalizePlanHandle(process.env[envKey]) === normalized) {
      return plan;
    }
  }

  return null;
}

function planFromFallbackText(value: string | null | undefined): BillingPlan | null {
  const normalized = normalizePlanHandle(value);
  if (!normalized) return null;

  if (normalized.includes("enterprise")) return "ENTERPRISE";
  if (normalized.includes("basic")) return "BASIC";
  if (/(^|[-_\s])pro($|[-_\s])/.test(normalized) || normalized.includes("professional")) {
    return "PRO";
  }
  if (normalized.includes("free")) return "FREE";

  return null;
}

function planFromShopifyPricing(
  handle: string | null | undefined,
  description?: string | null
): BillingPlan | null {
  return (
    planFromConfiguredHandle(handle) ||
    planFromFallbackText(handle) ||
    planFromFallbackText(description)
  );
}

function statusFromPartnerSubscription(
  subscription: PartnerActiveSubscription
): SubscriptionStatus {
  const trialEndsAt = parseDate(subscription.trialEndsAt);
  if (trialEndsAt && trialEndsAt.getTime() > Date.now()) {
    return "TRIAL";
  }

  return "ACTIVE";
}

function statusFromAdminSubscription(
  subscription: AdminActiveSubscription
): SubscriptionStatus {
  if (subscription.status === "FROZEN") return "FROZEN";
  if (["CANCELLED", "DECLINED", "EXPIRED"].includes(subscription.status || "")) {
    return "CANCELLED";
  }

  const createdAt = parseDate(subscription.createdAt);
  const trialEndsAt =
    createdAt && subscription.trialDays && subscription.trialDays > 0
      ? new Date(
          createdAt.getTime() + subscription.trialDays * 24 * 60 * 60 * 1000
        )
      : null;

  if (trialEndsAt && trialEndsAt.getTime() > Date.now()) {
    return "TRIAL";
  }

  return "ACTIVE";
}

async function getShopifyBillingContext(
  admin: ShopifyAdminClient,
  shopDomain: string
): Promise<ShopifyBillingContext> {
  const response = await admin.graphql(GET_SHOPIFY_BILLING_CONTEXT_QUERY);
  if (!response.ok) {
    throw createShopifyAdminHttpError(response, {
      shopDomain,
      apiSurface: "admin_graphql",
      operation: "billing_context",
    });
  }

  const result = await response.json();
  if (result?.errors?.length) {
    throw new Error(
      result.errors.map((error: { message?: string }) => error.message).join("; ")
    );
  }

  const shop = result?.data?.shop;
  const app = result?.data?.currentAppInstallation?.app;

  if (!shop?.id || !shop?.myshopifyDomain || !app?.id) {
    throw new Error("Shopify billing context response was incomplete");
  }

  return {
    shopId: shop.id,
    shopDomain: shop.myshopifyDomain,
    appId: app.id,
  };
}

async function queryPartnerActiveSubscription(
  context: ShopifyBillingContext
): Promise<PartnerActiveSubscription | null> {
  const orgId = process.env.SHOPIFY_PARTNER_ORG_ID;
  const accessToken = process.env.SHOPIFY_PARTNER_ACCESS_TOKEN;

  if (!orgId || !accessToken) {
    throw new Error("Shopify Partner API credentials are not configured");
  }

  const response = await fetch(
    `https://partners.shopify.com/${orgId}/api/2026-07/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken,
      },
      body: JSON.stringify({
        query: GET_ACTIVE_APP_PRICING_SUBSCRIPTION_QUERY,
        variables: {
          appId: context.appId,
          shopId: context.shopId,
        },
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`Partner API billing query failed with ${response.status}`);
  }

  const result = await response.json();
  if (result?.errors?.length) {
    throw new Error(
      result.errors.map((error: { message?: string }) => error.message).join("; ")
    );
  }

  return result?.data?.activeSubscription || null;
}

async function queryAdminActiveSubscriptions(
  admin: ShopifyAdminClient,
  shopDomain: string
): Promise<AdminActiveSubscription[]> {
  const response = await admin.graphql(GET_ADMIN_ACTIVE_SUBSCRIPTIONS_QUERY);
  if (!response.ok) {
    throw createShopifyAdminHttpError(response, {
      shopDomain,
      apiSurface: "admin_graphql",
      operation: "billing_active_subscriptions",
    });
  }

  const result = await response.json();
  if (result?.errors?.length) {
    throw new Error(
      result.errors.map((error: { message?: string }) => error.message).join("; ")
    );
  }

  const subscriptions =
    result?.data?.currentAppInstallation?.activeSubscriptions;

  return Array.isArray(subscriptions) ? subscriptions : [];
}

function activeSubscriptionPlan(
  subscription: PartnerActiveSubscription,
  planHandleHint?: string | null
): { plan: BillingPlan | null; planHandle: string | null } {
  const items = subscription.items || [];
  // A combined plan contains both the recurring plan item and a TieredPrice
  // usage meter. Never treat the meter handle as the selected plan handle.
  const activeItem = selectActivePricingItems(items).planItem;

  const planHandle = activeItem?.handle || planHandleHint || null;
  const plan = planFromShopifyPricing(planHandle, activeItem?.description);

  return { plan, planHandle };
}

export function selectActivePricingItems(items: PartnerSubscriptionItem[]) {
  const planItem =
    items.find(
      (item) =>
        item?.price?.active !== false &&
        item?.price?.__typename === "FlatRatePrice"
    ) || items.find((item) => planFromConfiguredHandle(item?.handle)) || null;
  const usageItem =
    items.find(
      (item) =>
        item?.price?.active !== false &&
        item?.price?.__typename === "TieredPrice" &&
        item?.handle === ACTIVE_PRODUCTS_METER_HANDLE
    ) || null;

  return { planItem, usageItem };
}

function pricingDetailsFromPartnerSubscription(
  context: ShopifyBillingContext,
  subscription: PartnerActiveSubscription,
  planHandleHint?: string | null
): ShopifyPricingDetails {
  const items = subscription.items || [];
  const { planItem, usageItem } = selectActivePricingItems(items);
  const planHandle = planItem?.handle || planHandleHint || null;
  const mappedPlan = planFromShopifyPricing(planHandle);

  return {
    shopId: context.shopId,
    planHandle,
    planDisplayName:
      planItem?.description ||
      (mappedPlan ? BILLING_PLANS[mappedPlan].name : null) ||
      "Current plan",
    recurringAmount: planItem?.price?.amount || null,
    recurringCurrency: planItem?.price?.currency || null,
    meterHandle: usageItem?.handle || null,
    usageQuantity: usageItem?.usage?.quantity || null,
    usageCostAmount: usageItem?.usage?.cost?.amount || null,
    usageCostCurrency:
      usageItem?.usage?.cost?.currencyCode ||
      usageItem?.price?.currency ||
      null,
    cycleStart: parseDate(subscription.currentBillingCycle?.startTime),
    cycleEnd: parseDate(subscription.currentBillingCycle?.endTime),
    trialEndsAt: parseDate(subscription.trialEndsAt),
  };
}

function adminSubscriptionPlan(
  subscription: AdminActiveSubscription,
  planHandleHint?: string | null
): { plan: BillingPlan | null; planHandle: string | null } {
  const planHandle = planHandleHint || subscription.name || null;
  const plan = planFromShopifyPricing(planHandle, subscription.name);
  return { plan, planHandle };
}

async function upsertFreeSubscription(
  shopDomain: string,
  context?: ShopifyBillingContext
) {
  return prisma.subscription.upsert({
    where: { shopDomain },
    update: {
      plan: "FREE",
      productLimit: BILLING_PLANS.FREE.productLimit,
      shopifyChargeGid: null,
      shopifyShopGid: context?.shopId || null,
      shopifyAppGid: context?.appId || null,
      planHandle: process.env.SHOPIFY_PLAN_HANDLE_FREE || "free",
      planDisplayName: "Free",
      recurringAmount: "0",
      recurringCurrency: "USD",
      usageMeterHandle: null,
      usageQuantity: null,
      usageCostAmount: null,
      usageCostCurrency: null,
      status: "ACTIVE",
      trialEndsAt: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      lastSyncedAt: new Date(),
    },
    create: {
      shopDomain,
      plan: "FREE",
      productLimit: BILLING_PLANS.FREE.productLimit,
      shopifyShopGid: context?.shopId || null,
      shopifyAppGid: context?.appId || null,
      planHandle: process.env.SHOPIFY_PLAN_HANDLE_FREE || "free",
      planDisplayName: "Free",
      recurringAmount: "0",
      recurringCurrency: "USD",
      status: "ACTIVE",
      lastSyncedAt: new Date(),
    },
  });
}

async function syncSubscriptionFromAdminFallback(
  admin: ShopifyAdminClient,
  shopDomain: string,
  context: ShopifyBillingContext,
  planHandleHint?: string | null
): Promise<SyncResult> {
  if (planFromShopifyPricing(planHandleHint) === "FREE") {
    const subscription = await upsertFreeSubscription(shopDomain, context);
    return { subscription, warning: null, pricing: null };
  }

  const activeSubscriptions = await queryAdminActiveSubscriptions(
    admin,
    shopDomain
  );

  if (activeSubscriptions.length === 0) {
    const subscription = await upsertFreeSubscription(shopDomain, context);
    return { subscription, warning: null, pricing: null };
  }

  const activeSubscription = activeSubscriptions[0];
  const { plan, planHandle } = adminSubscriptionPlan(
    activeSubscription,
    planHandleHint
  );

  if (!plan) {
    const subscription = await getSubscription(shopDomain);
    return {
      subscription,
      warning:
        "Couldn't map the current Shopify pricing plan. Reload after Shopify finishes updating the subscription.",
      pricing: null,
    };
  }

  const subscription = await prisma.subscription.upsert({
    where: { shopDomain },
    update: {
      plan,
      productLimit: productLimitForPlan(plan),
      shopifyChargeGid: activeSubscription.id,
      shopifyShopGid: context.shopId,
      shopifyAppGid: context.appId,
      planHandle,
      planDisplayName: activeSubscription.name || BILLING_PLANS[plan].name,
      status: statusFromAdminSubscription(activeSubscription),
      trialEndsAt: null,
      currentPeriodEnd: parseDate(activeSubscription.currentPeriodEnd),
      lastSyncedAt: new Date(),
    },
    create: {
      shopDomain,
      plan,
      productLimit: productLimitForPlan(plan),
      shopifyChargeGid: activeSubscription.id,
      shopifyShopGid: context.shopId,
      shopifyAppGid: context.appId,
      planHandle,
      planDisplayName: activeSubscription.name || BILLING_PLANS[plan].name,
      status: statusFromAdminSubscription(activeSubscription),
      trialEndsAt: null,
      currentPeriodEnd: parseDate(activeSubscription.currentPeriodEnd),
      lastSyncedAt: new Date(),
    },
  });

  return { subscription, warning: null, pricing: null };
}

/**
 * Reconcile local subscription state with Shopify App Pricing.
 *
 * Shopify App Pricing changes happen on Shopify's hosted pricing page. The
 * Partner API activeSubscription query is the source of truth; a null active
 * subscription means the merchant is on the Free plan.
 */
export async function syncSubscriptionFromShopifyWithStatus(
  admin: ShopifyAdminClient,
  shopDomain: string,
  planHandleHint?: string | null
): Promise<SyncResult> {
  const configWarning = appPricingConfigWarning();

  try {
    const context = await getShopifyBillingContext(admin, shopDomain);

    if (!hasPartnerApiCredentials()) {
      console.warn(
        "[Billing] Partner API credentials missing; using Shopify Admin subscription fallback."
      );
      return syncSubscriptionFromAdminFallback(
        admin,
        shopDomain,
        context,
        planHandleHint
      );
    }

    const activeSubscription = await queryPartnerActiveSubscription(context);

    if (!activeSubscription) {
      const subscription = await upsertFreeSubscription(shopDomain, context);
      return { subscription, warning: configWarning, pricing: null };
    }

    const existing = await prisma.subscription.findUnique({
      where: { shopDomain },
    });
    const effectivePlanHandleHint = planHandleHint || existing?.planHandle;
    const { plan, planHandle } = activeSubscriptionPlan(
      activeSubscription,
      effectivePlanHandleHint
    );
    const pricing = pricingDetailsFromPartnerSubscription(
      context,
      activeSubscription,
      effectivePlanHandleHint
    );
    // The enum is retained for backwards compatibility, but display and usage
    // behavior now come from Shopify. New Partner plans therefore do not need
    // an application deploy before they can be shown to merchants.
    const localPlan = plan || existing?.plan || "FREE";

    const trialEndsAt = parseDate(activeSubscription.trialEndsAt);
    const currentPeriodStart = parseDate(
      activeSubscription.currentBillingCycle?.startTime
    );
    const currentPeriodEnd = parseDate(
      activeSubscription.currentBillingCycle?.endTime
    );
    const status = statusFromPartnerSubscription(activeSubscription);

    const subscription = await prisma.subscription.upsert({
      where: { shopDomain },
      update: {
        plan: localPlan,
        productLimit: productLimitForPlan(localPlan),
        shopifyChargeGid: activeSubscription.legacySubscriptionId || null,
        shopifyShopGid: context.shopId,
        shopifyAppGid: context.appId,
        planHandle,
        planDisplayName: pricing.planDisplayName,
        recurringAmount: pricing.recurringAmount,
        recurringCurrency: pricing.recurringCurrency,
        usageMeterHandle: pricing.meterHandle,
        usageQuantity: pricing.usageQuantity,
        usageCostAmount: pricing.usageCostAmount,
        usageCostCurrency: pricing.usageCostCurrency,
        status,
        trialEndsAt,
        currentPeriodStart,
        currentPeriodEnd,
        lastSyncedAt: new Date(),
      },
      create: {
        shopDomain,
        plan: localPlan,
        productLimit: productLimitForPlan(localPlan),
        shopifyChargeGid: activeSubscription.legacySubscriptionId || null,
        shopifyShopGid: context.shopId,
        shopifyAppGid: context.appId,
        planHandle,
        planDisplayName: pricing.planDisplayName,
        recurringAmount: pricing.recurringAmount,
        recurringCurrency: pricing.recurringCurrency,
        usageMeterHandle: pricing.meterHandle,
        usageQuantity: pricing.usageQuantity,
        usageCostAmount: pricing.usageCostAmount,
        usageCostCurrency: pricing.usageCostCurrency,
        status,
        trialEndsAt,
        currentPeriodStart,
        currentPeriodEnd,
        lastSyncedAt: new Date(),
      },
    });

    return {
      subscription,
      warning:
        configWarning ||
        (!plan
          ? "The active Shopify plan is not mapped to a legacy local tier, but Shopify pricing and usage remain active."
          : null),
      pricing,
    };
  } catch (e) {
    console.warn(
      "[Billing] Shopify App Pricing sync failed; keeping local subscription:",
      (e as Error).message
    );
    const subscription = await getSubscription(shopDomain);
    return {
      subscription,
      warning:
        configWarning ||
        "Couldn't confirm your current Shopify App Pricing subscription right now. Reload this page after returning from Shopify billing.",
      pricing: null,
    };
  }
}

export async function syncSubscriptionFromShopify(
  admin: ShopifyAdminClient,
  shopDomain: string,
  planHandleHint?: string | null
) {
  const result = await syncSubscriptionFromShopifyWithStatus(
    admin,
    shopDomain,
    planHandleHint
  );
  return result.subscription;
}

/**
 * Read the locally cached plan for surfaces that cannot query Shopify directly.
 */
export async function getSubscription(shopDomain: string) {
  let subscription = await prisma.subscription.findUnique({
    where: { shopDomain },
  });

  if (!subscription) {
    subscription = await prisma.subscription.create({
      data: {
        shopDomain,
        plan: "FREE",
        productLimit: BILLING_PLANS.FREE.productLimit,
        status: "ACTIVE",
      },
    });
  }

  return subscription;
}

/**
 * Check if shop can sync more products based on their cached Shopify App
 * Pricing plan.
 */
export async function checkProductLimit(
  shopDomain: string,
  additionalCount = 1
): Promise<{
  allowed: boolean;
  currentCount: number;
  limit: number;
  plan: BillingPlan;
}> {
  const subscription = await getSubscription(shopDomain);

  const usage = await prisma.usageTracker.upsert({
    where: { shopDomain },
    update: {},
    create: { shopDomain, syncedProductCount: 0 },
  });

  return {
    allowed:
      usage.syncedProductCount + additionalCount <= subscription.productLimit,
    currentCount: usage.syncedProductCount,
    limit: subscription.productLimit,
    plan: subscription.plan,
  };
}

/**
 * Increment synced product count
 */
export async function incrementProductCount(
  shopDomain: string,
  count = 1
): Promise<void> {
  await prisma.usageTracker.upsert({
    where: { shopDomain },
    update: {
      syncedProductCount: { increment: count },
      lastCountedAt: new Date(),
    },
    create: {
      shopDomain,
      syncedProductCount: count,
    },
  });
}

/**
 * Recalculate synced product count from ProductMapping table
 */
export async function recalculateProductCount(
  shopDomain: string
): Promise<number> {
  const count = await prisma.productMapping.count({
    where: {
      sourceStore: { shopDomain },
      status: "SYNCED",
    },
  });

  await prisma.usageTracker.upsert({
    where: { shopDomain },
    update: { syncedProductCount: count, lastCountedAt: new Date() },
    create: { shopDomain, syncedProductCount: count },
  });

  return count;
}

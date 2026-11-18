import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useLoaderData, useRouteError } from "@remix-run/react";
import {
  Page,
  Card,
  BlockStack,
  Text,
  InlineStack,
  Badge,
  Button,
  Divider,
  Banner,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import {
  getShopifyManagedPricingUrl,
  syncSubscriptionFromShopifyWithStatus,
} from "../services/billing.server";
import { reconcileAppPricingUsage } from "../services/app-pricing-usage.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shopDomain = session.shop;
  const url = new URL(request.url);
  const planHandleHint = url.searchParams.get("plan_handle");

  const managedPricingUrl = getShopifyManagedPricingUrl(shopDomain);

  try {
    const { subscription, warning, pricing } = await syncSubscriptionFromShopifyWithStatus(
      admin,
      shopDomain,
      planHandleHint
    );
    const usage = await reconcileAppPricingUsage(shopDomain);

    return json({
      subscription: {
        status: subscription.status,
        trialEndsAt: subscription.trialEndsAt?.toISOString() || null,
        planName:
          pricing?.planDisplayName ||
          subscription.planDisplayName ||
          subscription.plan,
        recurringAmount:
          pricing?.recurringAmount || subscription.recurringAmount || null,
        recurringCurrency:
          pricing?.recurringCurrency || subscription.recurringCurrency || null,
        meterHandle:
          pricing?.meterHandle || subscription.usageMeterHandle || null,
        usageQuantity:
          pricing?.usageQuantity || subscription.usageQuantity || null,
        usageCostAmount:
          pricing?.usageCostAmount || subscription.usageCostAmount || null,
        usageCostCurrency:
          pricing?.usageCostCurrency || subscription.usageCostCurrency || null,
        cycleEnd:
          pricing?.cycleEnd?.toISOString() ||
          subscription.currentPeriodEnd?.toISOString() ||
          null,
      },
      usage: {
        activeProductCount: usage.activeProductCount,
        warning: usage.warning,
        skippedReason: usage.skippedReason,
      },
      managedPricingUrl,
      loadError: warning,
    });
  } catch (e) {
    console.error("[Billing] Loader DB error:", (e as Error).message);
    // Degrade gracefully to a default Free view so the page still renders.
    return json({
      subscription: {
        status: "ACTIVE",
        trialEndsAt: null,
        planName: "Current plan",
        recurringAmount: null,
        recurringCurrency: null,
        meterHandle: null,
        usageQuantity: null,
        usageCostAmount: null,
        usageCostCurrency: null,
        cycleEnd: null,
      },
      usage: {
        activeProductCount: 0,
        warning: null,
        skippedReason: null,
      },
      managedPricingUrl,
      loadError:
        "Couldn't load your current subscription right now (temporary connection issue). Plan changes may be unavailable until you reload.",
    });
  }
};

export default function BillingPage() {
  const { subscription, usage, loadError, managedPricingUrl } = useLoaderData<typeof loader>();

  // Break out of the embedded iframe to Shopify's managed pricing page.
  // App Bridge intercepts window.open(..., "_top") and navigates the admin.
  const goToManagedPricing = () => {
    if (typeof window !== "undefined") {
      window.open(managedPricingUrl, "_top");
    }
  };

  return (
    <Page>
      <TitleBar title="Billing & Plans" />
      <BlockStack gap="500">
        {loadError && (
          <Banner tone="warning" title="Temporary issue">
            <p>{loadError}</p>
          </Banner>
        )}
        {usage.warning && (
          <Banner tone="warning" title="Usage reporting is pending">
            <p>
              Product syncing is continuing normally. Shopify usage will be
              retried the next time this app is active.
            </p>
          </Banner>
        )}
        <Banner tone="info">
          <p>
            Shopify is the source of truth for plan prices, allowances, trials,
            and usage charges. Manage plans on Shopify's secure pricing page.
          </p>
        </Banner>
        {/* Current Plan */}
        <Card>
          <BlockStack gap="400">
            <Text as="h2" variant="headingMd">
              Current Plan
            </Text>
            <InlineStack gap="300" blockAlign="center">
              <Text as="p" variant="headingLg">
                {subscription.planName}
              </Text>
              <Badge tone={subscription.status === "ACTIVE" || subscription.status === "TRIAL" ? "success" : "attention"}>
                {subscription.status}
              </Badge>
              {subscription.trialEndsAt && (
                <Text as="span" variant="bodySm" tone="subdued">
                  Trial ends{" "}
                  {new Date(subscription.trialEndsAt).toLocaleDateString()}
                </Text>
              )}
            </InlineStack>

            <Divider />

            <BlockStack gap="200">
              <InlineStack align="space-between">
                <Text as="span" variant="bodyMd">
                  Active destination products
                </Text>
                <Text as="span" variant="bodyMd" fontWeight="semibold">
                  {usage.activeProductCount}
                </Text>
              </InlineStack>
              {subscription.recurringAmount && (
                <InlineStack align="space-between">
                  <Text as="span" variant="bodyMd">
                    Recurring subscription
                  </Text>
                  <Text as="span" variant="bodyMd" fontWeight="semibold">
                    {subscription.recurringCurrency || "USD"} {subscription.recurringAmount}
                  </Text>
                </InlineStack>
              )}
              {subscription.meterHandle ? (
                <>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Shopify usage this cycle
                    </Text>
                    <Text as="span" variant="bodyMd" fontWeight="semibold">
                      {subscription.usageQuantity || "0"} products
                    </Text>
                  </InlineStack>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Current usage charge
                    </Text>
                    <Text as="span" variant="bodyMd" fontWeight="semibold">
                      {subscription.usageCostCurrency || "USD"} {subscription.usageCostAmount || "0.00"}
                    </Text>
                  </InlineStack>
                </>
              ) : (
                <Text as="p" variant="bodySm" tone="subdued">
                  {usage.skippedReason || "This plan has no product usage meter."}
                </Text>
              )}
              {subscription.cycleEnd && (
                <Text as="p" variant="bodySm" tone="subdued">
                  Current billing cycle ends {new Date(subscription.cycleEnd).toLocaleDateString()}.
                </Text>
              )}
            </BlockStack>
          </BlockStack>
        </Card>

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Change or review your plan
            </Text>
            <Text as="p" variant="bodyMd" tone="subdued">
              Shopify displays the latest published plans and confirms any
              recurring or usage charges before applying your selection.
            </Text>
            <Button variant="primary" onClick={goToManagedPricing}>
              Manage plans on Shopify
            </Button>
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  return (
    <Page>
      <TitleBar title="Billing & Plans" />
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">
            Something went wrong
          </Text>
          <Text as="p" tone="subdued">
            {error instanceof Error ? error.message : "Unexpected error loading billing."}
          </Text>
          <Button url="/app/billing">Reload page</Button>
        </BlockStack>
      </Card>
    </Page>
  );
}

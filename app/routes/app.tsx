import type { HeadersFunction, LoaderFunctionArgs } from "@remix-run/node";
import { Link, Outlet, useLoaderData, useRouteError } from "@remix-run/react";
import { boundary } from "@shopify/shopify-app-remix/server";
import { AppProvider } from "@shopify/shopify-app-remix/react";
import { NavMenu } from "@shopify/app-bridge-react";
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";

import { authenticate } from "../shopify.server";
import {
  getSubscription,
  syncSubscriptionFromShopify,
} from "../services/billing.server";
import { reconcileAppPricingUsage } from "../services/app-pricing-usage.server";
import { getAccountShop } from "../services/store-management.server";

export const links = () => [{ rel: "stylesheet", href: polarisStyles }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // authenticate.admin reads the session from the Prisma-backed session store
  // and is wrapped with DB-restart retry in shopify.server.ts, so a brief
  // Postgres restart no longer surfaces a bare "Application Error" here.
  const { admin, session } = await authenticate.admin(request);
  try {
    const ownerShop = await getAccountShop(session.shop);
    if (ownerShop === session.shop) {
      const cached = await getSubscription(ownerShop);
      const stale =
        !cached.lastSyncedAt ||
        Date.now() - cached.lastSyncedAt.getTime() > 5 * 60 * 1000;
      if (stale) await syncSubscriptionFromShopify(admin, ownerShop);
      await reconcileAppPricingUsage(ownerShop);
    }
  } catch (error) {
    // Billing reporting must never make the embedded app unavailable. Pending
    // usage is retried on the next authenticated activity.
    console.warn(
      "[Billing] App activity reconciliation warning:",
      (error as Error).message
    );
  }
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    <AppProvider isEmbeddedApp apiKey={apiKey}>
      <NavMenu>
        <Link to="/app" rel="home">
          Dashboard
        </Link>
        <Link to="/app/stores">Stores</Link>
        <Link to="/app/sync-rules">Sync Rules</Link>
        <Link to="/app/inventory-sync">Inventory Sync</Link>
        <Link to="/app/price-rules">Price Rules</Link>
        <Link to="/app/collection-mapping">Collections</Link>
        <Link to="/app/analytics">Analytics</Link>
        <Link to="/app/activity">Activity</Link>
        <Link to="/app/retry-dashboard">Retries</Link>
        <Link to="/app/logs">Sync Logs</Link>
        <Link to="/app/billing">Billing</Link>
        <Link to="/app/settings">Settings</Link>
      </NavMenu>
      <Outlet />
    </AppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};

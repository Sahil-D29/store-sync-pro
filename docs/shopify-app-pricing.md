# Shopify App Pricing setup

The application treats Shopify App Pricing as the source of truth. Plan cards,
prices, trials, and allowances are configured in the Partner Dashboard and are
not duplicated in application code.

## Public plans

Configure the existing plans as follows:

| Plan | Included active destination products | Overage |
| --- | ---: | ---: |
| Free | 50 | USD 0.12/product/month |
| Basic | 200 | USD 0.12/product/month |
| Pro | 500 | USD 0.12/product/month |
| Enterprise | Unlimited | None |

For Free, Basic, and Pro, add a fixed usage meter with the exact handle
`active_synced_products`. The handle is case-sensitive. Do not add this meter
to Enterprise. Keep billing monthly, and set each plan's welcome link to
`/app/billing`.

Shopify App Pricing accepts prices in USD. Shopify converts the $0.12 unit
price for merchants billed in another supported currency, so the INR amount is
an estimate rather than a fixed ₹10.

## Production environment

Set the Partner organization ID, Partner API access token, app handle, and each
plan handle documented in `.env.example`. The Partner API client needs the
**Manage apps** permission. `SHOPIFY_USAGE_METER_HANDLE` must stay identical to
the published meter handle.

## Verification

1. Select a metered plan on a development store and approve it at no charge.
2. Return to `/app/billing` and confirm the plan and meter are detected.
3. Create or link a destination product.
4. In the Dev Dashboard, open **Logs**, filter for **App billing event**, and
   confirm an `active_synced_products` event has status `OK`.
5. Delete a synced destination product through the app and confirm a negative
   correction event is accepted.

Usage reconciliation is activity-triggered. A billing cycle with no app visit,
product sync, link, or deletion intentionally produces no usage event.

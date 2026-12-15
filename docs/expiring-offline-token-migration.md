# Expiring offline token rollout

The app now requests expiring Shopify offline tokens and refreshes OAuth store
sessions through `unauthenticated.admin(shopDomain)`. Existing non-expiring
sessions must be exchanged once before Admin API token expiry is enforced in
the Dev Dashboard.

## Production procedure

1. Back up the production database.
2. Deploy the application and run `npm run setup` so the nullable
   `ConnectedStore.accessToken` migration is applied.
3. Pause the web and worker processes to prevent OAuth acquisition or token
   refresh from racing the one-time exchange.
4. From a one-off process with the production `DATABASE_URL`,
   `SHOPIFY_API_KEY`, and `SHOPIFY_API_SECRET`, preview the migration:

   ```powershell
   npm run tokens:migrate:offline -- --dry-run
   ```

5. Migrate sessions sequentially in bounded batches:

   ```powershell
   npm run tokens:migrate:offline -- --batch-size=10
   ```

   The command is resumable. It skips sessions that already have expiry and
   refresh metadata, never logs credentials, and exits non-zero if any shop
   fails. Shopify permits retrying the original non-expiring token to recover
   the same migration credentials for a limited recovery period.

6. Re-run the dry run. It must report zero legacy offline sessions before the
   services are restarted.
7. Restart the web and worker processes, verify source and destination syncs,
   and monitor `shopify_non_expiring_token_rejected` and authentication errors
   through at least one access-token refresh cycle.
8. Turn on **Admin API token expiry** in Shopify Dev Dashboard only after the
   migration and refresh checks pass.

If a shop reports `invalid_subject_token`, have the merchant reopen or
reinstall the app on that shop to acquire a fresh expiring offline session.


import assert from "node:assert/strict";
import test from "node:test";
import {
  exchangeLegacyOfflineToken,
  OFFLINE_ACCESS_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT,
} from "../app/services/offline-token-migration.server";

test("exchanges a legacy offline token for expiring credentials", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const issuedAt = Date.UTC(2026, 11, 15, 12, 0, 0);
  const token = await exchangeLegacyOfflineToken({
    shop: "example.myshopify.com",
    accessToken: "legacy-token",
    clientId: "client-id",
    clientSecret: "client-secret",
    now: () => issuedAt,
    fetchImpl: async (url, init) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(
        JSON.stringify({
          access_token: "expiring-token",
          scope: "read_products,write_products",
          expires_in: 3600,
          refresh_token: "refresh-token",
          refresh_token_expires_in: 7776000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  assert.equal(requestUrl, "https://example.myshopify.com/admin/oauth/access_token");
  assert.equal(requestInit?.method, "POST");
  const body = requestInit?.body as URLSearchParams;
  assert.equal(body.get("grant_type"), TOKEN_EXCHANGE_GRANT);
  assert.equal(body.get("subject_token_type"), OFFLINE_ACCESS_TOKEN_TYPE);
  assert.equal(body.get("requested_token_type"), OFFLINE_ACCESS_TOKEN_TYPE);
  assert.equal(body.get("expiring"), "1");
  assert.equal(body.get("subject_token"), "legacy-token");
  assert.equal(token.accessToken, "expiring-token");
  assert.equal(token.refreshToken, "refresh-token");
  assert.equal(token.expires.getTime(), issuedAt + 3600_000);
  assert.equal(token.refreshTokenExpires.getTime(), issuedAt + 7776000_000);
});

test("retries transient failures", async () => {
  let attempts = 0;
  const token = await exchangeLegacyOfflineToken({
    shop: "retry.myshopify.com",
    accessToken: "legacy-token",
    clientId: "client-id",
    clientSecret: "client-secret",
    maxAttempts: 2,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "server_error" }), {
          status: 500,
        });
      }
      return new Response(
        JSON.stringify({
          access_token: "access",
          expires_in: 3600,
          refresh_token: "refresh",
          refresh_token_expires_in: 7776000,
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(attempts, 2);
  assert.equal(token.accessToken, "access");
});

test("rejects invalid shop domains before sending credentials", async () => {
  let called = false;
  await assert.rejects(
    () =>
      exchangeLegacyOfflineToken({
        shop: "attacker.example.com",
        accessToken: "legacy-token",
        clientId: "client-id",
        clientSecret: "client-secret",
        fetchImpl: async () => {
          called = true;
          return new Response();
        },
      }),
    /Invalid myshopify\.com domain/
  );
  assert.equal(called, false);
});


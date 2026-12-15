export const TOKEN_EXCHANGE_GRANT =
  "urn:ietf:params:oauth:grant-type:token-exchange";
export const OFFLINE_ACCESS_TOKEN_TYPE =
  "urn:shopify:params:oauth:token-type:offline-access-token";

export type ExpiringOfflineToken = {
  accessToken: string;
  scope: string | null;
  expires: Date;
  refreshToken: string;
  refreshTokenExpires: Date;
};

type ExchangeOptions = {
  shop: string;
  accessToken: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxAttempts?: number;
};

class TokenExchangeError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = "TokenExchangeError";
    this.status = status;
    this.retryable = retryable;
  }
}

function sanitizeShop(shop: string): string {
  const normalized = shop.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(normalized)) {
    throw new TokenExchangeError("Invalid myshopify.com domain", null, false);
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value) {
    throw new TokenExchangeError(
      `Shopify token exchange response is missing ${key}`,
      null,
      false
    );
  }
  return value;
}

function requiredSeconds(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TokenExchangeError(
      `Shopify token exchange response has invalid ${key}`,
      null,
      false
    );
  }
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function exchangeLegacyOfflineToken({
  shop,
  accessToken,
  clientId,
  clientSecret,
  fetchImpl = fetch,
  now = Date.now,
  maxAttempts = 3,
}: ExchangeOptions): Promise<ExpiringOfflineToken> {
  const normalizedShop = sanitizeShop(shop);
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: clientId,
    client_secret: clientSecret,
    subject_token: accessToken,
    subject_token_type: OFFLINE_ACCESS_TOKEN_TYPE,
    requested_token_type: OFFLINE_ACCESS_TOKEN_TYPE,
    expiring: "1",
  });

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(
        `https://${normalizedShop}/admin/oauth/access_token`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body,
        }
      );
      const responseBody: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const errorCode =
          isRecord(responseBody) && typeof responseBody.error === "string"
            ? responseBody.error
            : "unknown_error";
        const retryable = response.status === 429 || response.status >= 500;
        throw new TokenExchangeError(
          `Shopify token exchange failed (${response.status}, ${errorCode})`,
          response.status,
          retryable
        );
      }
      if (!isRecord(responseBody)) {
        throw new TokenExchangeError(
          "Shopify token exchange returned an invalid response",
          response.status,
          false
        );
      }

      const issuedAt = now();
      const expiresIn = requiredSeconds(responseBody, "expires_in");
      const refreshExpiresIn = requiredSeconds(
        responseBody,
        "refresh_token_expires_in"
      );
      return {
        accessToken: requiredString(responseBody, "access_token"),
        scope:
          typeof responseBody.scope === "string" ? responseBody.scope : null,
        expires: new Date(issuedAt + expiresIn * 1000),
        refreshToken: requiredString(responseBody, "refresh_token"),
        refreshTokenExpires: new Date(
          issuedAt + refreshExpiresIn * 1000
        ),
      };
    } catch (error) {
      lastError = error;
      const retryable =
        !(error instanceof TokenExchangeError) || error.retryable;
      if (!retryable || attempt === maxAttempts) throw error;
      await delay(250 * 2 ** (attempt - 1));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Shopify token exchange failed");
}


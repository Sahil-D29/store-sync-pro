-- OAuth credentials are owned by the Shopify Session table. Making this
-- legacy field nullable prevents refreshed tokens from being copied here.
ALTER TABLE "ConnectedStore" ALTER COLUMN "accessToken" DROP NOT NULL;


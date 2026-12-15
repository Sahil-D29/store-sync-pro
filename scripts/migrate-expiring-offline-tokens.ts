import prisma from "../app/db.server";
import { exchangeLegacyOfflineToken } from
  "../app/services/offline-token-migration.server";

function readPositiveInteger(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const argument = process.argv.slice(2).find((value) => value.startsWith(prefix));
  if (!argument) return fallback;
  const value = Number(argument.slice(prefix.length));
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return value;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const batchSize = readPositiveInteger("batch-size", 10);
  const unsupported = process.argv
    .slice(2)
    .filter(
      (value) =>
        value !== "--dry-run" && !value.startsWith("--batch-size=")
    );
  if (unsupported.length) {
    throw new Error(`Unsupported argument: ${unsupported[0]}`);
  }

  const sessions = await prisma.session.findMany({
    where: {
      isOnline: false,
      expires: null,
      refreshToken: null,
    },
    orderBy: { id: "asc" },
  });

  console.log(
    `[OfflineTokenMigration] ${sessions.length} legacy offline session(s) found` +
      (dryRun ? " (dry run)" : "")
  );
  if (dryRun || sessions.length === 0) return;

  const clientId = process.env.SHOPIFY_API_KEY;
  const clientSecret = process.env.SHOPIFY_API_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("SHOPIFY_API_KEY and SHOPIFY_API_SECRET are required");
  }

  let migrated = 0;
  const failures: string[] = [];
  for (let offset = 0; offset < sessions.length; offset += batchSize) {
    const batch = sessions.slice(offset, offset + batchSize);
    for (const session of batch) {
      try {
        const token = await exchangeLegacyOfflineToken({
          shop: session.shop,
          accessToken: session.accessToken,
          clientId,
          clientSecret,
        });
        const stored = await prisma.session.updateMany({
          where: {
            id: session.id,
            accessToken: session.accessToken,
            expires: null,
            refreshToken: null,
          },
          data: {
            accessToken: token.accessToken,
            scope: token.scope ?? session.scope,
            expires: token.expires,
            refreshToken: token.refreshToken,
            refreshTokenExpires: token.refreshTokenExpires,
          },
        });
        if (stored.count !== 1) {
          throw new Error("Session changed while migration was running");
        }
        migrated += 1;
        console.log(`[OfflineTokenMigration] migrated ${session.shop}`);
      } catch (error) {
        failures.push(session.shop);
        console.error(
          `[OfflineTokenMigration] failed ${session.shop}: ${(error as Error).message}`
        );
      }
    }
  }

  await prisma.connectedStore.updateMany({
    where: { authMethod: "OAUTH" },
    data: { accessToken: null },
  });

  console.log(
    `[OfflineTokenMigration] complete: migrated=${migrated}, failed=${failures.length}`
  );
  if (failures.length) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(`[OfflineTokenMigration] fatal: ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });


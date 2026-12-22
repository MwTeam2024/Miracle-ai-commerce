import { PrismaClient } from "@prisma/client";
import { scopeArgs } from "./modules/merchants/tenant";

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient | undefined;
}

// One client per process (dev hot reload keeps it on globalThis).
const prisma = globalThis.prismaGlobal ?? new PrismaClient();
if (process.env.NODE_ENV !== "production") globalThis.prismaGlobal = prisma;

/**
 * Database client limited to one merchant: every query gets `merchantId = <id>` added
 * (see app/modules/merchants/tenant.ts). Use it for all merchant data.
 */
export function forMerchant(merchantId: string) {
  return prisma.$extends({
    name: "tenant-scope",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          return query(scopeArgs(model, operation, args as any, merchantId) as any);
        },
      },
    },
  });
}

export type MerchantDb = ReturnType<typeof forMerchant>;

/**
 * Unscoped client. Only for: session storage, webhook intake (finding the merchant by shop domain),
 * onboarding, GDPR deletion and global tables. Everything else uses forMerchant().
 */
export const systemDb = prisma;

export default prisma;

// Re-encrypts stored secrets with the newest key in APP_ENCRYPTION_KEYS. Key rotation (docs/06-deploy.md):
//   1. .env: APP_ENCRYPTION_KEYS=1:<old key>,2:<new key>   (keep the old key listed)
//   2. restart web and worker: new values are written with key 2, old ones still decrypt with key 1
//   3. npm run keys:rotate                                 (rewrites old values with key 2)
//   4. when it reports 0 left: remove 1:<old key> and restart.
// Every value is bound to its row id (AAD), the same way the app writes it.
import "../app/env.server";
import { systemDb } from "../app/db.server";
import { decrypt, encrypt, usesOldKey } from "../app/modules/security/crypto.server";

const reencrypt = async (stored: string, rowId: string) => encrypt(await decrypt(stored, rowId), rowId);

async function credentials() {
  let changed = 0;
  let left = 0;
  for (const r of await systemDb.shopifyCredential.findMany()) {
    const data: Record<string, string> = {};
    for (const [field, value] of [
      ["accessTokenEnc", r.accessTokenEnc],
      ["refreshTokenEnc", r.refreshTokenEnc],
      ["onlineInfoEnc", r.onlineInfoEnc],
    ] as const) {
      if (value && (await usesOldKey(value))) data[field] = await reencrypt(value, r.id);
    }
    if (!Object.keys(data).length) continue;
    // Skip rows Shopify re-authorised meanwhile: they already have a fresh value with the new key.
    const res = await systemDb.shopifyCredential.updateMany({ where: { id: r.id, updatedAt: r.updatedAt }, data });
    if (res.count) changed++;
    else left++;
  }
  return { changed, left };
}

async function checkouts() {
  let changed = 0;
  let left = 0;
  const rows = await systemDb.checkout.findMany({ where: { buyerDataEnc: { not: null } }, select: { id: true, buyerDataEnc: true } });
  for (const c of rows) {
    if (!c.buyerDataEnc || !(await usesOldKey(c.buyerDataEnc))) continue;
    const res = await systemDb.checkout.updateMany({
      where: { id: c.id, buyerDataEnc: c.buyerDataEnc },
      data: { buyerDataEnc: await reencrypt(c.buyerDataEnc, c.id) },
    });
    if (res.count) changed++;
    else left++;
  }
  return { changed, left };
}

async function main() {
  const creds = await credentials();
  const cods = await checkouts();
  console.log(`Shopify credentials re-encrypted: ${creds.changed}, changed meanwhile (run again): ${creds.left}`);
  console.log(`COD checkouts re-encrypted: ${cods.changed}, changed meanwhile (run again): ${cods.left}`);
  console.log(creds.left + cods.left === 0 ? "0 left on old keys." : "Run again until 0 are left.");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => systemDb.$disconnect());

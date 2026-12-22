// Shopify global IDs: "gid://shopify/Product/123" <-> 123n (stored as BigInt in our tables).

export function gidType(gid: string): string | undefined {
  return /^gid:\/\/shopify\/([A-Za-z]+)\//.exec(gid)?.[1];
}

export function gidToId(gid: string): bigint {
  const m = /^gid:\/\/shopify\/[A-Za-z]+\/(\d+)/.exec(gid);
  if (!m) throw new Error(`Not a Shopify GID: ${gid}`);
  return BigInt(m[1]);
}

export function toGid(type: string, id: bigint | number | string): string {
  return `gid://shopify/${type}/${id}`;
}

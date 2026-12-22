// Simple load test (no extra packages). Run against a staging copy, never against live stores at full speed:
//   npm run loadtest -- --url https://staging.example.com --concurrency 20 --seconds 30 [--query "shoes"] [--store x.myshopify.com]
// Scenarios, picked in turn: GET /healthz, MCP tools/list, MCP search_products. Carts and checkouts are not
// load-tested here because they create real Storefront carts and draft orders at the store.

type Sample = { name: string; ms: number; ok: boolean; status: number };

function arg(name: string, fallback?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const base = (arg("url") ?? "").replace(/\/+$/, "");
const concurrency = Number(arg("concurrency", "10"));
const seconds = Number(arg("seconds", "20"));
const query = arg("query", "shirt")!;
const store = arg("store");
if (!base) {
  console.error("Usage: npm run loadtest -- --url <app url> [--concurrency 10] [--seconds 20] [--query shirt] [--store shop.myshopify.com]");
  process.exit(1);
}
const mcpUrl = store ? `${base}/mcp/store/${store}` : `${base}/mcp`;

let rpcId = 0;
const rpc = (method: string, params: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
});

const scenarios: { name: string; run: () => Promise<Response> }[] = [
  { name: "healthz", run: () => fetch(`${base}/healthz`) },
  { name: "mcp tools/list", run: () => fetch(mcpUrl, rpc("tools/list", {})) },
  {
    name: "mcp search_products",
    run: () => fetch(mcpUrl, rpc("tools/call", { name: "search_products", arguments: { query, limit: 5 } })),
  },
];

const samples: Sample[] = [];
const stopAt = Date.now() + seconds * 1000;

async function workerLoop(offset: number) {
  let i = offset;
  while (Date.now() < stopAt) {
    const s = scenarios[i++ % scenarios.length];
    const started = performance.now();
    try {
      const res = await s.run();
      const body = await res.text();
      // MCP answers 200 with isError for tool errors; count rate limits and server errors as failures.
      const ok = res.ok && !/"isError":\s*true/.test(body);
      samples.push({ name: s.name, ms: performance.now() - started, ok, status: res.status });
    } catch {
      samples.push({ name: s.name, ms: performance.now() - started, ok: false, status: 0 });
    }
  }
}

function pct(values: number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  console.log(`Load test ${base} — ${concurrency} parallel clients for ${seconds}s`);
  const started = Date.now();
  await Promise.all(Array.from({ length: concurrency }, (_, i) => workerLoop(i)));
  const elapsed = (Date.now() - started) / 1000;
  const byName = new Map<string, Sample[]>();
  for (const s of samples) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  console.log(`\n${samples.length} requests in ${elapsed.toFixed(1)}s = ${(samples.length / elapsed).toFixed(1)} req/s\n`);
  console.log("scenario".padEnd(22), "count".padStart(7), "errors".padStart(7), "p50 ms".padStart(8), "p95 ms".padStart(8), "p99 ms".padStart(8));
  for (const [name, list] of byName) {
    const ms = list.map((s) => s.ms);
    const errors = list.filter((s) => !s.ok);
    console.log(
      name.padEnd(22),
      String(list.length).padStart(7),
      String(errors.length).padStart(7),
      pct(ms, 50).toFixed(0).padStart(8),
      pct(ms, 95).toFixed(0).padStart(8),
      pct(ms, 99).toFixed(0).padStart(8),
    );
  }
  const statuses = new Map<number, number>();
  for (const s of samples.filter((x) => !x.ok)) statuses.set(s.status, (statuses.get(s.status) ?? 0) + 1);
  if (statuses.size) console.log("\nFailures by HTTP status:", Object.fromEntries(statuses), "(429 = rate limit working as designed)");
}

main();

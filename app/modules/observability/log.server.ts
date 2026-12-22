// Structured logs (one JSON object per line, for PM2 and any log collector) and error reporting to Sentry.
// Never log tokens, phone numbers, addresses or OTP codes: pass ids and counts instead.

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function minLevel(): number {
  const l = (process.env.LOG_LEVEL ?? "info") as Level;
  return ORDER[l] ?? ORDER.info;
}

function errorFields(err: unknown) {
  if (err instanceof Error) return { error: err.message, errorName: err.name, stack: err.stack?.split("\n").slice(0, 6).join("\n") };
  return { error: String(err) };
}

function write(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (ORDER[level] < minLevel()) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => write("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => write("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => write("warn", msg, fields),
  error: (msg: string, err?: unknown, fields?: Record<string, unknown>) => {
    write("error", msg, { ...fields, ...(err !== undefined ? errorFields(err) : {}) });
    if (err !== undefined) void captureError(err, { msg, ...fields });
  },
};

// ---------------------------------------------------------------- Sentry (only when SENTRY_DSN is set)

let sentry: typeof import("@sentry/node") | null | undefined;

async function sentryClient() {
  if (sentry !== undefined) return sentry;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return (sentry = null);
  try {
    const mod = await import("@sentry/node");
    // Buyer data must never reach Sentry: no user info, headers, cookies, bodies, query strings, variables,
    // database values, job arguments, AI/MCP inputs or outputs, or local variables.
    mod.init({
      dsn,
      environment: process.env.NODE_ENV,
      tracesSampleRate: 0,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        graphQL: { document: true, variables: false },
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
      },
    });
    sentry = mod;
  } catch (err) {
    write("warn", "Sentry could not start", errorFields(err));
    sentry = null;
  }
  return sentry;
}

export async function initMonitoring() {
  await sentryClient();
}

export async function captureError(err: unknown, context?: Record<string, unknown>) {
  const s = await sentryClient();
  if (!s) return;
  s.withScope((scope) => {
    if (context) scope.setContext("details", JSON.parse(JSON.stringify(context, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));
    s.captureException(err);
  });
}

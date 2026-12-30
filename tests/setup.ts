// Settings for unit tests. Set before any module reads them, and they win over a developer's .env
// (process.loadEnvFile does not overwrite values that are already set).
// Port 1 refuses connections at once, so a test that reaches the database by mistake fails fast.

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.APP_ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 1).toString("base64")}`;
process.env.APP_HASH_SECRET = "test-hash-secret-at-least-32-characters-long";
process.env.REDIS_URL = "";
process.env.SHOPIFY_APP_URL = "https://app.example.test";
process.env.SHOPIFY_API_KEY = "test-api-key";
process.env.LLM_PROVIDER = "none";
process.env.SMS_PROVIDER = "none";
process.env.GATEWAY_API_KEYS = "";
process.env.UCP_AGENT_PROFILE_URL = "";
process.env.BILLING_REQUIRED = "false";
process.env.SENTRY_DSN = "";
process.env.LOG_LEVEL = "error";
process.env.CLIENT_IP_HEADER = "x-real-ip";
process.env.OAUTH_ISSUER = "";
process.env.MCP_SERVER_URL = "";
process.env.API_BASE_URL = "";
process.env.CUSTOMER_ACCOUNT_REDIRECT_URI = "";

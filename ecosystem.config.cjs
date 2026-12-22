// PM2 process file (production on a Linux VPS or AWS EC2): npm ci && npm run build && npm run setup,
// then: pm2 start ecosystem.config.cjs && pm2 save. Settings come from .env (loaded by app/env.server.ts).
// web    = the Shopify app, MCP server, app proxy and REST API (react-router-serve, PORT 3000 by default)
// worker = BullMQ jobs and schedules (needs REDIS_URL). One worker is enough; more are safe too
//          (jobs are idempotent) and share the queue.
module.exports = {
  apps: [
    {
      name: "commerce-web",
      cwd: __dirname, // .env is read from the working directory
      script: "node_modules/@react-router/serve/bin.js",
      args: "./build/server/index.js",
      exec_mode: "cluster",
      instances: Number(process.env.WEB_INSTANCES || 2),
      max_memory_restart: "700M",
      env: { NODE_ENV: "production", PORT: process.env.PORT || 3000 },
      out_file: "logs/web.out.log",
      error_file: "logs/web.err.log",
      merge_logs: true,
      time: false,
    },
    {
      name: "commerce-worker",
      cwd: __dirname,
      script: "worker.ts",
      interpreter: "node",
      interpreter_args: "--import tsx",
      exec_mode: "fork",
      instances: 1,
      max_memory_restart: "700M",
      kill_timeout: 30000,
      env: { NODE_ENV: "production" },
      out_file: "logs/worker.out.log",
      error_file: "logs/worker.err.log",
      merge_logs: true,
      time: false,
    },
  ],
};

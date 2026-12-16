import { writeFileSync } from "node:fs";

const required = [
  "USER_AGENT",
  "STATUS_PORTAL_URL",
  "STATUS_INGEST_TOKEN",
];

const optional = [
  "POWER_AUTOMATE_WEBHOOK_URL",
  "MAPBOX_ACCESS_TOKEN",
  "SLACK_WEBHOOK_URL",
  "WEBHOOK_URLS",
  "WATCH_STATES",
  "ALERT_STATUSES",
];

const missing = required.filter((key) => !process.env[key]?.trim());
if (missing.length) {
  console.error(`Missing GitHub secrets: ${missing.join(", ")}`);
  process.exit(1);
}

const lines = [
  "DATA_DIR=./data",
  `DIGEST_TIME=${process.env.DIGEST_TIME?.trim() || "17:00"}`,
  `DIGEST_TZ=${process.env.DIGEST_TZ?.trim() || "America/New_York"}`,
];

for (const key of [...required, ...optional]) {
  const value = process.env[key];
  if (value != null && value !== "") lines.push(`${key}=${value}`);
}

writeFileSync(".env", `${lines.join("\n")}\n`, { mode: 0o600 });
console.log("Wrote .env for the daily GitHub Actions job.");

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { buildDigest, dailyPostDue, digestConfigured, localClock, parseTime, sendDigest, startDigestSchedule } from "./digest.ts";
import { listUnpostedDeclarations, postUnpostedDeclarations, writeSheetPostedSeed } from "./declarations.ts";
import { networkUp } from "./http.ts";
import { notify } from "./notify.ts";
import { runSmokeTest } from "./smoke.ts";
import { Scheduler } from "./scheduler.ts";
import { startServer } from "./server.ts";
import { loadSources } from "./sources/index.ts";
import { reportWatchRun } from "./status-portal.ts";
import { Store } from "./store.ts";
import type { Alert } from "./types.ts";
import { watchVerdict, type WatchVerdict } from "./watch-status.ts";

const args = new Set(process.argv.slice(2));
const option = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

if (args.has("--smoke-test")) {
  // Replays the busiest FEMA day on record and polls every connection live, then reports state by state.
  const report = await runSmokeTest({ date: option("date") });
  const file = join(config.dataDir, "smoke-test.html");
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(file, report.html);
  console.log(`Subject: ${report.subject}\n\n${report.text}\n\nHTML version: ${file}`);
  process.exit(0);
}

if (args.has("--test-alert")) {
  const now = new Date().toISOString();
  const sample: Alert = {
    type: "new",
    latencySeconds: 12,
    event: {
      id: 0, state: "TX", level: "state", kind: "state_emergency", status: "declared",
      title: "TEST: Governor issues disaster declaration for 12 counties", tokens: [], ref: null,
      official: true, firstSeen: now, lastSeen: now, sourceCount: 1, firstUrl: null, firstSource: "Test",
    },
    detection: {
      key: "test", sourceId: "test", sourceName: "Disaster Declaration Watch (test message)", tier: "official",
      level: "state", kind: "state_emergency", status: "declared", state: "TX",
      title: "TEST: Governor issues disaster declaration for 12 counties", detectedAt: now,
    },
  };
  await notify(sample);
  process.exit(0);
}

const store = new Store(join(config.dataDir, "watch.db"));
const sources = loadSources(config.sourcesFile, store);
const scheduler = new Scheduler(store, sources, notify);

if (args.has("--backfill-sheet")) {
  const days = Number(option("days") ?? "21");
  if (!Number.isInteger(days) || days < 1) throw new Error("--days must be a positive integer");
  if (args.has("--no-send")) {
    const rows = await listUnpostedDeclarations(store, days);
    for (const row of rows) {
      const zips = row.row.countiesAffected ? row.row.countiesAffected.split(", ").length : 0;
      console.log(`${row.row.dateOfDeclaration}\t${row.row.disasterName}\t${row.row.stateTerritoryDeclaringEmergency}\t${row.row.typeOfDisaster}\tdeclared ${row.row.dateOfDeclaration}\thappened ${row.row.dateOfDisaster ?? "unknown"}\t${zips} zips\t${row.row.declarationSource}`);
    }
    console.log(`[sheet] ${rows.length} declaration(s) in the last ${days} days; nothing posted`);
  } else {
    const posted = await postUnpostedDeclarations(store, days);
    writeSheetPostedSeed(store);
    console.log(`[sheet] backfill finished, posted ${posted}`);
  }
  process.exit(0);
}

if (args.has("--daily")) {
  // For cron/launchd, which can call it often: once a day around DIGEST_TIME, poll every source once,
  // then POST new legitimate declarations to the sheet. --force skips the time check.
  const send = !args.has("--no-send");
  const clock = localClock(new Date(), config.digest.tz);
  const decision = args.has("--force")
    ? { due: true, stamp: clock.date }
    : dailyPostDue(store.getMeta("daily_date"), clock, parseTime(config.digest.time));
  if (send && !decision.due) process.exit(0);
  if (!(await networkUp())) {
    console.log(`[daily] ${new Date().toISOString()} no network; trying again at the next scheduled check`);
    process.exit(0);
  }

  const started = Date.now();
  const startedAt = new Date().toISOString();
  try {
    const alerts = await scheduler.runAll();
    const until = new Date().toISOString();
    const since = store.getMeta("digest_until") ?? new Date(Date.now() - 86400_000).toISOString();
    const digest = buildDigest(store, sources, since, until);
    const failedSources = [...scheduler.health.values()].filter((h) => h.consecutiveErrors > 0);
    const verdict = watchVerdict(sources, failedSources.map((source) => source.id));
    console.log(`[daily] ${until} polled ${sources.length} sources in ${Math.round((Date.now() - started) / 1000)}s, ${failedSources.length} failed, ${alerts.length} alert(s)`);
    if (!send) {
      console.log(`Subject: ${digest.subject}\n\n${digest.text}`);
      await reportWatchRun({
        externalId: `daily:${clock.date}:preview:${startedAt}`,
        status: verdict.status,
        startedAt,
        finishedAt: until,
        summary: verdict.status === "degraded"
          ? watchSummary(digest.subject, verdict)
          : `Daily check finished without posting to Power Automate. ${failedSources.length} source(s) failed and ${alerts.length} alert(s) were found.`,
        logs: watchLogs(failedSources, alerts),
        html: digest.html,
      });
      process.exit(0);
    }
    let posted = 0;
    if (!digestConfigured()) {
      console.log(`[daily] POWER_AUTOMATE_WEBHOOK_URL unset; skipping Power Automate POSTs (${digest.alertCount} alert(s) in window)`);
    } else {
      for (let attempt = 1; ; attempt++) {
        try {
          posted = await sendDigest(store);
          break;
        } catch (err) {
          if (attempt === 3) throw err;
          console.error(`[daily] Power Automate post attempt ${attempt} failed, retrying in 30s: ${err instanceof Error ? err.message : err}`);
          await new Promise((r) => setTimeout(r, 30_000));
        }
      }
    }
    store.setMeta("digest_until", until);
    store.setMeta("daily_date", decision.stamp);
    store.pruneStats(new Date(Date.now() - 40 * 86400_000).toISOString());
    console.log(`[daily] posted ${posted} Power Automate row(s); ${digest.subject}`);
    await reportWatchRun({
      externalId: `daily:${clock.date}`,
      status: verdict.status,
      startedAt,
      finishedAt: until,
      summary: verdict.status === "degraded"
        ? watchSummary(digest.subject, verdict)
        : digestConfigured()
          ? `${digest.subject} Posted ${posted} Power Automate row(s). ${failedSources.length} source(s) failed.`
          : `${digest.subject} Skipped Power Automate POSTs (POWER_AUTOMATE_WEBHOOK_URL unset). ${failedSources.length} source(s) failed.`,
      logs: watchLogs(failedSources, alerts),
      html: digest.html,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await reportWatchRun({
      externalId: `daily:${clock.date}:attempt:${startedAt}`,
      status: "failed",
      startedAt,
      summary: `Daily disaster watch did not finish. ${message}`,
      logs: [{ level: "error", message, logged_at: new Date().toISOString() }],
    });
    throw err;
  }
  process.exit(0);
}

if (args.has("--digest") || args.has("--digest-preview")) {
  // Ad hoc digest covering everything since the last scheduled one (or the last 24 hours). Doesn't move the schedule's window.
  const until = new Date().toISOString();
  const since = store.getMeta("digest_until") ?? new Date(Date.now() - 86400_000).toISOString();
  const digest = buildDigest(store, sources, since, until);
  if (args.has("--digest-preview")) {
    const file = join(config.dataDir, "digest-preview.html");
    writeFileSync(file, digest.html);
    console.log(`Subject: ${digest.subject}\n\n${digest.text}\n\nHTML version: ${file}`);
  } else {
    if (!digestConfigured()) {
      console.log(`POWER_AUTOMATE_WEBHOOK_URL unset; skipping Power Automate POSTs (${digest.alertCount} alert(s) in window)`);
    } else {
      const posted = await sendDigest(store);
      console.log(`Posted ${posted} Power Automate row(s); ${digest.subject}`);
    }
  }
  process.exit(0);
}

function watchSummary(subject: string, verdict: WatchVerdict): string {
  if (verdict.status === "degraded") return `${subject} ${verdict.darkStates.join(", ")} had every site down.`;
  return subject;
}

function watchLogs(
  failedSources: { id: string; lastError?: string }[],
  alerts: Alert[],
): { level: "info" | "warn" | "error"; message: string; logged_at: string }[] {
  const at = new Date().toISOString();
  return [
    ...failedSources.map((source) => ({
      level: "error" as const,
      message: `${source.id} failed. ${source.lastError ?? "No error text was recorded."}`,
      logged_at: at,
    })),
    ...alerts.slice(0, 40).map((alert) => ({
      level: "info" as const,
      message: `${alert.type}: ${alert.detection.title}`,
      logged_at: alert.detection.detectedAt,
    })),
  ];
}

if (args.has("--once")) {
  // One pass over every source; useful for checking connectivity and classifier output.
  const startedAt = new Date().toISOString();
  const results = await Promise.all(sources.map((s) => scheduler.runOnce(s)));
  for (const h of scheduler.health.values()) {
    console.log(`${h.healthy ? "ok  " : "FAIL"} ${h.id.padEnd(26)} items=${h.lastItemCount ?? "-"} ${h.lastDurationMs}ms ${h.lastError ?? ""}`);
  }
  console.log(`\n${results.flat().length} alert(s). Recent events:`);
  for (const e of store.latestEvents(25)) {
    console.log(`  [${e.level}/${e.status}${e.official ? "/official" : ""}] ${e.state ?? "??"} ${e.title}`);
  }
  const failedSources = [...scheduler.health.values()].filter((h) => !h.healthy);
  const alerts = results.flat();
  const verdict = watchVerdict(sources, failedSources.map((source) => source.id));
  await reportWatchRun({
    externalId: `once:${startedAt}`,
    status: verdict.status,
    startedAt,
    summary: watchSummary(
      `One pass finished. ${failedSources.length} source(s) were unhealthy and ${alerts.length} alert(s) were found.`,
      verdict,
    ),
    logs: watchLogs(failedSources, alerts),
  });
  process.exit(0);
}

console.log(`[start] watching ${sources.length} sources; alerts -> console${config.slackWebhookUrl ? ", Slack" : ""}${config.webhookUrls.length ? `, ${config.webhookUrls.length} webhook(s)` : ""}${config.twilio.to.length ? `, SMS x${config.twilio.to.length}` : ""}`);
scheduler.start();
const server = startServer(config.port, store, scheduler);
const stopDigest = startDigestSchedule(store, sources);
if (digestConfigured()) console.log(`[digest] daily at ${config.digest.time} ${config.digest.tz} -> Power Automate`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`[stop] ${sig}`);
    stopDigest();
    scheduler.stop();
    server.close();
    store.db.close();
    process.exit(0);
  });
}

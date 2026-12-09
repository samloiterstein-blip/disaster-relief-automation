import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { buildDigest, localClock } from "../src/digest.ts";
import { alertToPowerAutomateRow, postDigestAlerts } from "../src/power-automate.ts";
import { Scheduler } from "../src/scheduler.ts";
import { Store, type AlertRow } from "../src/store.ts";
import type { Detection, PollResult, Source } from "../src/types.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

function fakeSource(id: string, tier: Source["tier"], polls: Array<PollResult | Error | (() => PollResult)>): Source {
  let i = 0;
  return {
    id,
    name: `${id} name`,
    tier,
    intervalMs: 60_000,
    maxAgeHours: 48,
    async poll() {
      const next = polls[Math.min(i++, polls.length - 1)];
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next() : next;
    },
  };
}

function declaration(sourceId: string, key: string): Detection {
  return {
    key: `${sourceId}:${key}`,
    sourceId,
    sourceName: "Florida Governor (press releases)",
    tier: "official",
    level: "state",
    kind: "state_emergency",
    status: "declared",
    title: "Governor DeSantis Declares State of Emergency for Tropical Storm Nolo",
    url: "https://www.flgov.com/eog/news/press/2026/storm",
    state: "FL",
    detectedAt: new Date().toISOString(),
  };
}

test("digest answers yes/no and sorts endpoints by activity and health", async () => {
  const store = new Store(":memory:");
  const since = new Date(Date.now() - 1000).toISOString();
  const sources = [
    fakeSource("fl-press", "official", [
      { detections: [], items: ["old-1", "old-2"] },
      () => ({ detections: [declaration("fl-press", "storm")], items: ["old-1", "old-2", "storm"] }),
    ]),
    fakeSource("ar-press", "official", [new Error("HTTP 403 for https://governor.arkansas.gov/newsroom/")]),
    fakeSource("ga-orders", "official", [{ detections: [], items: ["eo-1"] }]),
    fakeSource("news-local", "news", [{ detections: [], items: ["a"] }, { detections: [], items: ["a", "b", "c"] }]),
  ];
  const scheduler = new Scheduler(store, sources, async () => {});
  for (const s of sources) await scheduler.runOnce(s);
  await tick();
  for (const s of sources) await scheduler.runOnce(s);
  const until = new Date(Date.now() + 1000).toISOString();

  const d = buildDigest(store, sources, since, until, "America/New_York");
  assert.match(d.subject, /: YES, 1 new declaration$/);
  assert.equal(d.alertCount, 1);
  assert.equal(d.alerts.length, 1);
  assert.match(d.text, /^YES\. 1 alert \(1 new declaration\)/);
  assert.match(d.text, /1\. OFFICIAL DISASTER DECLARATIONS[\s\S]*New: State emergency declaration, Florida\n {3}Governor DeSantis Declares/);
  assert.match(d.text, /2\. OTHER EVIDENCE & NEWS[\s\S]*None in this window\./);
  assert.match(d.text, /3\. SOURCE EVIDENCE \/ VERIFICATION[\s\S]*POSTED SOMETHING NEW \(1\)\n {2}fl-press {2}fl-press name: 1 new item, 1 declaration match\n/);
  assert.match(d.text, /DOWN OR UNRELIABLE \(1\)\n {2}ar-press {2}ar-press name: down, 0 of 2 checks succeeded\. Last error: HTTP 403/);
  assert.match(d.text, /NOTHING NEW \(1\)\n {2}ga-orders/);
  assert.match(d.text, /News searches: 2 new articles across 1 search, 0 declaration matches\./);
  assert.match(d.html, /1\. Official disaster declarations/);
  assert.match(d.html, /2\. Other evidence &amp; news/);
  assert.match(d.html, /3\. Source evidence \/ verification/);
  assert.match(d.html, /<td[^>]*>Yes<\/td>/);

  const later = buildDigest(store, sources, until, new Date(Date.now() + 2000).toISOString(), "America/New_York");
  assert.match(later.subject, /: no new declarations$/);
  assert.match(later.text, /^NO\. Nothing new was declared/);
  assert.equal(later.alerts.length, 0);
});

test("localClock reports the date and time in the digest's time zone", () => {
  assert.deepEqual(localClock(new Date("2026-10-01T21:30:00Z"), "America/New_York"), { date: "2026-10-01", minutes: 17 * 60 + 30 });
  assert.deepEqual(localClock(new Date("2026-10-02T02:30:00Z"), "America/Los_Angeles"), { date: "2026-10-01", minutes: 19 * 60 + 30 });
});

function sampleAlert(overrides: Partial<AlertRow> = {}): AlertRow {
  return {
    id: 1,
    at: "2026-10-01T21:15:00.000Z",
    type: "new",
    status: "declared",
    level: "state",
    kind: "state_emergency",
    state: "FL",
    official: 1,
    event_id: 42,
    source_id: "fl-press",
    source_name: "Florida Governor (press releases)",
    title: "Governor DeSantis Declares State of Emergency for Tropical Storm Nolo",
    url: "https://www.flgov.com/eog/news/press/2026/storm",
    ...overrides,
  };
}

test("alertToPowerAutomateRow maps Excel columns and leaves owner fields null", () => {
  const row = alertToPowerAutomateRow(sampleAlert(), "America/New_York");
  assert.equal(row.disasterName, "Governor DeSantis Declares State of Emergency for Tropical Storm Nolo");
  assert.equal(row.stateTerritoryDeclaringEmergency, "Florida");
  assert.equal(row.declarationSource, "Florida Governor (press releases)");
  assert.equal(row.countiesAffected, null);
  assert.equal(row.typeOfDisaster, "State emergency declaration");
  assert.equal(row.dateOfDeclaration, "2026-10-01");
  assert.equal(row.dateOfDisaster, null);
  assert.equal(row.appliedForFederalAssistance, "Unknown");
  assert.equal(row.activationCutoffDate, null);
  assert.equal(row.daysToActivateCutoff, null);
  assert.equal(row.eligibleRegistrants, null);
  assert.equal(row.r4rActivated, "Unknown");
  assert.equal(row.r4rActivationStartDate, null);
  assert.equal(row.r4rActivationEndDate, null);
  assert.equal(row.reasonForNotActivatingR4r, null);
  assert.match(row.notes ?? "", /New: State emergency declaration, Florida; official source/);
  assert.equal(row.currentDisastersActivated, null);
  assert.equal(row.activationsToDate, null);
  assert.equal(row.disastersPendingReview, null);
  assert.equal(row.sourceEventId, 42);
  assert.equal(row.sourceAlertAt, "2026-10-01T21:15:00.000Z");
  assert.equal(row.sourceUrl, "https://www.flgov.com/eog/news/press/2026/storm");
});

test("appliedForFederalAssistance is Yes for requested and federal declarations", () => {
  assert.equal(alertToPowerAutomateRow(sampleAlert({ status: "requested" })).appliedForFederalAssistance, "Yes");
  assert.equal(
    alertToPowerAutomateRow(sampleAlert({ level: "federal", kind: "major_disaster", status: "declared" })).appliedForFederalAssistance,
    "Yes",
  );
});

test("postDigestAlerts posts once per row and skips an empty window", async () => {
  const bodies: unknown[] = [];
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  const previousUrl = config.powerAutomateWebhookUrl;
  config.powerAutomateWebhookUrl = "https://example.test/power-automate";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
  try {
    assert.equal(await postDigestAlerts([]), 0);
    assert.equal(bodies.length, 0);
    const posted = await postDigestAlerts([sampleAlert(), sampleAlert({ id: 2, event_id: 43, title: "Second" })]);
    assert.equal(posted, 2);
    assert.equal(bodies.length, 2);
    assert.equal(urls.length, 2);
    assert.equal(urls[0], "https://example.test/power-automate");
    assert.equal((bodies[1] as { disasterName: string }).disasterName, "Second");
  } finally {
    globalThis.fetch = originalFetch;
    config.powerAutomateWebhookUrl = previousUrl;
  }
});

test("postDigestAlerts no-ops when POWER_AUTOMATE_WEBHOOK_URL is unset", async () => {
  const originalFetch = globalThis.fetch;
  const previousUrl = config.powerAutomateWebhookUrl;
  let fetchCalls = 0;
  config.powerAutomateWebhookUrl = undefined;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
  try {
    assert.equal(await postDigestAlerts([sampleAlert()]), 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    config.powerAutomateWebhookUrl = previousUrl;
  }
});

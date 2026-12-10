import { config } from "./config.ts";
import { excelDisasterName, extractCountiesAffected, selectExcelAlerts } from "./excel-quality.ts";
import { KIND, LEVEL } from "./notify.ts";
import { stateName } from "./states.ts";
import type { AlertRow } from "./store.ts";

function dateInTz(iso: string, tz: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** One Excel workbook row as camelCase JSON for Power Automate → Excel. */
export interface PowerAutomateDigestRow {
  disasterName: string;
  stateTerritoryDeclaringEmergency: string | null;
  declarationSource: string;
  countiesAffected: string | null;
  typeOfDisaster: string;
  dateOfDeclaration: string | null;
  dateOfDisaster: string | null;
  appliedForFederalAssistance: "Yes" | "No" | "Unknown";
  activationCutoffDate: string | null;
  daysToActivateCutoff: number | null;
  eligibleRegistrants: number | null;
  r4rActivated: "Yes" | "No" | "Unknown";
  r4rActivationStartDate: string | null;
  r4rActivationEndDate: string | null;
  reasonForNotActivatingR4r: string | null;
  notes: string | null;
  currentDisastersActivated: number | null;
  activationsToDate: number | null;
  disastersPendingReview: number | null;
  sourceEventId: number;
  sourceAlertAt: string;
  sourceUrl: string | null;
}

function alertLabel(r: AlertRow): string {
  const what = `${LEVEL[r.level]} ${KIND[r.kind]}`;
  const where = stateName(r.state);
  if (r.type === "confirmed") return `Officially confirmed: ${what}, ${where}`;
  if (r.type === "amended" || r.status === "amended") return `Expanded: ${what}, ${where}`;
  if (r.status === "requested") return `Requested: ${what}, ${where}`;
  if (r.status === "renewed") return `Renewed: ${what}, ${where}`;
  return `New: ${what}, ${where}`;
}

function appliedForFederalAssistance(r: AlertRow): "Yes" | "No" | "Unknown" {
  if (r.status === "requested") return "Yes";
  if (r.level === "federal") return "Yes";
  return "Unknown";
}

/** Maps one digest alert to the Excel-column JSON contract. */
export function alertToPowerAutomateRow(r: AlertRow, tz = config.digest.tz): PowerAutomateDigestRow {
  const disasterName = excelDisasterName(r.title);
  return {
    disasterName,
    stateTerritoryDeclaringEmergency: r.state ? stateName(r.state) : null,
    declarationSource: r.source_name,
    countiesAffected: extractCountiesAffected(r.title),
    typeOfDisaster: `${LEVEL[r.level]} ${KIND[r.kind]}`,
    dateOfDeclaration: dateInTz(r.at, tz),
    dateOfDisaster: null,
    appliedForFederalAssistance: appliedForFederalAssistance(r),
    activationCutoffDate: null,
    daysToActivateCutoff: null,
    eligibleRegistrants: null,
    r4rActivated: "Unknown",
    r4rActivationStartDate: null,
    r4rActivationEndDate: null,
    reasonForNotActivatingR4r: null,
    notes: `${alertLabel(r)}; ${r.official ? "official source" : "press report"}`,
    currentDisastersActivated: null,
    activationsToDate: null,
    disastersPendingReview: null,
    sourceEventId: r.event_id,
    sourceAlertAt: r.at,
    sourceUrl: r.url,
  };
}

/** Excel rows that pass source / name / dedupe gates (Power Automate payload only). */
export function buildExcelDigestRows(alerts: AlertRow[], tz = config.digest.tz): PowerAutomateDigestRow[] {
  return selectExcelAlerts(alerts).map((a) => alertToPowerAutomateRow(a, tz));
}

export function powerAutomateConfigured(): boolean {
  return !!config.powerAutomateWebhookUrl;
}

/**
 * POSTs one Excel-row JSON object to the Power Automate HTTP webhook.
 * Missing URL → no-op (owner may defer wiring the secret).
 */
export async function postPowerAutomateRow(row: PowerAutomateDigestRow, webhookUrl = config.powerAutomateWebhookUrl): Promise<boolean> {
  if (!webhookUrl) return false;
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    try {
      res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    }
    if (res.ok) return true;
    if ((res.status < 500 && res.status !== 429) || attempt === 3) {
      throw new Error(`Power Automate webhook failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    await new Promise((r) => setTimeout(r, attempt * 1000));
  }
}

/**
 * One HTTP POST per qualifying Excel row (state/federal official declaring bodies only).
 * Empty window, no qualifying rows, or missing POWER_AUTOMATE_WEBHOOK_URL → no POST.
 * Returns how many rows were posted (0 when the webhook URL is unset).
 */
export async function postDigestAlerts(alerts: AlertRow[], tz = config.digest.tz): Promise<number> {
  const rows = buildExcelDigestRows(alerts, tz);
  if (!rows.length) return 0;
  if (!powerAutomateConfigured()) return 0;
  for (const row of rows) {
    await postPowerAutomateRow(row);
  }
  return rows.length;
}

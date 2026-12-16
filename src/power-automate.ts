import { config } from "./config.ts";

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
 * One HTTP POST per declaration row. Empty list or missing POWER_AUTOMATE_WEBHOOK_URL → no POST.
 * Returns how many rows were posted (0 when the webhook URL is unset).
 */
export async function postPowerAutomateRows(rows: PowerAutomateDigestRow[]): Promise<number> {
  if (!rows.length || !powerAutomateConfigured()) return 0;
  for (const row of rows) await postPowerAutomateRow(row);
  return rows.length;
}

import type { AlertRow } from "./store.ts";

const FILE_NAME = /\.(?:pdf|docx?|html?)$/i;
const PUBLISHER_FRAGMENT =
  /^(?:independent|wisevoter|press|times|post|tribune|herald|gazette|observer|sentinel|chronicle|daily news|google news)$/i;
const NEWS_SOURCE = /google[\s_-]*news|\bpress report\b/i;

/** Link text / scraped titles that are not disaster names. */
export function looksLikeFilename(title: string): boolean {
  const t = title.trim();
  if (!t) return true;
  if (FILE_NAME.test(t)) return true;
  return /^(?:county|counties|document|file|download|attachment)(?:\.(?:pdf|docx?|html?))?$/i.test(t);
}

export function isPublisherFragment(title: string): boolean {
  return PUBLISHER_FRAGMENT.test(title.trim());
}

export function isWeakDisasterName(name: string): boolean {
  const t = name.trim();
  return !t || looksLikeFilename(t) || isPublisherFragment(t) || t.length < 8;
}

/**
 * Prefer a real declaration/disaster name over PDF filenames and publisher fragments.
 */
export function excelDisasterName(title: string): string {
  let t = title.trim();
  // "Headline - Publisher"
  t = t.replace(/\s+-\s+[^-]+$/, "").trim();
  // "County.pdf: Real Title" → Real Title
  const fromFile = t.match(/^[^:]{1,60}\.(?:pdf|docx?|html?)\s*:\s*(.+)$/i);
  if (fromFile) t = fromFile[1].trim();
  // FEMA-style "Major disaster declaration DR-1234-TX: Winter Storm (Texas)"
  const fema = t.match(
    /^(?:Major disaster|Emergency|Fire management assistance) declaration\s+\S+:\s*(.+?)\s*\(([^)]+)\)\s*$/i,
  );
  if (fema) return fema[1].trim();
  // Expansion titles that still carry a disaster name after a colon
  if (looksLikeFilename(t) || isPublisherFragment(t)) {
    const afterColon = t.match(/:\s*(.+)$/);
    if (afterColon && !isWeakDisasterName(afterColon[1])) return afterColon[1].trim();
  }
  return t;
}

/**
 * Counties / parishes named in official source text. Returns null when none are named.
 */
export function extractCountiesAffected(text: string): string | null {
  if (!text.trim()) return null;
  const found: string[] = [];
  const seen = new Set<string>();

  const add = (name: string, kind: string) => {
    const label = `${name.trim()} ${kind}`;
    const key = label.toLowerCase();
    if (seen.has(key) || name.trim().length < 2) return;
    seen.add(key);
    found.push(label);
  };

  // "Broward, Miami-Dade, and Palm Beach Counties"
  const listRe =
    /\b((?:[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})(?:,\s+(?:and\s+)?(?:[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2}))*(?:\s+and\s+[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})?)\s+(Counties|Parishes)\b/g;
  for (const m of text.matchAll(listRe)) {
    const kind = m[2] === "Parishes" ? "Parish" : "County";
    const parts = m[1].split(/,\s*(?:and\s+)?|\s+and\s+/).map((p) => p.trim()).filter(Boolean);
    for (const p of parts) add(p, kind);
  }

  // "Lee County", "Orleans Parish", FEMA "Foo (County)"
  const singleRe =
    /\b([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})\s+(County|Parish|Borough|Census Area|Municipality)\b/g;
  for (const m of text.matchAll(singleRe)) add(m[1], m[2]);

  const parenRe = /\b([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})\s*\(\s*(County|Parish|Borough)\s*\)/g;
  for (const m of text.matchAll(parenRe)) add(m[1], m[2]);

  // "Designated areas: Adams (County); Boulder (County)."
  const designated = text.match(/Designated areas:\s*([^.]+)/i);
  if (designated) {
    for (const part of designated[1].split(/;\s*/)) {
      const m = part.trim().match(/^(.+?)\s*\(\s*(County|Parish|Borough)\s*\)\s*$/i);
      if (m) add(m[1], m[2]);
      else if (/County|Parish|Borough/i.test(part)) {
        const n = part.trim().match(/^(.+?)\s+(County|Parish|Borough)\b/i);
        if (n) add(n[1], n[2]);
      }
    }
  }

  return found.length ? found.join("; ") : null;
}

/**
 * Excel rows come only from state/federal declaring bodies (governor / state EM / FEMA-equivalent).
 * News aggregators, newspapers, press-only leads, and local/county declarations are out.
 */
export function isExcelQualifyingAlert(r: AlertRow): boolean {
  if (r.official !== 1) return false;
  if (r.level !== "state" && r.level !== "federal") return false;
  if (r.status === "requested") return false;
  const src = `${r.source_id} ${r.source_name}`;
  if (NEWS_SOURCE.test(src)) return false;
  return !isWeakDisasterName(excelDisasterName(r.title));
}

function excelAlertRank(r: AlertRow): number {
  if (r.type === "amended" || r.status === "amended") return 0;
  if (r.type === "new") return 1;
  if (r.type === "confirmed") return 2;
  return 3;
}

/**
 * Qualifying alerts only, one row per declaration event (stable identity across polls in a window).
 */
export function selectExcelAlerts(alerts: AlertRow[]): AlertRow[] {
  const byEvent = new Map<number, AlertRow>();
  for (const a of alerts) {
    if (!isExcelQualifyingAlert(a)) continue;
    const prev = byEvent.get(a.event_id);
    if (!prev) {
      byEvent.set(a.event_id, a);
      continue;
    }
    const better =
      excelAlertRank(a) < excelAlertRank(prev) ||
      (excelAlertRank(a) === excelAlertRank(prev) && a.at.localeCompare(prev.at) > 0);
    if (better) byEvent.set(a.event_id, a);
  }
  return [...byEvent.values()].sort((a, b) => a.at.localeCompare(b.at) || a.event_id - b.event_id);
}

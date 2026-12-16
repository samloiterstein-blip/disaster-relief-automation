import { readFileSync, writeFileSync } from "node:fs";
import { classify } from "./classify.ts";
import { STATE_FIPS, zipsForCountyNames, zipsForNamedCounties, zipsForPlaces, type DesignatedPlace } from "./county-zips.ts";
import { fetchJson } from "./http.ts";
import { mapboxConfigured, mapboxCounties } from "./mapbox-geocode.ts";
import { postPowerAutomateRow, powerAutomateConfigured, type PowerAutomateDigestRow } from "./power-automate.ts";
import { STATES, stateName } from "./states.ts";
import type { AlertRow, Store } from "./store.ts";

const FEMA = "https://www.fema.gov/api/open/v2/DisasterDeclarationsSummaries";
const SBA = "https://www.federalregister.gov/api/v1/documents.json";
const SEED = new URL("../config/sheet-posted.json", import.meta.url);

const SMALL = new Set("a an and as at but by for in of on or the to with".split(" "));

export interface SheetDeclaration {
  key: string;
  row: PowerAutomateDigestRow;
  /** USPS code, used only to geocode places that are not counties. */
  stateCode?: string;
  /** Designated places with no county FIPS. Geocoded when the ZIP list is empty. */
  unresolvedPlaces?: string[];
}

interface FemaArea {
  femaDeclarationString?: string;
  disasterNumber?: number;
  state?: string;
  declarationType?: string;
  declarationDate?: string;
  incidentType?: string;
  declarationTitle?: string;
  incidentBeginDate?: string;
  fipsStateCode?: string;
  fipsCountyCode?: string;
  designatedArea?: string;
}

interface FrDocument {
  document_number: string;
  title: string;
  abstract?: string | null;
  html_url: string;
  publication_date?: string;
}

export function calendarDate(iso: string | null | undefined): string | null {
  const match = iso?.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function cleanProclamationTitle(title: string): string {
  const text = title.replace(/\.pdf$/i, "").replace(/\s+/g, " ").trim();
  const duplicated = text.match(/^(.+?):\s*\1\s+(.+)$/i);
  return duplicated ? duplicated[2] : text;
}

export function titleCase(raw: string): string {
  return raw
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word, i) => (i > 0 && SMALL.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Hazard words from the declaration, not the legal form ("major disaster declaration"). */
export function disasterType(incidentType: string | undefined, title: string): string {
  const text = `${incidentType ?? ""} ${title}`;
  const rules: Array<[string, RegExp]> = [
    ["Hurricane", /\bhurricane\b|\btyphoon\b|\btropical storm\b/i],
    ["Tornado", /\btornado/i],
    ["Wildfire", /\bwild\s*fire/i],
    ["Fire", /\bfire\b/i],
    ["Flood", /\bflood/i],
    ["Power outage", /\bpower outage\b|\bblackout\b/i],
    ["Winter storm", /\bwinter storm\b|\bsnowstorm\b|\bice storm\b|\bblizzard\b|\bfreezing\b/i],
    ["Earthquake", /\bearthquake\b/i],
    ["Mudslide", /\bmudslide\b|\blandslide\b/i],
    ["Coastal storm", /\bcoastal storm\b|\bnor'?easter\b/i],
    ["Severe storm", /\bsevere storms?\b|\bstraight-line winds?\b/i],
    ["Drought", /\bdrought\b/i],
  ];
  const found = rules.filter(([, re]) => re.test(text)).map(([label]) => label);
  const labels = found.filter((label) => label !== "Fire" || !found.includes("Wildfire"));
  const specific = labels.filter((label) => label !== "Severe storm");
  const chosen = specific.length ? specific : labels;
  if (chosen.length) return chosen.join(", ");
  return incidentType ? titleCase(incidentType) : "Disaster";
}

function placeName(code: string | undefined): string {
  if (!code) return "Unknown state";
  return STATES[code] ?? code;
}

function emptyRow(partial: Pick<PowerAutomateDigestRow, "disasterName" | "stateTerritoryDeclaringEmergency" | "declarationSource" | "countiesAffected" | "typeOfDisaster" | "dateOfDeclaration" | "dateOfDisaster" | "appliedForFederalAssistance" | "sourceEventId" | "sourceAlertAt" | "sourceUrl">): PowerAutomateDigestRow {
  return {
    activationCutoffDate: null,
    daysToActivateCutoff: null,
    eligibleRegistrants: null,
    r4rActivated: "Unknown",
    r4rActivationStartDate: null,
    r4rActivationEndDate: null,
    reasonForNotActivatingR4r: null,
    notes: null,
    currentDisastersActivated: null,
    activationsToDate: null,
    disastersPendingReview: null,
    ...partial,
  };
}

function disasterName(title: string, stateCode: string | undefined, places?: FemaArea[]): string {
  const name = titleCase(title);
  const reservations = (places ?? []).filter((area) => (area.fipsCountyCode ?? "").replace(/\D/g, "").padStart(3, "0") === "000" && area.designatedArea && !/statewide/i.test(area.designatedArea));
  const counties = (places ?? []).filter((area) => (area.fipsCountyCode ?? "").replace(/\D/g, "").padStart(3, "0") !== "000");
  if (!counties.length && reservations.length) {
    const where = [...new Set(reservations.map((area) => area.designatedArea!.trim()))].join(", ");
    return name.toLowerCase().includes(where.toLowerCase()) ? name : `${name}, ${where}`;
  }
  const where = placeName(stateCode);
  if (!stateCode || name.toLowerCase().includes(where.toLowerCase())) return name;
  return `${name}, ${where}`;
}

const GENERIC_HAZARD = new Set("flood flooding storm storms severe hurricane tornado tornadoes wildfire wildfires fire earthquake mudslide mudslides landslide landslides drought coastal winds wind debris".split(" "));

function sameIncident(a: string, b: string): boolean {
  const tokens = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 3 && !GENERIC_HAZARD.has(word));
  const right = new Set(tokens(b));
  return tokens(a).some((word) => right.has(word));
}

/** One sheet row per FEMA declaration. County rows collapse; ZIP codes come from the designated counties. */
export function femaAreasToDeclarations(rows: FemaArea[], fromDate: string): SheetDeclaration[] {
  const groups = new Map<string, FemaArea[]>();
  for (const row of rows) {
    const key = row.femaDeclarationString;
    const declared = calendarDate(row.declarationDate);
    if (!key || !declared || declared < fromDate || !row.disasterNumber) continue;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.entries()]
    .map(([key, areas]) => {
      const first = areas[0];
      const places: DesignatedPlace[] = areas.map((area) => ({
        stateFips: area.fipsStateCode,
        countyFips: area.fipsCountyCode,
        name: area.designatedArea,
      }));
      const zips = zipsForPlaces(places);
      const unresolved = zips.length
        ? undefined
        : [...new Set(areas.map((area) => area.designatedArea?.trim()).filter((name): name is string => !!name))];
      const declared = calendarDate(first.declarationDate);
      const happened = calendarDate(first.incidentBeginDate);
      const source = `https://www.fema.gov/disaster/${first.disasterNumber}`;
      return {
        key: `fema:${key}`,
        stateCode: first.state,
        unresolvedPlaces: unresolved,
        row: emptyRow({
          disasterName: disasterName(first.declarationTitle || key, first.state, areas),
          stateTerritoryDeclaringEmergency: "Federal",
          declarationSource: source,
          countiesAffected: zips.length ? zips.join(", ") : null,
          typeOfDisaster: disasterType(first.incidentType, first.declarationTitle ?? ""),
          dateOfDeclaration: declared,
          dateOfDisaster: happened,
          appliedForFederalAssistance: "Yes",
          sourceEventId: first.disasterNumber!,
          sourceAlertAt: first.declarationDate ?? declared ?? "",
          sourceUrl: source,
        }),
      };
    })
    .sort((a, b) => (b.row.dateOfDeclaration ?? "").localeCompare(a.row.dateOfDeclaration ?? "") || a.key.localeCompare(b.key));
}

const SBA_DECLARATION = /\bDeclaration\b.*\b(?:Disaster|Emergency)\b/i;

/** SBA-only declarations. Presidential notices repeat a FEMA declaration and are not a second disaster. */
export function sbaNoticesToDeclarations(docs: FrDocument[], fromDate: string): SheetDeclaration[] {
  const out: SheetDeclaration[] = [];
  for (const doc of docs) {
    const declared = doc.publication_date?.slice(0, 10);
    if (!declared || declared < fromDate) continue;
    if (!SBA_DECLARATION.test(doc.title) || /\bMilitary Reservist\b/i.test(doc.title)) continue;
    const text = `${doc.title}. ${doc.abstract ?? ""}`;
    if (/\bPresidential\b/i.test(doc.title) || /FEMA-\s?\d{4}-(?:DR|EM)\b/i.test(text)) continue;
    const state = text.match(/\bState of ([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/)?.[1];
    const code = state ? Object.entries(STATES).find(([, name]) => name.toLowerCase() === state.toLowerCase())?.[0] : undefined;
    const dated = text.match(/\bdated\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/);
    const months: Record<string, string> = { january: "01", february: "02", march: "03", april: "04", may: "05", june: "06", july: "07", august: "08", september: "09", october: "10", november: "11", december: "12" };
    const month = dated ? months[dated[1].toLowerCase()] : undefined;
    const declaredOn = dated && month ? `${dated[3]}-${month}-${dated[2].padStart(2, "0")}` : undefined;
    const incident = doc.abstract?.match(/Incident:\s*([^.]+)/i)?.[1]?.replace(/\s+/g, " ").trim();
    const zips = zipsForNamedCounties(code, text);
    out.push({
      key: `sba:${doc.document_number}`,
      row: emptyRow({
        disasterName: disasterName(incident || doc.title.replace(/\s+/g, " ").trim(), code),
        stateTerritoryDeclaringEmergency: "Federal",
        declarationSource: doc.html_url,
        countiesAffected: zips.length ? zips.join(", ") : null,
        typeOfDisaster: disasterType(undefined, text),
        dateOfDeclaration: declaredOn ?? declared,
        dateOfDisaster: null,
        appliedForFederalAssistance: "Yes",
        sourceEventId: Number(doc.document_number.replace(/\D/g, "").slice(-9)) || 0,
        sourceAlertAt: `${declared}T00:00:00.000Z`,
        sourceUrl: doc.html_url,
      }),
    });
  }
  return out;
}

/** Official state proclamations only. Press, requests, and FEMA copies are not declarations. */
export function stateAlertsToDeclarations(alerts: AlertRow[], fromDate: string): SheetDeclaration[] {
  const out: SheetDeclaration[] = [];
  for (const alert of alerts) {
    if (alert.level !== "state" || alert.official !== 1 || alert.status !== "declared" || alert.type !== "new" || !alert.url) continue;
    if (/^https?:\/\//i.test(alert.title) || /\blink to\b/i.test(alert.title)) continue;
    const classified = classify(alert.title, { level: "state", state: alert.state ?? undefined });
    if (!classified || classified.status !== "declared") continue;
    const declared = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(alert.at));
    if (!declared || declared < fromDate) continue;
    const listed = alert.title.match(/\b(?:counties|parishes) of ([^.]{0,500})/i)?.[1] ?? "";
    const listNames = listed
      .replace(/\bcontiguous\b/gi, " ")
      .replace(/\band\b/gi, ",")
      .split(",")
      .map((part) => part.replace(/\b(?:counties|parishes|county|parish)\b/gi, " ").trim())
      .filter((part) => part.length > 1);
    const named = zipsForNamedCounties(alert.state ?? undefined, alert.title);
    const fromList = named.length ? [] : zipsForCountyNames(alert.state ?? undefined, listNames);
    const zips = named.length ? named : fromList.length ? fromList : alert.state && /\bstatewide\b/i.test(alert.title) ? zipsForPlaces([{ stateFips: STATE_FIPS[alert.state], name: "Statewide" }]) : [];
    const source = alert.url;
    out.push({
      key: `state:${source}`,
      row: emptyRow({
        disasterName: cleanProclamationTitle(alert.title),
        stateTerritoryDeclaringEmergency: alert.state ? stateName(alert.state) : null,
        declarationSource: source,
        countiesAffected: zips.length ? zips.join(", ") : null,
        typeOfDisaster: disasterType(undefined, alert.title),
        dateOfDeclaration: declared,
        dateOfDisaster: null,
        appliedForFederalAssistance: "Unknown",
        sourceEventId: alert.event_id,
        sourceAlertAt: alert.at,
        sourceUrl: source,
      }),
    });
  }
  return out;
}

async function femaAreas(fromIso: string): Promise<FemaArea[]> {
  const areas: FemaArea[] = [];
  for (let skip = 0; ; skip += 1000) {
    const filter = `declarationDate ge '${fromIso}'`;
    const url = `${FEMA}?$filter=${encodeURIComponent(filter)}&$orderby=${encodeURIComponent("declarationDate desc")}&$top=1000&$skip=${skip}`;
    const body = await fetchJson<{ DisasterDeclarationsSummaries: FemaArea[] }>(url, { conditional: false, timeoutMs: 30_000 });
    const page = body?.DisasterDeclarationsSummaries ?? [];
    areas.push(...page);
    if (page.length < 1000) break;
  }
  return areas;
}

async function sbaNotices(fromDate: string, toDate: string): Promise<FrDocument[]> {
  const url = new URL(SBA);
  url.searchParams.set("per_page", "100");
  url.searchParams.set("order", "newest");
  url.searchParams.append("conditions[agencies][]", "small-business-administration");
  url.searchParams.append("conditions[type][]", "NOTICE");
  url.searchParams.set("conditions[publication_date][gte]", fromDate);
  url.searchParams.set("conditions[publication_date][lte]", toDate);
  for (const field of ["document_number", "title", "abstract", "html_url", "publication_date"]) url.searchParams.append("fields[]", field);
  const body = await fetchJson<{ results: FrDocument[] }>(url.toString(), { conditional: false, timeoutMs: 30_000 });
  return body?.results ?? [];
}

export function seedSheetPosted(store: Store): void {
  let keys: string[] = [];
  try {
    keys = JSON.parse(readFileSync(SEED, "utf8")) as string[];
  } catch {
    return;
  }
  for (const key of keys) store.markSheetPosted(key);
}

export async function loadSheetDeclarations(fromDate: string, alerts: AlertRow[] = []): Promise<SheetDeclaration[]> {
  const fromIso = `${fromDate}T00:00:00.000Z`;
  const toDate = new Date().toISOString().slice(0, 10);
  const [areas, notices] = await Promise.all([femaAreas(fromIso), sbaNotices(fromDate, toDate)]);
  const fema = femaAreasToDeclarations(areas, fromDate);
  const byKey = new Map<string, SheetDeclaration>();
  for (const row of fema) byKey.set(row.key, row);
  for (const row of sbaNoticesToDeclarations(notices, fromDate)) {
    const incident = notices.find((doc) => row.key === `sba:${doc.document_number}`)?.abstract?.match(/Incident:\s*([^.]+)/i)?.[1] ?? row.row.disasterName;
    const duplicate = fema.some((existing) => {
      const place = existing.row.disasterName.split(", ").slice(1).join(", ");
      return place.length > 0 && row.row.disasterName.toLowerCase().includes(place.toLowerCase()) && sameIncident(incident, existing.row.disasterName);
    });
    if (!duplicate && !byKey.has(row.key)) byKey.set(row.key, row);
  }
  for (const row of stateAlertsToDeclarations(alerts, fromDate)) {
    if (!byKey.has(row.key)) byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

/**
 * Posts declaration rows that are not already on the sheet.
 * Marks each row only after its POST succeeds, so a failed batch can be retried without skipping the rest.
 */
function sheetToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Declarations in the window that have not been posted yet. Does not call the webhook. */
export async function listUnpostedDeclarations(store: Store, days = 21): Promise<SheetDeclaration[]> {
  seedSheetPosted(store);
  const fromDate = shiftIsoDate(sheetToday(), -days);
  const alerts = store.alertsBetween(`${fromDate}T00:00:00.000Z`, new Date(Date.now() + 86_400_000).toISOString());
  const found = await loadSheetDeclarations(fromDate, alerts);
  const fresh = found.filter((row) => !store.hasSheetPosted(row.key));
  await fillZipsByGeocode(fresh, store);
  return fresh;
}

/** When FEMA names a reservation instead of a county, Mapbox supplies the county and the ZIP list comes from that county. */
export async function fillZipsByGeocode(rows: SheetDeclaration[], store?: Store): Promise<void> {
  for (const row of rows) {
    if (row.row.countiesAffected || !row.unresolvedPlaces?.length || !row.stateCode) continue;
    const counties = new Set<string>();
    for (const place of row.unresolvedPlaces) {
      const cacheKey = `${row.stateCode}|${place.toLowerCase()}`;
      let names = store?.geocodedCounties(cacheKey);
      if (names === undefined) {
        try {
          names = await mapboxCounties(place, row.stateCode);
        } catch (err) {
          console.error(`[sheet] geocode failed for ${place}: ${err instanceof Error ? err.message : err}`);
          continue;
        }
        if (mapboxConfigured()) store?.rememberGeocode(cacheKey, names);
      }
      for (const name of names) counties.add(name);
    }
    const zips = zipsForCountyNames(row.stateCode, [...counties]);
    if (zips.length) row.row.countiesAffected = zips.join(", ");
  }
}


export async function postUnpostedDeclarations(store: Store, days = 21): Promise<number> {
  const fresh = await listUnpostedDeclarations(store, days);
  if (!fresh.length) {
    console.log(`[sheet] no new declarations in the last ${days} days`);
    return 0;
  }
  if (!powerAutomateConfigured()) {
    console.log(`[sheet] POWER_AUTOMATE_WEBHOOK_URL unset; ${fresh.length} declaration(s) not posted`);
    return 0;
  }
  let posted = 0;
  for (const row of fresh) {
    await postPowerAutomateRow(row.row);
    store.markSheetPosted(row.key);
    posted++;
    const zips = row.row.countiesAffected ? row.row.countiesAffected.split(", ").length : 0;
    console.log(`[sheet] ${row.row.disasterName} | ${row.row.stateTerritoryDeclaringEmergency} | ${row.row.typeOfDisaster} | declared ${row.row.dateOfDeclaration} | happened ${row.row.dateOfDisaster ?? "unknown"} | ${zips} zips`);
  }
  console.log(`[sheet] posted ${posted} declaration row(s)`);
  return posted;
}

export function writeSheetPostedSeed(store: Store): void {
  writeFileSync(SEED, `${JSON.stringify(store.sheetPostedKeys(), null, 2)}\n`);
}

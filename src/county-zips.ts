import { readFileSync } from "node:fs";

/** Census 2020 ZCTA-to-county relationship, keyed by 5-digit county FIPS. */
const ZIPS = JSON.parse(readFileSync(new URL("../config/county-zips.json", import.meta.url), "utf8")) as Record<string, string[]>;
const NAMES = JSON.parse(readFileSync(new URL("../config/county-names.json", import.meta.url), "utf8")) as Record<string, string>;

/** USPS code → 2-digit FIPS, including territories the Census crosswalk covers. */
export const STATE_FIPS: Record<string, string> = {
  AL: "01", AK: "02", AZ: "04", AR: "05", CA: "06", CO: "08", CT: "09", DE: "10", DC: "11",
  FL: "12", GA: "13", HI: "15", ID: "16", IL: "17", IN: "18", IA: "19", KS: "20", KY: "21",
  LA: "22", ME: "23", MD: "24", MA: "25", MI: "26", MN: "27", MS: "28", MO: "29", MT: "30",
  NE: "31", NV: "32", NH: "33", NJ: "34", NM: "35", NY: "36", NC: "37", ND: "38", OH: "39",
  OK: "40", OR: "41", PA: "42", RI: "44", SC: "45", SD: "46", TN: "47", TX: "48", UT: "49",
  VT: "50", VA: "51", WA: "53", WV: "54", WI: "55", WY: "56", AS: "60", GU: "66", MP: "69",
  PR: "72", VI: "78",
};

const BY_NAME = new Map<string, string>();
for (const [fips, name] of Object.entries(NAMES)) BY_NAME.set(`${fips.slice(0, 2)}|${normalizeCounty(name)}`, fips);

export interface DesignatedPlace {
  stateFips?: string;
  countyFips?: string;
  name?: string;
}

export function normalizeCounty(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(county|counties|parish|parishes|borough|census area|municipality|municipio|city and borough|island)\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pad(value: string | undefined, size: number): string | undefined {
  const digits = (value ?? "").replace(/\D/g, "");
  if (!digits) return undefined;
  return digits.padStart(size, "0");
}

/** ZIP codes whose Census county overlaps a designated county. Statewide covers every ZIP in the state. */
export function zipsForPlaces(places: DesignatedPlace[], zips: Record<string, string[]> = ZIPS): string[] {
  const out = new Set<string>();
  for (const place of places) {
    const state = pad(place.stateFips, 2);
    const county = pad(place.countyFips, 3);
    if (!state || state === "00") continue;
    // County 000 is how FEMA records a reservation, not a statewide declaration.
    const statewide = /\bstatewide\b/i.test(place.name ?? "");
    if (statewide) {
      for (const [fips, list] of Object.entries(zips)) {
        if (fips.startsWith(state)) for (const zip of list) out.add(zip);
      }
      continue;
    }
    const geoid = county && county !== "000" ? `${state}${county}` : undefined;
    const named = place.name ? BY_NAME.get(`${state}|${normalizeCounty(place.name)}`) : undefined;
    const list = (geoid && zips[geoid]) || (named && zips[named]);
    if (list) for (const zip of list) out.add(zip);
  }
  return [...out].sort();
}

/** County names already split out of a proclamation, limited to counties in that state. */
export function zipsForCountyNames(stateCode: string | undefined, names: string[]): string[] {
  const state = stateCode ? STATE_FIPS[stateCode] : undefined;
  if (!state) return [];
  const places: DesignatedPlace[] = [];
  for (const name of names) {
    const fips = BY_NAME.get(`${state}|${normalizeCounty(name)}`);
    if (!fips) continue;
    places.push({ stateFips: fips.slice(0, 2), countyFips: fips.slice(2), name });
  }
  return zipsForPlaces(places);
}

/** County names mentioned in a proclamation, limited to counties that exist in that state. */
export function zipsForNamedCounties(stateCode: string | undefined, text: string): string[] {
  const state = stateCode ? STATE_FIPS[stateCode] : undefined;
  if (!state) return [];
  const found = new Set<string>();
  const re = /([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})\s+(?:Count(?:y|ies)|Parish(?:es)?|Boroughs?|Census Areas?|Municipios?)/g;
  for (const match of text.matchAll(re)) {
    const fips = BY_NAME.get(`${state}|${normalizeCounty(match[1])}`);
    if (fips) found.add(fips);
  }
  return zipsForPlaces([...found].map((fips) => ({ stateFips: fips.slice(0, 2), countyFips: fips.slice(2), name: NAMES[fips] })));
}

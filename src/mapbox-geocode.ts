import { config } from "./config.ts";
import { STATES } from "./states.ts";

const DROP = /\b(?:indian|reservation|reservations|tribe|tribal|nation|nations|pueblo|of|the|confederated|tribes|bands|and)\b/g;

/** Comparable place name: "Rosebud Indian Reservation" and "Rosebud" both become "rosebud". */
export function placeCore(name: string): string {
  return name.toLowerCase().replace(DROP, " ").replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
}

export interface MapboxFeature {
  properties?: {
    name?: string;
    feature_type?: string;
    context?: {
      region?: { region_code?: string };
      district?: { name?: string };
    };
  };
}

/**
 * Counties Mapbox actually matched in the expected state.
 * A street or a same-ish name in another state is ignored, so "Yakama" does not become "Yakima".
 */
export function countiesFromFeatures(features: MapboxFeature[], place: string, stateCode: string): string[] {
  const want = stateCode.toUpperCase();
  const query = placeCore(place);
  if (!query) return [];
  const counties: string[] = [];
  for (const feature of features) {
    const props = feature.properties ?? {};
    const region = props.context?.region?.region_code?.toUpperCase();
    if (region !== want) continue;
    const name = props.name ?? "";
    if (placeCore(name) !== query) continue;
    const district = props.context?.district?.name;
    if (district && !counties.includes(district)) counties.push(district);
    if (props.feature_type === "district" && name && !counties.includes(name)) counties.push(name);
  }
  return counties;
}

async function forward(query: string): Promise<MapboxFeature[]> {
  const token = config.mapboxAccessToken;
  if (!token) return [];
  const url = new URL("https://api.mapbox.com/search/geocode/v6/forward");
  url.searchParams.set("q", query);
  url.searchParams.set("country", "us");
  url.searchParams.set("types", "district,place,locality");
  url.searchParams.set("limit", "5");
  url.searchParams.set("autocomplete", "false");
  url.searchParams.set("access_token", token);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Mapbox geocoding failed (${res.status})`);
  const body = (await res.json()) as { features?: MapboxFeature[] };
  return body.features ?? [];
}

export function mapboxConfigured(): boolean {
  return !!config.mapboxAccessToken;
}

/** County names for a designated place, or an empty list when Mapbox has no exact match in that state. */
export async function mapboxCounties(place: string, stateCode: string): Promise<string[]> {
  const state = STATES[stateCode];
  if (!state || !mapboxConfigured()) return [];
  const full = await forward(`${place}, ${state}`);
  const direct = countiesFromFeatures(full, place, stateCode);
  if (direct.length) return direct;
  const core = placeCore(place);
  const plain = place.toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!core || core === plain || core.split(" ").length > 3) return [];
  const narrowed = await forward(`${core}, ${state}`);
  return countiesFromFeatures(narrowed, core, stateCode);
}

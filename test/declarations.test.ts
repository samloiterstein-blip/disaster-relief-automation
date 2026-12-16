import assert from "node:assert/strict";
import { test } from "node:test";
import { zipsForPlaces } from "../src/county-zips.ts";
import { disasterType, femaAreasToDeclarations, sbaNoticesToDeclarations, stateAlertsToDeclarations } from "../src/declarations.ts";
import { countiesFromFeatures, placeCore } from "../src/mapbox-geocode.ts";
import type { AlertRow } from "../src/store.ts";

const nj = {
  femaDeclarationString: "DR-4967-NJ",
  disasterNumber: 4967,
  state: "NJ",
  declarationType: "DR",
  declarationDate: "2026-12-02T00:00:00.000Z",
  incidentType: "Coastal Storm",
  declarationTitle: "SEVERE STORMS",
  incidentBeginDate: "2026-09-25T00:00:00.000Z",
  fipsStateCode: "34",
  fipsCountyCode: "001",
  designatedArea: "Atlantic County",
};

test("one FEMA declaration becomes one row with the declaration as the source", () => {
  const [row] = femaAreasToDeclarations(
    [nj, { ...nj, fipsCountyCode: "009", designatedArea: "Cape May County" }],
    "2026-11-25",
  );
  assert.equal(row.key, "fema:DR-4967-NJ");
  assert.equal(row.row.disasterName, "Severe Storms, New Jersey");
  assert.equal(row.row.stateTerritoryDeclaringEmergency, "Federal");
  assert.equal(row.row.declarationSource, "https://www.fema.gov/disaster/4967");
  assert.equal(row.row.typeOfDisaster, "Coastal storm");
  assert.equal(row.row.dateOfDeclaration, "2026-12-02");
  assert.equal(row.row.dateOfDisaster, "2026-09-25");
  assert.equal(row.row.notes, null);
  const zips = row.row.countiesAffected?.split(", ") ?? [];
  const atlantic = zipsForPlaces([{ stateFips: "34", countyFips: "001", name: "Atlantic County" }]);
  assert.ok(zips.length > atlantic.length);
  assert.ok(zips.includes("08201"));
  assert.deepEqual(zips, [...zips].sort());
});

test("a tribal designation does not expand to every ZIP in the state", () => {
  const [row] = femaAreasToDeclarations(
    [{
      femaDeclarationString: "DR-4960-SD",
      disasterNumber: 4960,
      state: "SD",
      declarationDate: "2026-12-01T00:00:00.000Z",
      incidentType: "Severe Storm",
      declarationTitle: "SEVERE STORM AND STRAIGHT-LINE WINDS",
      incidentBeginDate: "2026-08-11T00:00:00.000Z",
      fipsStateCode: "46",
      fipsCountyCode: "000",
      designatedArea: "Rosebud Indian Reservation",
    }],
    "2026-11-25",
  );
  assert.equal(row.row.countiesAffected, null);
  assert.equal(row.row.disasterName, "Severe Storm and Straight-line Winds, Rosebud Indian Reservation");
  assert.equal(row.row.declarationSource, "https://www.fema.gov/disaster/4960");
});

test("disaster type names the hazard", () => {
  assert.equal(disasterType("Hurricane", "HURRICANE ISAIAS"), "Hurricane");
  assert.equal(disasterType("Fire", "WILDFIRES"), "Wildfire");
  assert.equal(disasterType("Severe Storm", "SEVERE STORMS, STRAIGHT-LINE WINDS, TORNADOES, AND FLOODING"), "Tornado, Flood");
  assert.equal(disasterType(undefined, "Governor declares a state of emergency after the power outage"), "Power outage");
});

test("presidential SBA notices are not a second copy of a FEMA declaration", () => {
  const rows = sbaNoticesToDeclarations(
    [
      {
        document_number: "2026-24898",
        title: "Presidential Declaration of a Major Disaster for the State of New Mexico",
        abstract: "FEMA-4964-DR",
        html_url: "https://www.federalregister.gov/documents/2026/12/09/2026-24898",
        publication_date: "2026-12-09",
      },
      {
        document_number: "2026-25342",
        title: "Administrative Declaration of a Disaster for the State of Alabama",
        abstract: "Incident: severe storms. Baldwin County and Mobile County.",
        html_url: "https://www.federalregister.gov/documents/2026/12/14/2026-25342",
        publication_date: "2026-12-14",
      },
    ],
    "2026-11-25",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, "sba:2026-25342");
  assert.equal(rows[0].row.stateTerritoryDeclaringEmergency, "Federal");
  assert.match(rows[0].row.declarationSource, /federalregister\.gov/);
  assert.match(rows[0].row.countiesAffected ?? "", /36526|36602/);
});

test("press and requests are not sheet rows", () => {
  const base: AlertRow = {
    id: 1,
    at: "2026-12-10T18:00:00.000Z",
    type: "new",
    status: "declared",
    level: "state",
    kind: "state_emergency",
    state: "FL",
    official: 1,
    event_id: 7,
    source_id: "fl",
    source_name: "Florida Governor",
    title: "Governor declares a state of emergency for flooding in Miami-Dade County",
    url: "https://www.flgov.com/order/1",
  };
  const rows = stateAlertsToDeclarations(
    [base, { ...base, id: 2, official: 0, url: "https://news.example/a" }, { ...base, id: 3, status: "requested", url: "https://www.flgov.com/request" }],
    "2026-11-25",
  );
  assert.equal(rows.length, 1);
  assert.equal(stateAlertsToDeclarations([{ ...base, id: 4, title: "Link to 2026 State of Colorado Executive Orders for Emergency Declarations", url: "https://www.colorado.gov/orders" }], "2026-11-25").length, 0);
  assert.equal(stateAlertsToDeclarations([{ ...base, id: 5, title: "D 2026 025", url: "https://www.colorado.gov/d-2026-025" }], "2026-11-25").length, 0);
  assert.equal(rows[0].row.stateTerritoryDeclaringEmergency, "Florida");
  assert.equal(rows[0].row.declarationSource, "https://www.flgov.com/order/1");
  assert.equal(rows[0].row.typeOfDisaster, "Flood");
  assert.ok((rows[0].row.countiesAffected ?? "").length > 0);
});

test("Mapbox county match stays in the named state and ignores a near spelling", () => {
  assert.equal(placeCore("Rosebud Indian Reservation"), "rosebud");
  const features = [
    { properties: { name: "Rosebud", feature_type: "place", context: { region: { region_code: "SD" }, district: { name: "Todd County" } } } },
    { properties: { name: "Rosebud", feature_type: "place", context: { region: { region_code: "TX" }, district: { name: "Falls County" } } } },
    { properties: { name: "Yakima", feature_type: "place", context: { region: { region_code: "WA" }, district: { name: "Yakima County" } } } },
  ];
  assert.deepEqual(countiesFromFeatures(features, "Rosebud Indian Reservation", "SD"), ["Todd County"]);
  assert.deepEqual(countiesFromFeatures(features, "Yakama Reservation", "WA"), []);
});

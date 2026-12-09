import assert from "node:assert/strict";
import test from "node:test";
import { watchVerdict } from "../src/watch-status.ts";

const sources = [
  { id: "ms-press", state: "MS" },
  { id: "ms-orders", state: "MS" },
  { id: "ms-em", state: "MS" },
  { id: "pa-press", state: "PA" },
  { id: "pa-proclamations", state: "PA" },
  { id: "pa-em", state: "PA" },
  { id: "nh-em", state: "NH" },
  { id: "openfema-declarations" },
];

test("a few sites down in a state stays green", () => {
  const verdict = watchVerdict(sources, ["ms-orders", "ms-em", "pa-press", "pa-em"]);
  assert.equal(verdict.status, "succeeded");
  assert.deepEqual(verdict.darkStates, []);
});

test("every site in a state is yellow", () => {
  const verdict = watchVerdict(sources, ["nh-em", "ms-orders"]);
  assert.equal(verdict.status, "degraded");
  assert.deepEqual(verdict.darkStates, ["NH"]);
});

test("OpenFEMA down fails the watch", () => {
  const verdict = watchVerdict(sources, ["openfema-declarations"]);
  assert.equal(verdict.status, "failed");
});

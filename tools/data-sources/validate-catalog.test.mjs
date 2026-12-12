import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { validateCatalog } from "./validate-catalog.mjs";

const catalogPath = new URL("../../data-sources/catalog.json", import.meta.url);
const catalog = JSON.parse(await readFile(catalogPath, "utf8"));

test("the maintained source catalog satisfies its schema and provenance rules", () => {
  assert.deepEqual(validateCatalog(catalog), []);
});

test("no current source is allowed into the importer without verified evidence", () => {
  assert.equal(catalog.sources.some((source) => source.import.status === "eligible"), false);
});

test("a complete official GTFS source with a verified licence can pass the import gate", () => {
  const complete = {
    schemaVersion: 1,
    reviewedAt: "2026-12-12",
    importPolicy: {
      requiredCoverage: ["routeGeometry", "stopCoordinates", "routeStopSequence", "tripSchedules", "serviceCalendar"]
    },
    sources: [{
      id: "official-sample-feed",
      authority: "official",
      url: "https://transport.mos.ru/data/feed.zip",
      reviewedAt: "2026-12-12",
      structuredDataStatus: "yes",
      licence: { status: "verified", name: "CC BY 4.0" },
      coverage: {
        routeGeometry: true,
        stopCoordinates: true,
        routeStopSequence: true,
        tripSchedules: true,
        serviceCalendar: true
      },
      import: { status: "eligible" }
    }]
  };
  assert.deepEqual(validateCatalog(complete), []);
});

test("third-party sources cannot be marked import-eligible", () => {
  const invalid = structuredClone(catalog);
  invalid.sources[3].import.status = "eligible";
  invalid.sources[3].import.reason = undefined;
  assert.ok(validateCatalog(invalid).some((message) => message.includes("only official sources")));
});

test("a source with an unverified licence cannot pass the import gate", () => {
  const invalid = structuredClone(catalog);
  const source = invalid.sources[0];
  source.import.status = "eligible";
  source.import.reason = undefined;
  source.structuredDataStatus = "yes";
  source.licence.status = "unverified";
  source.coverage = Object.fromEntries(invalid.importPolicy.requiredCoverage.map((field) => [field, true]));
  const errors = validateCatalog(invalid);
  assert.ok(errors.some((message) => message.includes("verified reuse licence")));
});

test("duplicate source identifiers are rejected", () => {
  const invalid = structuredClone(catalog);
  invalid.sources.push(structuredClone(invalid.sources[0]));
  assert.ok(validateCatalog(invalid).some((message) => message.includes("is duplicated")));
});

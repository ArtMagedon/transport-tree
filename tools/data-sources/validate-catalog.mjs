import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const OFFICIAL_HOST = /^(?:[a-z0-9-]+\\.)*mos\\.ru$/i;
const DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;
const VALID_AUTHORITIES = new Set(["official", "third_party"]);
const VALID_IMPORT_STATUSES = new Set(["eligible", "blocked", "reference_only"]);
const VALID_LICENCE_STATUSES = new Set(["verified", "not_stated", "unverified"]);

export function validateCatalog(catalog) {
  const errors = [];
  const fail = (message) => errors.push(message);

  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    return ["catalog must be a JSON object"];
  }
  if (catalog.schemaVersion !== 1) fail("schemaVersion must equal 1");
  if (!DATE_RE.test(catalog.reviewedAt ?? "") || Number.isNaN(Date.parse(catalog.reviewedAt))) {
    fail("reviewedAt must be a valid YYYY-MM-DD date");
  }
  if (!Array.isArray(catalog.sources) || catalog.sources.length === 0) {
    fail("sources must be a non-empty array");
    return errors;
  }

  const ids = new Set();
  for (const [index, source] of catalog.sources.entries()) {
    const prefix = `sources[${index}]`;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      fail(`${prefix} must be an object`);
      continue;
    }
    if (typeof source.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.id)) {
      fail(`${prefix}.id must be a kebab-case identifier`);
    } else if (ids.has(source.id)) {
      fail(`${prefix}.id is duplicated: ${source.id}`);
    } else {
      ids.add(source.id);
    }

    if (!VALID_AUTHORITIES.has(source.authority)) fail(`${prefix}.authority is invalid`);
    if (typeof source.url !== "string") {
      fail(`${prefix}.url is required`);
    } else {
      try {
        const url = new URL(source.url);
        if (url.protocol !== "https:") fail(`${prefix}.url must use HTTPS`);
        if (source.authority === "official" && !OFFICIAL_HOST.test(url.hostname)) {
          fail(`${prefix}.url for an official source must use a mos.ru host`);
        }
      } catch {
        fail(`${prefix}.url is not a valid URL`);
      }
    }

    if (!DATE_RE.test(source.reviewedAt ?? "") || Number.isNaN(Date.parse(source.reviewedAt))) {
      fail(`${prefix}.reviewedAt must be a valid YYYY-MM-DD date`);
    }
    if (!VALID_IMPORT_STATUSES.has(source.import?.status)) {
      fail(`${prefix}.import.status is invalid`);
    } else if (source.import.status !== "eligible" && !source.import.reason) {
      fail(`${prefix}.import.reason is required for a non-eligible source`);
    }

    if (!VALID_LICENCE_STATUSES.has(source.licence?.status)) {
      fail(`${prefix}.licence.status is invalid`);
    } else if (source.licence.status === "verified" && !source.licence.name) {
      fail(`${prefix}.licence.name is required when the licence is verified`);
    } else if (source.licence.status !== "verified" && source.licence.name) {
      fail(`${prefix}.licence.name cannot be asserted unless the licence is verified`);
    }

    if (source.import?.status === "eligible") {
      if (source.authority !== "official") fail(`${prefix}: only official sources may be import-eligible`);
      if (source.licence?.status !== "verified") fail(`${prefix}: a verified reuse licence is required`);
      if (source.structuredDataStatus !== "yes") fail(`${prefix}: machine-readable data must be confirmed`);
      for (const field of catalog.importPolicy?.requiredCoverage ?? []) {
        if (source.coverage?.[field] !== true) {
          fail(`${prefix}: required coverage field "${field}" must be true`);
        }
      }
    }
  }
  return errors;
}

async function main() {
  const file = resolve(process.cwd(), "data-sources/catalog.json");
  let catalog;
  try {
    catalog = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    console.error(`Cannot read ${file}: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const errors = validateCatalog(catalog);
  if (errors.length > 0) {
    console.error("Data-source catalog validation failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const eligible = catalog.sources.filter((source) => source.import.status === "eligible").length;
  console.log(`Data-source catalog valid: ${catalog.sources.length} sources; ${eligible} import-eligible.`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  await main();
}

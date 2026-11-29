import assert from "node:assert/strict";
import { test } from "node:test";
import { indexBases, matchesRequirement, worldForBase } from "../server/index-bases.mjs";

test("version requirements", () => {
  assert.ok(matchesRequirement(">=0.6.8", "0.6.8"));
  assert.ok(matchesRequirement(">=0.6.8", "0.6.10"));
  assert.ok(!matchesRequirement(">=0.6.8", "0.6.7"));
  assert.ok(!matchesRequirement(">=0.6.7, <0.6.8", "0.6.8"));
  assert.ok(matchesRequirement("=0.6.7", "0.6.7"));
  assert.ok(!matchesRequirement("=0.6.7", "0.6.8"));
  assert.ok(matchesRequirement("*", "0.6.7"));
  // A bare version is a caret requirement.
  assert.ok(matchesRequirement("0.6.7", "0.6.9"));
  assert.ok(!matchesRequirement("0.6.7", "0.7.0"));
  assert.ok(!matchesRequirement("^0.0.3", "0.0.4"));
  assert.ok(matchesRequirement("^1.2.3", "1.9.0"));
  assert.ok(!matchesRequirement("~1.2.3", "1.3.0"));
  assert.throws(() => matchesRequirement(">=0.6", "0.6.8"), /unsupported/);
});

test("an index's bases always include its archipelago_version", () => {
  assert.deepEqual(indexBases({ archipelago_version: "0.6.7", bases: [] }), ["0.6.7"]);
  assert.deepEqual(indexBases({ archipelago_version: "0.6.7", bases: ["0.6.7", "0.6.8"] }), ["0.6.7", "0.6.8"]);
});

test("releases are limited by their inclusive bounds", () => {
  const world = {
    versions: { "1.0.0": {}, "1.1.0": { url: "https://example.com/v.apworld" } },
    releases: {
      "1.0.0": { max_ap_version: "0.6.7" },
      "1.1.0": { min_ap_version: "0.6.7" },
      "2.0.0": { min_ap_version: "0.6.8", url: "https://example.com/r.apworld" },
      "2.1.0": { min_ap_version: "0.6.8" },
    },
  };
  assert.deepEqual(worldForBase(world, "0.6.7").releases, { "1.0.0": {}, "1.1.0": { url: "https://example.com/v.apworld" } });
  assert.deepEqual(worldForBase(world, "0.6.8").releases, {
    "1.1.0": { url: "https://example.com/v.apworld" },
    "2.0.0": { url: "https://example.com/r.apworld" },
    "2.1.0": {},
  });
});

test("a release's own origin replaces the one in [versions]", () => {
  const world = { versions: { "1.0.0": {} }, releases: { "1.0.0": { local: "../a.apworld" } } };
  assert.deepEqual(worldForBase(world, "0.6.8").releases, { "1.0.0": { local: "../a.apworld" } });
});

test("a custom world that became a core world (Gauntlet Legends)", () => {
  const world = {
    versions: { "2.1.7": {} },
    releases: { "2.1.7": { max_ap_version: "0.6.7" } },
    base: { ">=0.6.8": { supported: true, default_version: "latest_supported" } },
  };
  assert.deepEqual(worldForBase(world, "0.6.7"), { supported: false, releases: { "2.1.7": {} } });
  assert.deepEqual(worldForBase(world, "0.6.8"), { supported: true, releases: {} });
});

test("a world only newer bases have (Castlevania II)", () => {
  const world = {
    disabled: true,
    releases: { "1.0.0": { url: "https://example.com/c.apworld", min_ap_version: "0.6.8" } },
    base: { ">=0.6.8": { disabled: false } },
  };
  assert.equal(worldForBase(world, "0.6.7"), null);
  assert.deepEqual(worldForBase(world, "0.6.8"), { supported: false, releases: { "1.0.0": { url: "https://example.com/c.apworld" } } });
});

test("a base has no world when nothing of it runs there", () => {
  assert.equal(worldForBase({ releases: { "1.0.0": { min_ap_version: "0.6.8" } } }, "0.6.7"), null);
  assert.equal(worldForBase({ supported: true, disabled: true }, "0.6.7"), null);
});

test("the core copy takes the place of an index release with its version", () => {
  const world = { supported: true, versions: { "0.6.8": {}, "1.0.0": {} } };
  assert.deepEqual(worldForBase(world, "0.6.8"), { supported: true, releases: { "1.0.0": {} } });
});

test("overlapping base tables are an error", () => {
  assert.throws(() => worldForBase({ base: { ">=0.6.7": {}, "=0.6.8": {} } }, "0.6.8"), /several \[base\] tables/);
});

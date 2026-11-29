import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBase, buildCatalog, catalogWithRuntimes, upgradeCatalog } from "../server/catalog.mjs";

function inputs(pyodide = "0.29.4") {
  return {
    pyodide: { version: pyodide, packages: ["pyyaml"] },
  };
}

const built = (version, analysisKey) => ({ version, analysisKey, analysis: { packages: [] } });

function runtime(coreKey, trackerKey, addonsKey = null) {
  return {
    core: { key: coreKey, result: { packages: ["pyyaml"] } },
    trackers: [{ ...built("0.3.8", trackerKey), addons: addonsKey && built("0.1.4", addonsKey) }],
  };
}

function items(version) {
  return [
    {
      kind: "core",
      version,
      analysisKey: `tunic-${version}`,
      analysis: {
        ok: true,
        module: "tunic",
        packages: [],
        worlds: [{ game: "TUNIC", checksum: `abc-${version}`, needs_yaml: false, disable_ut: false, map: null }],
      },
    },
  ];
}

function catalog(versions, { prefix = "old", pyodide, addons } = {}) {
  const bases = Object.fromEntries(
    versions.map((version) => [
      version,
      buildBase({ runtime: runtime(`${prefix}-core-${version}`, `${prefix}-tracker-${version}`, addons), items: items(version) }),
    ]),
  );
  return buildCatalog({ inputs: inputs(pyodide), version: "0.1.0", bases });
}

const newRuntimes = (versions) =>
  Object.fromEntries(versions.map((version) => [version, runtime(`new-core-${version}`, `new-tracker-${version}`)]));

test("each base has its own runtime and games", () => {
  const { bases } = catalog(["0.6.8", "0.6.7"]);
  assert.equal(bases["0.6.7"].core.bundle, "/bundles/core/old-core-0.6.7.zip");
  assert.equal(bases["0.6.8"].core.bundle, "/bundles/core/old-core-0.6.8.zip");
  assert.equal(bases["0.6.7"].games.TUNIC[0].checksum, "abc-0.6.7");
  assert.equal(bases["0.6.8"].games.TUNIC[0].checksum, "abc-0.6.8");
});

test("new runtimes keep the previous catalog's games", () => {
  const previous = catalog(["0.6.8", "0.6.7"]);
  const updated = catalogWithRuntimes(previous, { inputs: inputs(), runtimes: newRuntimes(["0.6.8", "0.6.7"]), version: "0.1.0+abc1234" });
  assert.equal(previous.kalapanaVersion, "0.1.0");
  assert.equal(updated.kalapanaVersion, "0.1.0+abc1234");
  for (const version of ["0.6.7", "0.6.8"]) {
    assert.equal(updated.bases[version].core.bundle, `/bundles/core/new-core-${version}.zip`);
    assert.equal(updated.bases[version].trackers[0].bundle,`/bundles/worlds/new-tracker-${version}.zip`);
    assert.deepEqual(updated.bases[version].games, previous.bases[version].games);
  }
  assert.equal(updated.generatedAt, previous.generatedAt);
});

test("a base without analyzed games waits, and a base the image dropped goes", () => {
  const previous = catalog(["0.6.7", "0.6.6"]);
  const updated = catalogWithRuntimes(previous, { inputs: inputs(), runtimes: newRuntimes(["0.6.8", "0.6.7"]) });
  assert.deepEqual(Object.keys(updated.bases), ["0.6.7"]);
});

test("tracker addons are listed when built, and dropped when a later runtime has none", () => {
  const withAddons = catalog(["0.6.8"], { addons: "addons" });
  assert.deepEqual(withAddons.bases["0.6.8"].trackers[0].addons, { version: "0.1.4", bundle: "/bundles/worlds/addons.zip", packages: [] });
  const without = catalogWithRuntimes(withAddons, { inputs: inputs(), runtimes: newRuntimes(["0.6.8"]) });
  assert.equal(without.bases["0.6.8"].trackers[0].addons, null);
});

test("trackers are listed newest first", () => {
  const trackers = ["0.3.9", "0.3.10", "0.3.3"].map((version) => ({ ...built(version, version), addons: null }));
  const section = buildBase({ runtime: { ...runtime("core", "tracker"), trackers }, items: [] });
  assert.deepEqual(section.trackers.map(({ version }) => version), ["0.3.10", "0.3.9", "0.3.3"]);
});

test("no mix when world bundles were built for other pinned versions", () => {
  const next = { inputs: inputs(), runtimes: newRuntimes(["0.6.8"]) };
  assert.equal(catalogWithRuntimes(catalog(["0.6.7"]), next), null);
  assert.equal(catalogWithRuntimes(catalog(["0.6.8"], { pyodide: "0.29.3" }), next), null);
  assert.equal(catalogWithRuntimes(null, next), null);
});

test("a schema 1 catalog becomes a catalog with one base", () => {
  const { schema, bases, ...shared } = catalog(["0.6.7"], { addons: "addons" });
  const { core, trackers: [{ addons: trackerAddons, ...tracker }], games } = bases["0.6.7"];
  const upgraded = upgradeCatalog({ schema: 1, archipelagoVersion: "0.6.7", ...shared, core, tracker, trackerAddons, games });
  assert.deepEqual(upgraded, { schema, bases, ...shared });
  assert.equal(upgradeCatalog(null), null);
  const current = catalog(["0.6.8"]);
  assert.equal(upgradeCatalog(current), current);
});

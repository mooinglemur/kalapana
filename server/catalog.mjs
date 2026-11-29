// Builds the catalog: what the browser needs to pick and load bundles for a room. It holds one section
// per Archipelago version (a "base"), each with its own core, tracker and games.
import { compareVersions } from "./semver.mjs";

const SCHEMA = 2;

const bundleFields = ({ version, analysisKey, analysis }) => ({
  version,
  bundle: `/bundles/worlds/${analysisKey}.zip`,
  packages: analysis.packages,
});

// A base's bundles, trackers newest first. A tracker's addons are null when it has none or they failed
// analysis.
function runtimeFields({ core, trackers }) {
  return {
    core: { bundle: `/bundles/core/${core.key}.zip`, packages: core.result.packages },
    trackers: trackers
      .map((tracker) => ({ ...bundleFields(tracker), addons: tracker.addons && bundleFields(tracker.addons) }))
      .sort((a, b) => compareVersions(b.version, a.version)),
  };
}

// The catalog section for one base, from its runtime and its analyzed items.
export function buildBase({ runtime, items }) {
  const games = {};
  for (const item of items) {
    const analysis = item.analysis;
    if (!analysis?.ok) continue;
    for (const world of analysis.worlds) {
      if (!world.checksum || world.game === "Archipelago") continue;
      const entries = (games[world.game] ??= []);
      const bundle = `/bundles/worlds/${item.analysisKey}.zip`;
      if (entries.some((entry) => entry.bundle === bundle && entry.version === item.version)) continue;
      entries.push({
        module: analysis.module,
        version: item.version,
        source: item.kind === "core" ? "core" : "index",
        checksum: world.checksum,
        bundle,
        packages: analysis.packages,
        needsYaml: world.needs_yaml,
        disableUt: world.disable_ut,
        map: world.map && { externalPack: world.map.external_pack, internalPack: world.map.internal_pack },
      });
    }
  }
  // Newest first: when several versions share a datapackage checksum, the browser takes the first.
  for (const entries of Object.values(games)) entries.sort((a, b) => compareVersions(b.version, a.version));
  return { ...runtimeFields(runtime), games };
}

// The whole catalog, from sections by Archipelago version.
export function buildCatalog({ inputs, version = null, bases, generatedAt = new Date().toISOString() }) {
  return {
    schema: SCHEMA,
    generatedAt,
    kalapanaVersion: version,
    pyodide: {
      version: inputs.pyodide.version,
      base: `/runtime/pyodide-${inputs.pyodide.version}/`,
      // Every vendored package, for an apworld the player supplies, which hasn't been analyzed.
      packages: inputs.pyodide.packages,
    },
    bases,
  };
}

// A schema 1 catalog, which described a single base, in the current schema.
export function upgradeCatalog(previous) {
  if (previous?.schema !== 1) return previous;
  const { generatedAt, kalapanaVersion, archipelagoVersion, pyodide, core, tracker, trackerAddons, games } = previous;
  return {
    schema: SCHEMA,
    generatedAt,
    kalapanaVersion,
    pyodide,
    bases: { [archipelagoVersion]: { core, trackers: [{ ...tracker, addons: trackerAddons }], games } },
  };
}

// The previous catalog's games with new runtimes, or null when that mix isn't safe: world bundles are
// compiled for an Archipelago and Pyodide version, so only bases this image still has are kept, and none
// if Pyodide changed. runtimes: { core, trackers } by Archipelago version.
export function catalogWithRuntimes(previous, { inputs, runtimes, version }) {
  if (previous?.schema !== SCHEMA || previous.pyodide?.version !== inputs.pyodide.version) return null;
  const bases = {};
  for (const [archipelago, runtime] of Object.entries(runtimes)) {
    const section = previous.bases[archipelago];
    if (section) bases[archipelago] = { ...runtimeFields(runtime), games: section.games };
  }
  if (!Object.keys(bases).length) return null;
  return buildCatalog({ inputs, version, bases, generatedAt: previous.generatedAt });
}

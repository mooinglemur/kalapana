// Refresh pipeline: fetch the index, download apworlds, analyze new ones in the sandbox, publish the
// catalog. Any pod may request a refresh; whichever pod holds the lease does the work.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { buildBase, buildCatalog, catalogWithRuntimes, upgradeCatalog } from "./catalog.mjs";
import { config } from "./config.mjs";
import { exists, publishDirectory, readJson, writeFileAtomic } from "./fsutil.mjs";
import { indexBases, worldForBase } from "./index-bases.mjs";
import { Lease } from "./lease.mjs";
import { log } from "./log.mjs";
import { ANALYZER_VERSION, paths } from "./paths.mjs";
import { limiter, runTask } from "./sandbox.mjs";

const run = promisify(execFile);
const MAX_APWORLD_BYTES = 128 * 2 ** 20;
const MAX_FAILURES_REPORTED = 1000;
// The analyzer loads every vendored Pyodide package, and records which ones a world actually imports.
const ANALYZER_PACKAGES = config.inputs.pyodide.packages;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const status = {
  pod: config.podName,
  running: false,
  phase: "idle",
  startedAt: null,
  finishedAt: null,
  lastError: null,
  counts: {},
  failures: [],
};
let loopActive = false;

export async function requestRefresh(reason) {
  await writeFileAtomic(paths.refreshRequest(), JSON.stringify({ reason, pod: config.podName, at: new Date().toISOString() }));
  void refreshLoop();
}

// Picks up requests that arrived while another pod held the lease, or that a crashed pod left behind.
export function startRefreshWatcher() {
  setInterval(() => {
    exists(paths.refreshRequest())
      .then((pending) => pending && refreshLoop())
      .catch((err) => log("refresh watcher:", err));
  }, 30_000).unref();
}

export async function refreshStatus() {
  return {
    thisPod: status,
    pendingRequest: await readJson(paths.refreshRequest(), null),
    lease: await readJson(paths.lease(), null).catch(() => null),
    lastRefresh: await readJson(paths.lastRefresh(), null),
    lastRefreshWithChanges: await readJson(paths.lastRefreshWithChanges(), null),
  };
}

async function refreshLoop() {
  if (loopActive) return;
  loopActive = true;
  let lease = null;
  try {
    lease = await Lease.acquire(paths.lease(), config.podName);
    if (!lease) {
      const holder = await readJson(paths.lease(), null).catch(() => null);
      const expires = holder?.expires ? new Date(holder.expires).toISOString() : "unknown";
      log(`refresh requested, but another pod holds the refresh lease (${holder?.owner ?? "unknown"}, expires ${expires})`);
      return;
    }
    while (!lease.lost && (await exists(paths.refreshRequest()))) {
      await rm(paths.refreshRequest(), { force: true });
      await refreshOnce(lease);
    }
  } catch (err) {
    log("refresh failed:", err.stack ?? err);
  } finally {
    await lease?.release();
    loopActive = false;
  }
}

function recordFailure(item, error) {
  status.counts.failed = (status.counts.failed ?? 0) + 1;
  const lines = String(error).trim().split("\n");
  const summary = lines[lines.length - 1].slice(0, 500);
  // Set for failures specific to one Archipelago version.
  const archipelago = item.archipelago;
  log(`failed: ${item.module} ${item.version}${archipelago ? ` on Archipelago ${archipelago}` : ""}: ${summary}`);
  if (status.failures.length < MAX_FAILURES_REPORTED) {
    status.failures.push({ module: item.module, version: item.version, archipelago, error: summary });
  }
}

// Logs a progress line every 30 seconds until the returned function is called.
function logProgress(describe) {
  const timer = setInterval(() => log(describe()), 30_000);
  timer.unref();
  return () => clearInterval(timer);
}

const secondsSince = (start) => Math.round((Date.now() - start) / 1000);

async function refreshOnce(lease) {
  Object.assign(status, {
    running: true,
    phase: "starting",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastError: null,
    counts: {},
    failures: [],
  });
  const work = join(config.workDir, `refresh-${randomBytes(4).toString("hex")}`);
  await mkdir(work, { recursive: true });
  const started = Date.now();
  log("refresh started");
  try {
    const runtimes = {};
    for (const { version } of config.inputs.archipelago) runtimes[version] = await buildRuntime(version, work);
    // Sections for the catalog, starting from the ones a previous refresh published.
    const bases = await publishRuntimes(lease, runtimes);

    status.phase = "index";
    const indexStarted = Date.now();
    const indexRoot = await fetchIndex(work);
    const parsed = await runTask("parse_index", { jobDir: join(work, "parse-index"), mounts: { "/index": indexRoot } });
    if (!parsed.ok) throw new Error(`index parse failed: ${parsed.error}`);
    const described = indexBases(parsed);
    const versions = Object.keys(runtimes).filter((version) => described.includes(version));
    if (!versions.length) {
      throw new Error(`index describes Archipelago ${described.join(", ")}, but this image has ${Object.keys(runtimes).join(", ")}`);
    }
    for (const version of described) {
      if (!runtimes[version]) recordFailure({ module: "archipelago", version }, "the index describes this version, but this image doesn't have it");
    }
    for (const version of Object.keys(runtimes)) {
      if (versions.includes(version)) continue;
      log(`the index no longer describes Archipelago ${version}; leaving it out of the catalog`);
      delete bases[version];
    }
    for (const [file, error] of Object.entries(parsed.errors)) recordFailure({ module: file, version: "-" }, error);
    const { items, releases } = resolveItems(parsed, indexRoot, versions);
    Object.assign(status.counts, { versions: items.length, downloaded: 0, analyzed: 0, cached: 0 });
    log(
      `index: ${Object.keys(parsed.worlds).length} worlds, ${items.length} versions to process on Archipelago ${versions.join(" and ")}`,
      `(${secondsSince(indexStarted)}s)`,
    );

    status.phase = "download";
    const downloadStarted = Date.now();
    const unlocked = await readJson(paths.unlockedDownloads(), {});
    const downloadLimit = limiter(config.downloadConcurrency);
    let downloadsChecked = 0;
    const stopDownloadProgress = logProgress(
      () => `downloading: ${downloadsChecked}/${releases.length} checked, ${status.counts.downloaded} new, ${status.counts.failed ?? 0} failed`,
    );
    try {
      await Promise.all(
        releases.map((release) =>
          downloadLimit(async () => {
            if (lease.lost) return;
            try {
              if (!release.error) await ensureDownloaded(release, unlocked);
            } catch (err) {
              release.error = err.message;
            } finally {
              downloadsChecked++;
            }
            if (release.error) recordFailure(release, release.error);
          }),
        ),
      );
    } finally {
      stopDownloadProgress();
    }
    if (lease.lost) throw new Error("the refresh lease was lost to another pod");
    await writeFileAtomic(paths.unlockedDownloads(), JSON.stringify(unlocked, null, 1));
    log(`downloads done: ${status.counts.downloaded} new, ${status.counts.failed ?? 0} failed (${secondsSince(downloadStarted)}s)`);

    // Each base is published as soon as it's done, rather than after all of them.
    let catalog;
    for (const version of versions) {
      status.phase = `analyze ${version}`;
      const analyzeStarted = Date.now();
      const runtime = runtimes[version];
      const baseItems = items.filter((item) => item.archipelago === version);
      const toAnalyze = baseItems.filter((item) => !item.release?.error);
      const analyzeLimit = limiter(config.analyzerConcurrency);
      let analysesDone = 0;
      const describeAnalysis = () =>
        `${analysesDone}/${toAnalyze.length} on Archipelago ${version} (in all: cached ${status.counts.cached}, analyzed ${status.counts.analyzed}, failed ${status.counts.failed ?? 0})`;
      const stopAnalyzeProgress = logProgress(() => `analyzing: ${describeAnalysis()}`);
      try {
        await Promise.all(
          toAnalyze.map((item) =>
            analyzeLimit(async () => {
              if (lease.lost) return;
              if (item.release) Object.assign(item, { key: item.release.key, file: item.release.file });
              item.analysisKey = runtime.analysisKey(item.key);
              item.analysis = await ensureAnalysis(item, runtime.core, work);
              analysesDone++;
              if (!item.analysis.ok) recordFailure(item, item.analysis.error);
            }),
          ),
        );
      } finally {
        stopAnalyzeProgress();
      }
      if (lease.lost) throw new Error("the refresh lease was lost to another pod");
      log(`analysis done: ${describeAnalysis()} (${secondsSince(analyzeStarted)}s)`);

      bases[version] = buildBase({ runtime, items: baseItems });
      catalog = buildCatalog({ inputs: config.inputs, version: config.version, bases });
      await writeFileAtomic(paths.catalog(), JSON.stringify(catalog));
    }

    status.phase = "publish";
    const summary = {
      publishedAt: catalog.generatedAt,
      pod: config.podName,
      seconds: Math.round((Date.now() - started) / 1000),
      games: Object.fromEntries(versions.map((version) => [version, Object.keys(bases[version].games).length])),
      counts: status.counts,
      failures: status.failures,
    };
    await writeFileAtomic(paths.lastRefresh(), JSON.stringify(summary, null, 1));
    // Every pod start refreshes, and a cache-only run would otherwise hide the last one that did real work.
    if (status.counts.downloaded || status.counts.analyzed) {
      await writeFileAtomic(paths.lastRefreshWithChanges(), JSON.stringify(summary, null, 1));
    }
    const games = versions.map((version) => `${summary.games[version]} games on ${version}`).join(", ");
    log(`catalog published: ${games}, from ${items.length} versions in ${summary.seconds}s`, JSON.stringify(status.counts));
  } catch (err) {
    status.lastError = String(err.message ?? err);
    throw err;
  } finally {
    Object.assign(status, { running: false, phase: "idle", finishedAt: new Date().toISOString() });
    await rm(work, { recursive: true, force: true });
  }
}

// Builds the core bundle and every tracker's bundles for one Archipelago version.
async function buildRuntime(archipelago, work) {
  status.phase = `core ${archipelago}`;
  const core = await ensureCore(archipelago, work);

  const context = await analysisContext(archipelago);
  const analysisKey = (key) => sha256(`${context}:${key}`);

  status.phase = `trackers ${archipelago}`;
  const limit = limiter(config.analyzerConcurrency);
  const built = await Promise.all(
    config.inputs.trackers.map((pin) => limit(() => buildTracker(pin, { archipelago, core, analysisKey, work }))),
  );
  const trackers = built.filter(Boolean);
  if (!trackers.length) throw new Error(`no tracker passed analysis on Archipelago ${archipelago}`);
  log(`trackers ready for Archipelago ${archipelago}: ${trackers.map(({ version }) => version).join(", ")}`);
  return { core, trackers, analysisKey };
}

// One tracker version with its addons, or null when it fails analysis.
async function buildTracker(pin, { archipelago, core, analysisKey, work }) {
  const file = join(config.vendorDir, "trackers", `${pin.version}.apworld`);
  const key = sha256(await readFile(file));
  const tracker = { kind: "apworld", module: "tracker", version: pin.version, archipelago, key, analysisKey: analysisKey(key), file, addons: null };
  tracker.analysis = await ensureAnalysis(tracker, core, work);
  if (!tracker.analysis.ok) {
    recordFailure(tracker, tracker.analysis.error);
    return null;
  }
  // Optional: without the addons the tracker still works, just without their commands.
  if (pin.addons) {
    const addonsFile = join(config.vendorDir, "addons", `${pin.addons}.apworld`);
    const addonTask = await readFile(join(config.analyzerDir, "tasks", ADDON_TASK_FILE));
    // The addons load against this tracker build and are analyzed by their own task, so both are part of the key.
    const addonsKey = sha256(`${sha256(await readFile(addonsFile))}:${tracker.analysisKey}:${sha256(addonTask)}`);
    const addons = {
      kind: "addon",
      module: "tracker_addons",
      version: pin.addons,
      archipelago,
      key: addonsKey,
      analysisKey: analysisKey(addonsKey),
      file: addonsFile,
      trackerAnalysisKey: tracker.analysisKey,
    };
    addons.analysis = await ensureAnalysis(addons, core, work);
    if (addons.analysis.ok) tracker.addons = addons;
    else recordFailure(addons, addons.analysis.error);
  }
  return tracker;
}

// Points the existing catalog at the new core and tracker bundles as soon as they exist, and
// returns its sections. A new image serves its page immediately, and without this that page would run
// against the previous image's runtime until the whole index had been processed.
async function publishRuntimes(lease, runtimes) {
  const current = await readJson(paths.catalog(), null);
  const previous = current ?? upgradeCatalog(await readJson(paths.catalogV1(), null));
  const updated = previous && catalogWithRuntimes(previous, { inputs: config.inputs, runtimes, version: config.version });
  if (!updated) return {};
  const unchanged =
    current !== null &&
    // A new image with unchanged bundles still has a new footer to publish.
    updated.kalapanaVersion === current.kalapanaVersion &&
    JSON.stringify(updated.bases) === JSON.stringify(current.bases);
  if (!unchanged && !lease.lost) {
    await writeFileAtomic(paths.catalog(), JSON.stringify(updated));
    log("catalog now uses the new core and tracker bundles; games follow as this refresh finishes each Archipelago version");
  }
  return updated.bases;
}

async function fetchIndex(work) {
  if (config.indexPath) return config.indexPath;
  const response = await fetch(config.indexUrl, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`index download failed: HTTP ${response.status}`);
  const archive = join(work, "index.tar.gz");
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  const root = join(work, "index");
  await mkdir(root);
  await run("tar", ["-xzf", archive, "-C", root, "--strip-components=1"]);
  return root;
}

// Lists what to analyze on each base (items), and the apworlds that takes (releases), each once however
// many bases share it. Supported worlds come from the AP source, and the others' releases resolve to a
// local file, their own URL, or default_url.
function resolveItems(parsed, indexRoot, versions) {
  const items = [];
  const releases = new Map();
  const indexDir = resolve(indexRoot, parsed.index_dir);
  const findRelease = (module, world, version, origin) => {
    const key = `${module}@${version}`;
    if (releases.has(key)) return releases.get(key);
    const release = { module, version, lockedSha256: parsed.lock[module]?.[version] ?? null };
    if (origin?.local) {
      release.localPath = resolve(indexDir, origin.local);
      if (relative(indexRoot, release.localPath).startsWith(`..${sep}`)) release.error = "local path points outside the index";
    } else {
      release.url = (origin?.url ?? world.default_url)?.replaceAll("{{version}}", version);
      if (!release.url) release.error = "no URL for this version";
    }
    releases.set(key, release);
    return release;
  };
  for (const [module, world] of Object.entries(parsed.worlds)) {
    if (config.indexWorlds && !config.indexWorlds.has(module)) continue;
    for (const archipelago of versions) {
      let view;
      try {
        view = worldForBase(world, archipelago);
      } catch (err) {
        recordFailure({ module, version: "-", archipelago }, err.message);
        continue;
      }
      if (!view) continue;
      if (view.supported) {
        items.push({ kind: "core", module, version: archipelago, archipelago, key: sha256(`core:${archipelago}:${module}`) });
      }
      for (const [version, origin] of Object.entries(view.releases)) {
        items.push({ kind: "apworld", module, version, archipelago, release: findRelease(module, world, version, origin) });
      }
    }
  }
  return { items, releases: [...releases.values()] };
}

async function download(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_APWORLD_BYTES) throw new Error(`larger than ${MAX_APWORLD_BYTES} bytes`);
      return bytes;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`download failed: ${lastError.message}`);
}

async function ensureDownloaded(release, unlocked) {
  const known = release.lockedSha256 ?? (release.url ? unlocked[release.url] : null);
  if (known && (await exists(paths.apworld(known)))) {
    Object.assign(release, { key: known, file: paths.apworld(known) });
    return;
  }
  const bytes = release.localPath ? await readFile(release.localPath) : await download(release.url);
  const actual = sha256(bytes);
  if (release.lockedSha256 && actual !== release.lockedSha256) {
    throw new Error(`sha256 mismatch: index.lock has ${release.lockedSha256}, got ${actual}`);
  }
  if (!release.lockedSha256 && release.url) unlocked[release.url] = actual;
  await writeFileAtomic(paths.apworld(actual), bytes);
  Object.assign(release, { key: actual, file: paths.apworld(actual) });
  status.counts.downloaded++;
}

// Runtime modules only the browser imports. Editing them rebuilds the core bundle but doesn't
// invalidate apworld analyses.
const BROWSER_ONLY_RUNTIME = new Set(["ui_bridge.py", "browser_websocket.py", "datapackage_cache.py"]);
const ADDON_TASK_FILE = "analyze_addon.py";

async function hashSources(hash, dir, include = () => true) {
  for (const name of (await readdir(dir)).sort()) {
    if (name.endsWith(".py") && include(name)) hash.update(`${name}\n`).update(await readFile(join(dir, name)));
  }
}

const archipelagoSource = (version) => join(config.vendorDir, "archipelago", version);

// The inputs the core bundle and world analyses are made from. They never load the tracker or its addons,
// so a new release of either rebuilds only its own bundles.
function worldInputs(archipelago) {
  const { pyodide, wheels, sources, archipelago: versions } = config.inputs;
  return JSON.stringify({ archipelago: versions.find(({ version }) => version === archipelago), pyodide, wheels, sources });
}

// The core bundle depends on the pinned inputs and on all of kalapana's runtime and analyzer code.
async function coreKey(archipelago) {
  const hash = createHash("sha256").update(`core-v${ANALYZER_VERSION}\n`).update(worldInputs(archipelago));
  await hashSources(hash, config.runtimeDir);
  await hashSources(hash, join(config.analyzerDir, "tasks"));
  return hash.digest("hex");
}

// Analyses depend on everything the analyzer runs, so fixing the analyzer retries earlier failures.
// The addons' task is covered by their own key.
async function analysisContext(archipelago) {
  const hash = createHash("sha256").update(`analysis-v${ANALYZER_VERSION}\n`).update(worldInputs(archipelago));
  await hashSources(hash, config.runtimeDir, (name) => !BROWSER_ONLY_RUNTIME.has(name));
  await hashSources(hash, join(config.analyzerDir, "tasks"), (name) => name !== ADDON_TASK_FILE);
  return hash.digest("hex");
}

async function ensureCore(archipelago, work) {
  const key = await coreKey(archipelago);
  const dir = paths.coreDir(key);
  const cached = await readJson(join(dir, "result.json"), null);
  const name = `core bundle ${key.slice(0, 12)} for Archipelago ${archipelago}`;
  if (cached?.ok) {
    log(`${name} already built`);
    return { key, result: cached };
  }

  log(`building ${name}`);
  const coreStarted = Date.now();
  const stopProgress = logProgress(() => `still building ${name} (${secondsSince(coreStarted)}s)`);
  const jobDir = join(work, `core-${archipelago}`);
  const result = await runTask("build_core", {
    jobDir,
    input: { packages: ANALYZER_PACKAGES },
    mounts: {
      "/apsrc": archipelagoSource(archipelago),
      "/wheels": join(config.vendorDir, "wheels", "common"),
      "/apwheels": join(config.vendorDir, "wheels", archipelago),
      "/sources": join(config.vendorDir, "sources"),
      "/runtime": config.runtimeDir,
    },
    timeoutMs: 600_000,
  }).finally(stopProgress);
  if (!result.ok) throw new Error(`${name} build failed: ${result.error}`);
  log(`${name} built in ${secondsSince(coreStarted)}s (${result.files} files, ${Math.round(result.bytes / 1024)} KB)`);
  await publishDirectory(dir, ["result.json", "core.zip", "core-src.zip"].map((name) => [join(jobDir, name), name]));
  return { key, result };
}

async function ensureAnalysis(item, core, work) {
  const dir = paths.analysisDir(item.analysisKey);
  const cached = await readJson(join(dir, "result.json"), null);
  if (cached) {
    status.counts.cached = (status.counts.cached ?? 0) + 1;
    return cached;
  }

  const jobDir = join(work, `analyze-${item.key.slice(0, 16)}-${randomBytes(3).toString("hex")}`);
  await mkdir(jobDir, { recursive: true });
  const mounts = { "/core": paths.coreDir(core.key) };
  if (item.kind === "core") mounts["/apsrc"] = archipelagoSource(item.archipelago);
  else await copyFile(item.file, join(jobDir, "input.apworld"));
  if (item.kind === "addon") mounts["/tracker"] = paths.analysisDir(item.trackerAnalysisKey);

  const result = await runTask(item.kind === "addon" ? "analyze_addon" : "analyze_world", {
    jobDir,
    input: { packages: ANALYZER_PACKAGES, kind: item.kind, module: item.module },
    mounts,
  });
  status.counts.analyzed = (status.counts.analyzed ?? 0) + 1;
  // Crashes and timeouts might be transient, so only completed analyses are cached.
  if (!result.crashed) {
    const files = [[join(jobDir, "result.json"), "result.json"]];
    if (result.ok) files.push([join(jobDir, "bundle.zip"), "bundle.zip"]);
    await publishDirectory(dir, files);
  }
  await rm(jobDir, { recursive: true, force: true });
  return result;
}

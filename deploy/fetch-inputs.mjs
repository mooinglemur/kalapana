// Downloads and verifies the pinned inputs from inputs.json and trackers.json into a vendor directory.
// Needs `tar` and `bzip2` on PATH. Usage: node deploy/fetch-inputs.mjs <vendor dir>
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const vendorDir = process.argv[2];
if (!vendorDir) {
  console.error("usage: node deploy/fetch-inputs.mjs <vendor dir>");
  process.exit(2);
}
const readPins = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
const inputs = { ...(await readPins("./inputs.json")), ...(await readPins("./trackers.json")) };
const dest = resolve(vendorDir);

async function download(url, sha256) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== sha256) throw new Error(`sha256 mismatch: expected ${sha256}, got ${actual}`);
      return bytes;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`${url}: ${lastError.message}`);
}

async function extract(archive, flags, into) {
  await rm(into, { recursive: true, force: true });
  await mkdir(into, { recursive: true });
  await run("tar", [flags, archive, "-C", into, "--strip-components=1"]);
}

async function fetchWheels(wheels, into) {
  await mkdir(into, { recursive: true });
  for (const wheel of wheels) {
    const name = basename(new URL(wheel.url).pathname);
    console.log(`  ${name}`);
    await writeFile(join(into, name), await download(wheel.url, wheel.sha256));
  }
}

await mkdir(dest, { recursive: true });
const archipelagoDir = join(dest, "archipelago");
const wheelDir = join(dest, "wheels");
await rm(archipelagoDir, { recursive: true, force: true });
await rm(wheelDir, { recursive: true, force: true });

for (const archipelago of inputs.archipelago) {
  console.log(`archipelago ${archipelago.version}`);
  const archive = join(dest, "archipelago.tar.gz");
  await writeFile(archive, await download(archipelago.url, archipelago.sha256));
  await extract(archive, "-xzf", join(archipelagoDir, archipelago.version));
  await rm(archive);
  await fetchWheels(archipelago.wheels, join(wheelDir, archipelago.version));
}

console.log(`pyodide ${inputs.pyodide.version}`);
const pyodideArchive = join(dest, "pyodide-core.tar.bz2");
const pyodideDir = join(dest, "pyodide");
await writeFile(pyodideArchive, await download(inputs.pyodide.url, inputs.pyodide.sha256));
await extract(pyodideArchive, "-xjf", pyodideDir);
await rm(pyodideArchive);
// The core release ships a Windows CLI and type definitions nobody here uses.
for (const unused of ["python", "python.bat", "python.exe", "python_cli_entry.mjs", "ffi.d.ts", "pyodide.d.ts"]) {
  await rm(join(pyodideDir, unused), { force: true });
}

// Wheels come from Pyodide's full distribution, verified against the hashes in its own lock file.
const lock = JSON.parse(await readFile(join(pyodideDir, "pyodide-lock.json"), "utf8"));
const wanted = new Set();
const pending = [...inputs.pyodide.packages];
while (pending.length) {
  const name = pending.pop();
  if (wanted.has(name)) continue;
  const entry = lock.packages[name];
  if (!entry) throw new Error(`pyodide package ${name} is not in the lock file`);
  wanted.add(name);
  pending.push(...entry.depends);
}
for (const name of [...wanted].sort()) {
  const entry = lock.packages[name];
  console.log(`  ${entry.file_name}`);
  await writeFile(join(pyodideDir, entry.file_name), await download(inputs.pyodide.packageBaseUrl + entry.file_name, entry.sha256));
}

async function fetchVersions(label, versions, into) {
  await rm(into, { recursive: true, force: true });
  await mkdir(into, { recursive: true });
  for (const { version, url, sha256 } of versions) {
    console.log(`${label} ${version}`);
    await writeFile(join(into, `${version}.apworld`), await download(url, sha256));
  }
}
await fetchVersions("tracker", inputs.trackers, join(dest, "trackers"));
await fetchVersions("tracker addons", inputs.addons, join(dest, "addons"));

console.log("wheels");
await fetchWheels(inputs.wheels, join(wheelDir, "common"));

// Pure-Python packages published only as source, such as a git commit a world requires. Only the
// package directory is kept.
const sourceDir = join(dest, "sources");
await rm(sourceDir, { recursive: true, force: true });
await mkdir(sourceDir, { recursive: true });
for (const source of inputs.sources ?? []) {
  console.log(`  ${source.name}`);
  const archive = join(dest, `${source.name}.tar.gz`);
  const unpacked = join(dest, `${source.name}-source`);
  await writeFile(archive, await download(source.url, source.sha256));
  await extract(archive, "-xzf", unpacked);
  await rename(join(unpacked, source.package), join(sourceDir, basename(source.package)));
  await rm(archive);
  await rm(unpacked, { recursive: true, force: true });
}

await writeFile(join(dest, "inputs.json"), JSON.stringify(inputs, null, 2) + "\n");
console.log(`vendor directory ready: ${dest}`);

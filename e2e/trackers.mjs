// Tracks a real TUNIC room in Chrome with every pinned Universal Tracker on every pinned Archipelago
// version. Importing a tracker doesn't show that it works with the bridge, so this connects, loads a map
// pack and runs commands.
// Usage: node e2e/trackers.mjs <vendor dir> <python with e2e/requirements.txt>
// CHROME overrides the browser's path, and CHROME_ARGS adds arguments. Uses the puppeteer-core in spikes/.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [vendorArg, python] = process.argv.slice(2);
if (!python) {
  console.error("usage: node e2e/trackers.mjs <vendor dir> <python>");
  process.exit(2);
}
const e2eDir = dirname(fileURLToPath(import.meta.url));
const repo = dirname(e2eDir);
const vendor = resolve(vendorArg);
const inputs = JSON.parse(await readFile(join(vendor, "inputs.json"), "utf8"));
const require = createRequire(join(repo, "spikes", "package.json"));
const { default: puppeteer } = await import(pathToFileURL(require.resolve("puppeteer-core")).href);

const SLOT = "Trial";
const LOCATION = "Changing Room - Normal Chest";
const work = await mkdtemp(join(tmpdir(), "kalapana-e2e-"));
const children = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(what, seconds, check) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

// stdin stays open, because the room server stops when its console closes.
function start(command, args, { cwd, env, logFile }) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  child.on("error", (err) => console.error(`${command}: ${err.message}`));
  const log = createWriteStream(logFile);
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  children.push(child);
}

// Generates a TUNIC multiworld with the pinned Archipelago and hosts it.
async function startRoom(archipelago) {
  const dir = join(work, `room-${archipelago}`);
  const source = join(vendor, "archipelago", archipelago);
  const worlds = join(source, "worlds");
  await cp(source, dir, {
    recursive: true,
    filter: (path) => dirname(path) !== worlds || /^(_.*|generic|tunic|.*\.py)$/.test(basename(path)),
  });
  await mkdir(join(dir, "Players"), { recursive: true });
  await mkdir(join(dir, "out"), { recursive: true });
  await writeFile(join(dir, "Players", "trial.yaml"), `name: ${SLOT}\ngame: TUNIC\nTUNIC: {}\n`);
  const env = { SKIP_REQUIREMENTS_UPDATE: "1", DISPLAY: "" };
  const generated = spawnSync(python, ["Generate.py", "--player_files_path", "Players", "--outputpath", "out", "--seed", "5"], {
    cwd: dir, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000,
  });
  const multidata = (await readdir(join(dir, "out"))).find((name) => name.endsWith(".zip"));
  if (!multidata) throw new Error(`generation failed on Archipelago ${archipelago}:\n${generated.stdout}\n${generated.stderr}`);

  const port = await freePort();
  const logFile = join(dir, "room.log");
  start(python, ["MultiServer.py", "--host", "127.0.0.1", "--port", String(port), join("out", multidata)], { cwd: dir, env, logFile });
  await until(`the ${archipelago} room`, 30, async () => (await readFile(logFile, "utf8")).includes("server listening"));
  return `127.0.0.1:${port}`;
}

// Runs kalapana with an index that holds only TUNIC, so nothing is downloaded.
async function startKalapana(versions) {
  const index = join(work, "index");
  await mkdir(join(index, "index"), { recursive: true });
  const bases = versions.map((version) => `[bases."${version}"]\n`).join("");
  await writeFile(join(index, "index.toml"), `archipelago_version = "${versions.at(-1)}"\nindex_dir = "index"\n${bases}`);
  await writeFile(join(index, "index", "tunic.toml"), 'name = "TUNIC"\nsupported = true\n');

  const port = await freePort();
  const logFile = join(work, "kalapana.log");
  start(process.execPath, [join(repo, "server", "main.mjs")], {
    cwd: repo,
    logFile,
    env: {
      KALAPANA_VENDOR_DIR: vendor, KALAPANA_DATA_DIR: join(work, "data"), KALAPANA_WORK_DIR: join(work, "jobs"),
      KALAPANA_HOST: "127.0.0.1", KALAPANA_PORT: String(port), KALAPANA_INDEX_PATH: index, KALAPANA_REFRESH_ON_STARTUP: "true",
    },
  });
  await until("the catalog", 300, async () => {
    const log = await readFile(logFile, "utf8");
    if (/refresh failed/.test(log)) return true;
    return log.includes("catalog published");
  });
  const log = await readFile(logFile, "utf8");
  if (!log.includes("catalog published")) throw new Error(`kalapana's refresh failed:\n${log}`);
  return `http://127.0.0.1:${port}`;
}

// Returns what went wrong, or null.
async function checkTracker(browser, base, address, { archipelago, tracker, addons, pack }) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (err) => problems.push(`page error: ${err.message}`));
  const state = (read) => page.evaluate(read);
  const waitFor = (what, check, seconds = 20) => until(what, seconds, () => page.evaluate(check));
  const command = async (text) => {
    await page.focus("#command");
    await page.type("#command", text);
    // Closes the name suggestions, so Enter sends what was typed.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");
  };
  try {
    await page.goto(`${base}/?${new URLSearchParams({ address, slot: SLOT })}`);
    await waitFor("the page", () => window.kalapanaState.phase === "ready");
    await page.select("#tracker-version", tracker);
    await page.click("#connect");
    await waitFor("the room check", () => window.kalapanaState.phase === "files" || window.kalapanaState.error);
    if ((await state(() => window.kalapanaState.phase)) !== "files") throw new Error(await state(() => window.kalapanaState.error));
    await (await page.$("#pack")).uploadFile(pack);
    await page.click("#start");
    await waitFor("locations in logic", () => window.kalapanaState.connection.state === "up" && window.kalapanaState.trackerLines.length > 3);
    await waitFor("the map", () => window.kalapanaState.mapImageLoaded && window.kalapanaState.markers === 2);
    const used = await state(() => window.kalapanaState.base);
    if (used !== archipelago) problems.push(`tracked with Archipelago ${used}`);

    const before = await state(() => window.kalapanaState.logs.length);
    await command(`/get_logical_path ${LOCATION}`);
    await until("/get_logical_path", 10, () => page.evaluate((count) => window.kalapanaState.logs.length > count, before));
    if (addons) {
      await command("/next_progression");
      await waitFor("/next_progression", () => window.kalapanaState.logs.some(({ text }) => /unlocks \d+ checks/.test(text)));
    }
    problems.push(...(await state(() => window.kalapanaState.logs.filter(({ level }) => level === "ERROR" || level === "CRITICAL").map(({ text }) => text.slice(-600)))));
    if ((await state(() => window.kalapanaState.connection.state)) !== "up") problems.push("the connection dropped");
  } catch (err) {
    problems.push(err.message);
    const logs = await state(() => window.kalapanaState.logs.slice(-8).map(({ level, text }) => `${level}: ${text.slice(-600)}`)).catch(() => []);
    problems.push(...logs);
  } finally {
    await context.close();
  }
  return problems.length ? problems : null;
}

let failed = 0;
let browser = null;
try {
  const versions = inputs.archipelago.map(({ version }) => version);
  const pack = join(work, "pack.zip");
  const packed = spawnSync(python, [join(e2eDir, "make_pack.py"), pack], { encoding: "utf8" });
  if (packed.status !== 0) throw new Error(`couldn't make the map pack: ${packed.error?.message ?? packed.stderr}`);

  const base = await startKalapana(versions);
  const catalog = await (await fetch(`${base}/catalog-v2.json`)).json();
  browser = await puppeteer.launch({
    browser: "chrome",
    executablePath: process.env.CHROME ?? "/usr/bin/google-chrome-stable",
    headless: true,
    args: process.env.CHROME_ARGS?.split(" ").filter(Boolean) ?? [],
  });
  for (const archipelago of versions) {
    const address = await startRoom(archipelago);
    for (const pin of inputs.trackers) {
      const label = `Archipelago ${archipelago}, Universal Tracker ${pin.version}`;
      const listed = catalog.bases[archipelago]?.trackers.find(({ version }) => version === pin.version);
      let problems;
      if (!listed) problems = ["not in the catalog; see kalapana's log below"];
      else if (pin.addons && !listed.addons) problems = [`Tracker Addons ${pin.addons} failed analysis; see kalapana's log below`];
      else problems = await checkTracker(browser, base, address, { archipelago, tracker: pin.version, addons: pin.addons, pack });
      console.log(`${problems ? "FAIL" : "ok  "} ${label}${pin.addons ? `, addons ${pin.addons}` : ""}`);
      for (const problem of problems ?? []) console.log(`       ${problem.trim().replaceAll("\n", "\n       ")}`);
      if (problems) failed++;
    }
  }
  if (failed) console.log(`\nkalapana's log:\n${await readFile(join(work, "kalapana.log"), "utf8")}`);
} catch (err) {
  failed++;
  console.error(err.stack ?? err);
} finally {
  await browser?.close();
  for (const child of children) child.kill("SIGKILL");
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);

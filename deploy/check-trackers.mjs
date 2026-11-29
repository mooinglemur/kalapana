// Adds new Universal Tracker and Tracker Addons releases to trackers.json. Prints a title for the change on
// one line and a description on the next, or nothing when there is nothing new.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { addReleases, newReleases } from "./tracker-releases.mjs";

const RELEASES = "https://api.github.com/repos/FarisTheAncient/Archipelago/releases?per_page=100";
const MANIFEST = new URL("./trackers.json", import.meta.url);

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
const found = newReleases(manifest, await (await get(RELEASES)).json());
if (found.length) {
  for (const release of found) {
    const bytes = Buffer.from(await (await get(release.url)).arrayBuffer());
    release.sha256 = createHash("sha256").update(bytes).digest("hex");
    if (release.digest && release.digest !== `sha256:${release.sha256}`) {
      throw new Error(`${release.url}: GitHub lists ${release.digest}, got sha256:${release.sha256}`);
    }
  }
  await writeFile(MANIFEST, JSON.stringify(addReleases(manifest, found), null, 2) + "\n");
  const names = found.map(({ list, version }) => `${list === "trackers" ? "Universal Tracker" : "Tracker Addons"} ${version}`);
  console.log(`Add ${names.join(", ")}`);
  console.log(`New releases: ${found.map(({ page }) => page).join(" , ")}. The browser job tests every listed tracker. To pass over a release, add its tag to "skip" in deploy/trackers.json.`);
}

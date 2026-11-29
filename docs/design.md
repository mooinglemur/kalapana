# Kalapana: Universal Tracker on the web

Kalapana runs Archipelago's Universal Tracker (UT) in the browser at `ut.ionium.fyi`. Players open a link, and the tracker connects to their room with no install. Python runs in the browser via Pyodide (WebAssembly).

This document describes the architecture of the test instance. It builds on the spikes in `spikes/`, all of which passed in Node, headless Chrome 153 and Firefox 155. The live test ran against a pahoa room on `mw.ionium.us`. For operating details (configuration, endpoints, development), see the README.

## Summary

- **The browser does the tracking.** The page reads the room's datapackage checksums, loads the matching world bundle, and runs the unmodified `tracker.apworld` in a Web Worker. Game data never passes through kalapana's server.
- **The server keeps a catalog of world bundles.** A small Node service (no npm dependencies) fetches the curated Archipelago-index at startup and when an admin POSTs `/admin/refresh`. It downloads every locked apworld version and analyzes each new one. It then publishes a catalog, which for each Archipelago version maps each game and datapackage checksum to a precompiled bundle.
- **Apworld analysis is sandboxed.** Analyzing an apworld means importing it, which runs arbitrary Python. Each import runs in a child Node process with Pyodide under Node's permission model: no network, no child processes, no environment, and file writes only in its own job directory.
- **Several pods share one data directory.** CephFS in production. A renewable lease file ensures only one pod processes apworlds at a time; everything else is atomic writes.
- **The image pins its inputs.** The Archipelago versions the index describes, Pyodide, UT and a few wheels are all pinned by sha256. GitLab CI builds it with buildah, like puna.

## What the spikes established

| Question | Result |
|---|---|
| Python runtime | Pyodide 0.29.x (Python 3.13). AP's `ModuleUpdate` rejects 3.14. |
| UT compatibility | The unmodified `tracker.apworld` runs behind a small Kivy-free bridge. |
| Correctness | In-logic lists match desktop UT exactly: TUNIC 107/114, Stardew 21/10/32 during live play. |
| Update latency | 2 to 6 ms per tracker update for TUNIC and Stardew. |
| Networking | A browser `WebSocket` shim works against pahoa over TLS. |
| Threads | Not available in Pyodide. An inline executor covers the world that uses a thread pool at import. |
| Persistence | IDBFS and OPFS both survive a full browser restart in Chrome and Firefox. |
| Packages | Core needs only `pyyaml`. `bsdiff4`, `jellyfish` and `ModuleUpdate` are replaced by stubs, and so is `ssl` unless a world uses `requests`, in which case Pyodide's real `ssl` is loaded. |
| Bundles | Precompiled `.pyc` bundles cost about 1 MB more on a cold load but import up to a second faster. |
| Sandbox | Under the analyzer's permissions, host reads, writes outside the job, processes, workers and network are all denied, even from code that reaches Node's `process`. |

## Architecture

```mermaid
flowchart LR
  index["Archipelago-index<br>(GitHub tarball)"] --> refresh
  apworlds["apworld release URLs"] --> refresh
  subgraph pod["kalapana pods"]
    http["HTTP server"]
    refresh["Refresh pipeline<br>(lease holder only)"] --> sandbox["Analyzer child process<br>Pyodide, no network"]
  end
  refresh <--> data[("Shared data dir<br>CephFS")]
  http <--> data
  subgraph browser["Player's browser"]
    page["Page"] -- "postMessage" --> worker["Worker<br>Pyodide + AP + UT"]
  end
  page -- "catalog, bundles" --> http
  worker -- "runtime, bundles" --> http
  page -- "probe wss://" --> room["pahoa room"]
  worker -- "wss://" --> room
```

### Server

- **HTTP** (`server/http.mjs`) serves:
  - the web app;
  - the vendored Pyodide runtime at `/runtime/pyodide-<version>/`;
  - core and world bundles at `/bundles/...`, named by content key and immutable;
  - the catalog, at `/catalog-v2.json`;
  - health endpoints and the admin endpoints.

  Text assets are compressed with brotli or gzip on first request and cached in memory. Zips are served as-is.
- **Refresh pipeline** (`server/refresh.mjs`). Any pod can request a refresh; it leaves a request file in the data directory. The pod holding the lease processes requests until none remain:
  1. **Core bundles:** for each pinned Archipelago version (a "base"), build one if the current key has none. The key covers that base's pinned inputs and kalapana's runtime and analyzer code.
  2. **Trackers:** on each base, analyze every Universal Tracker pinned in `deploy/trackers.json`, then build the addons paired with it against it. A tracker that fails is recorded and left out, and the refresh stops if none is left. The addons are optional: if they fail, the failure is recorded and that tracker's `addons` is null.
  3. **Index:** download the tarball and parse it in the sandbox with `tomllib`. Continue with the bases both the image and the index have. One only the index has is recorded as a failure, and the refresh stops if they have none in common.
  4. **Resolve versions** for each base with the lobby's rules (`server/index-bases.mjs`): apply `[base]` overrides and the `[releases]` bounds, skip disabled worlds, take supported worlds from the AP source, and map each version to a `local` file, its own `url`, or `default_url` with `{{version}}` substituted.
  5. **Download** anything missing, once however many bases share it, verifying the sha256 from `index.lock` when present. Store files as `apworlds/<sha256>.apworld`.
  6. **Analyze** every apworld without a cached result, one base at a time in the order `deploy/inputs.json` lists them, publishing the catalog after each.
  7. **Publish** `last-refresh.json`, the summary with failures.
- **Analyzer** (`server/sandbox.mjs`, `analyzer/`). Each task is a child `node --permission` process running Pyodide:
  - **`build_core`** builds `core.zip` (precompiled) and `core-src.zip` (sources, for the analyzer), then smoke-tests importing `worlds`, `CommonClient` and `Generate`.
  - **`analyze_world`** imports one world alone. It records every registered game's datapackage checksum, whether UT needs a YAML (`ut_can_gen_without_yaml`), whether UT is disabled, whether the map needs an external poptracker pack, and which Pyodide packages the world imported. It then writes a reproducible precompiled bundle.
  - **`analyze_addon`** builds Universal Tracker Addons, which registers extra tracker commands (`/next_progression`, `/get_depth`, `/nearest_locations`, `/glp`, `/get_regions`, `/manually_collects`, `/locations_in_logic`) rather than World classes. It unpacks the tracker's bundle first, since the addons import `worlds.tracker`, imports `worlds.tracker_addons` directly, and writes a precompiled bundle. Its cache key covers the addons file, the tracker build and this task. World analyses never load the tracker or the addons, so neither input is part of their key, nor is this task. Pinning a new tracker rebuilds only the tracker and addons, and new addons only themselves.
- **Caching.** Completed analyses, including failures, are cached under a key that combines the apworld sha256 with a hash of the analyzer's context: the base's pinned inputs other than the tracker and addons, the analyzer tasks and the stubs it imports. Crashes and timeouts aren't cached, so they are retried. Changing the analyzer therefore retries earlier failures, and bundle URLs change with it. Changing browser-only modules (the bridge and the WebSocket shim) rebuilds only the core bundle.

### Browser

- **Page** (`web/app.mjs`):
  1. Load the catalog.
  2. On Connect, open a short `wss://` probe and read `RoomInfo`. If the room has more than one game, send a tracker `Connect` to learn the slot's game from `Connected.slot_info`. A refused slot or password is reported here.
  3. Choose the Archipelago version, then its newest catalog entry whose checksum matches the room's checksum for that game.
  4. If the entry needs a YAML, require one; if its map needs an external pack, offer an optional upload.
  5. Start the worker.

  The page follows puna's look, with its light, dark and system theme selector. Server, slot and password are kept in localStorage so a reload doesn't clear them. The last 10 distinct combinations that connected are offered in a Recent menu.

  While a tracker runs, Connect becomes Disconnect. Disconnecting terminates the worker, so no Python state, uploaded file or map image carries over to the next room, slot or game, and the next Connect boots a fresh worker (about 2 seconds with the runtime cached). Picking a different Recent entry while tracking disconnects and connects to it; while idle it only fills the fields. A room check still in flight is ignored if the details change before it answers.

  **Archipelago version.** The selector defaults to Auto, which uses the version the room was generated with (`generator_version` in `RoomInfo`). When the catalog doesn't have that version, the room doesn't say, or no entry there matches the room's checksum, Auto uses the newest version with a match and shows a notice that logic may differ. Choosing a version uses only that one; changing it while tracking checks the room again. An override is remembered with the connection and its Recent entry, and a link with `?address=` starts on Auto. `web/bases.mjs` holds these rules.

  **Using my apworld.** The page always offers "Use my apworld…", to the right of Recent. When the catalog matches the room, the player can ignore it; otherwise it is the way forward. A chosen file takes precedence over the catalog, so a player can track with a newer apworld whose datapackage matches but whose logic differs. The choice survives edits to the connection details and is cleared by picking another Recent connection, which is usually another game. Choosing a file checks the room once a server and slot are filled in, and removing one after a room check goes back to the catalog; either leaves a running tracker first: the worker loads the runtime and the file, and `world_info.inspect_upload` (the same unpacking and description code the analyzer uses) reports its worlds. The page accepts it only if one of those worlds is the slot's game with the room's datapackage checksum, then asks for a YAML or pack as usual, and the same worker goes on to track. Every vendored Pyodide package is loaded, since an upload hasn't been analyzed. `spikes/07-kalapana/upload.mjs` covers a matching apworld (whether or not the catalog also matches), the catalog without an apworld, the wrong game, a changed datapackage, a malformed archive and a CSP probe.

  When several catalog versions share the room's checksum, the page takes the newest. The server sorts each game's versions newest first, comparing each dot-separated piece as a number as AP does, with semver prerelease precedence as the tie-breaker and build metadata ignored.

  The gear menu has two saved options. The Universal Tracker version applies to every connection and defaults to the newest; the footer shows the one in use. Changing it while tracking checks the room again, and a saved version the catalog no longer has falls back to the newest. Streamer mode hides the room's port in the address field (except while the field is being edited), the status line and the Recent menu. The log is masked on a best-effort basis: anything shaped like `host:port`.

  The log keeps its most recent 2000 lines, on the page and in memory. When older lines are dropped, a reader scrolled back through the log keeps their place.

  **Name suggestions.** After `!hint`, `!hint_location`, `!getitem`, `/explain` or `/get_logical_path` and a space, the command box lists matching names, prefix matches first, and Tab (or Enter after choosing with the arrow keys) completes one. When the tracker in use has Tracker Addons, so do its `/glp`, `/nearest_locations` and `/get_regions`. The bridge sends each list once per generated multiworld, matching what the command itself accepts: item names and groups, location names and groups, item names, the generated world's locations and regions, those plus its entrances for `/get_logical_path` and `/glp`, and its regions for `/nearest_locations` and `/get_regions`.

  **Datapackage cache.** CommonClient caches downloaded datapackages in a cache directory, which in the worker is memory that ends with the session. Instead, the page owns a cache in IndexedDB (`web/datapackage-cache.mjs`), keyed by game and checksum, with the least recently used evicted past 100 MB.
  - **Starting a session:** while the worker boots, the page loads the room's other games from the cache, and downloads the rest from the room with `GetDataPackage`, which needs no login. It hands them to `runtime/datapackage_cache.py`, which answers AP's load function, and saves the downloads.
  - **Integrity:** world code in the worker, including uploaded apworlds, can write to the origin's IndexedDB. A client can't recompute a datapackage checksum, because servers don't send the item and location name groups it covers. So each entry is signed with an HMAC whose key is kept in localStorage, which workers can't reach. An entry that fails the check is ignored and downloaded again.
  - **Checked by** `spikes/07-kalapana/datapackage-cache.mjs`: the first download, the reuse after a reload, and a tampered entry. `spikes/07-kalapana/switch.mjs` checks this.
- **Worker** (`web/worker.mjs`):
  1. Load Pyodide from kalapana and the packages the entries list.
  2. Unpack the core, tracker, tracker addons (when the catalog has them) and world bundles at `/`, and place the uploaded files.
  3. Run `kalapana_boot.prepare()` and install the WebSocket shim.
  4. Start the bridge and connect UT.
- **Bridge** (`runtime/ui_bridge.py`). It stands in for the Kivy widgets UT touches: tracker list, header labels, map markers and images, and the `ui` object. It sends their updates to the page:
  - nothing while an addon command runs. `/next_progression` updates the tracker once per progression item with that item pretend-collected, so the bridge holds back tracker lines, labels, markers and timings until the command finishes, then sends one real update;
  - server text as Kivy-style `[color=name]` markup, not ANSI escapes. The page maps each name to a CSS token with light and dark values;
  - nested message lists from `/explain` flattened;
  - the startup generation skipped when no YAML was supplied, since UT regenerates YAML-less worlds on connect;
  - connection state, shown as a dot and a sentence as on puna's journal page.
- **Reconnecting.** The bridge replaces CommonClient's autoreconnect with the journal page's policy:
  - after a drop it retries with a jittered delay that doubles from 1 second up to 30;
  - while the tab is hidden the connection stays open, but a lost connection isn't retried until the tab is shown again;
  - showing the tab or the browser coming back online retries immediately;
  - an attempt that hasn't opened after 20 seconds is given up, since browsers wait minutes.

  The page can't see WebSocket pings, so a watchdog sends a harmless `Get` after 20 seconds without traffic and abandons the connection after 45, including one that opened but never finished logging in. Showing the tab, coming back online or sending a command tests the link at once and allows it about 10 seconds. `spikes/07-kalapana/reconnect.mjs` checks this against a real server that is killed, restarted and frozen.
- **No stack switching.** The worker hides WebAssembly stack switching (JSPI) from Pyodide before loading it. With it, Pyodide 0.29.4 leaks stack on every event loop callback, and UT's eight polls a second overran the stack after a few hours. Check this again when updating Pyodide.
- **Stuck workers.** A worker stuck in a loop can't run the watchdog or read its socket, so the page pings Python's event loop every 5 seconds (`web/liveness.mjs`). After about 20 seconds without an answer the status says the tracker may be busy. After two minutes the page ends the worker and starts another with the same files, waiting for the tab to be shown. It does this only if the stuck worker had connected, and at most once in 10 minutes; otherwise it stops tracking and says so. A restarted tracker keeps retrying even if the room is gone.

### Shared data directory

```
catalog-v2.json               published catalog
catalog.json                  the last schema 1 catalog, used once to start a new catalog from
last-refresh.json             summary of the last published refresh, including failures
refresh.lease                 lease file (owner, expiry)
refresh-requested.json        pending refresh request
apworlds/<sha256>.apworld     downloads
apworlds/unlocked-downloads.json   URL -> sha256 for versions index.lock doesn't cover
core-v1/<key>/                core.zip, core-src.zip, result.json
analysis-v1/<key>/            bundle.zip, result.json (key = hash of analyzer context and apworld sha256)
```

**Locking.** The lease is created with `link()`, which is atomic and never exposes a half-written file, and renewed every 30 seconds with a 90-second expiry. An expired lease is taken over by renaming it aside. The contender checks it moved the stale lease it read, and puts a live lease back if not. A holder that finds someone else's owner id stops processing. Published files and directories are written under temporary names and renamed into place.

## Catalog

```json
{
  "schema": 2,
  "pyodide": { "version": "0.29.4", "base": "/runtime/pyodide-0.29.4/" },
  "kalapanaVersion": "0.2.1+abc1234",
  "bases": {
    "0.6.8": {
      "core": { "bundle": "/bundles/core/<key>.zip", "packages": ["pyyaml"] },
      "trackers": [
        { "version": "0.3.8", "bundle": "/bundles/worlds/<key>.zip", "packages": ["pyyaml"],
          "addons": { "version": "0.1.4", "bundle": "/bundles/worlds/<key>.zip", "packages": [] } }
      ],
      "games": {
        "TUNIC": [
          { "module": "tunic", "version": "0.6.8", "source": "core", "checksum": "427183...",
            "bundle": "/bundles/worlds/<key>.zip", "packages": ["pyyaml"], "needsYaml": false,
            "disableUt": false, "map": { "externalPack": true, "internalPack": false } }
        ]
      }
    },
    "0.6.7": { "…": "the same for Archipelago 0.6.7" }
  }
}
```

**Publishing in two steps.** A new image serves its page as soon as its pod starts, but a refresh can take many minutes. So once the new core, tracker and tracker addons bundles are ready, the refresh first republishes the existing catalog pointing at them, keeping its games, and publishes each base's games as that base finishes. World bundles are made for an Archipelago and Pyodide version, so the early step leaves out bases the image no longer has, and is skipped when Pyodide changed. A base that is new to the image appears once its games are analyzed.

**Checksum ambiguity.** Entries are sorted newest first. A datapackage checksum only covers item and location names and ids, so versions that changed logic without renaming anything share a checksum (ANIMAL WELL 0.5.0 and 0.5.2 do). The browser takes the newest match. That may not be the version the room generated with; the room's apworld version isn't available anywhere the browser can see.

## Container and deployment

- **Image.** `deploy/Dockerfile` has two stages:
  1. `node:26-trixie-slim` runs `deploy/fetch-inputs.mjs`, which downloads and verifies what `deploy/inputs.json` and `deploy/trackers.json` pin;
  2. `node:26-trixie-slim` with the vendored inputs and kalapana's code, running as `node` (158 MB locally).

  Node 26 is required for the permission model's `--allow-net`.
- **CI.** `.gitlab-ci.yml` runs `node --test`, syntax checks and the browser test of every tracker (`e2e/trackers.mjs`). A scheduled job opens merge requests for new tracker releases. Then buildah, which pushes images with `:sha-<short>` on every branch, `:latest` on `main` and `:dev` on `ionium-dev`. No deploy job.
- **Kubernetes.** Manifests live outside the repo, as with puna. The pod needs:
  - `/data` on the shared RWX volume;
  - the admin token from a Secret (`KALAPANA_ADMIN_TOKEN_FILE`);
  - `/healthz` for liveness and `/readyz` for readiness;
  - egress to GitHub for the index and apworld downloads.

  Envoy terminates TLS. The deployment sets `enableServiceLinks: false`, although the server also ignores the `KALAPANA_PORT=tcp://...` value Kubernetes injects for a Service named `kalapana`.
- **Resources.** Each analyzer process peaks at about 250 MB. In the cluster, the first refresh on an empty volume took about 20 minutes with 4 analyzers, peaking at about 870 MiB working set and 6 cores; the other replica stayed under 80 MiB. Once the cache is warm, only new index versions are processed.
- **Hostnames.** Nothing in the server or web client names a hostname, which is why the move from `ut.ionium.us` to `ut.ionium.fyi` needed no code changes. Keep it that way.
- **Headers.** HTML gets a Content Security Policy:
  - `script-src 'self' 'wasm-unsafe-eval'`;
  - `connect-src 'self' wss: ws:`;
  - `img-src 'self' blob: data:`;
  - `frame-ancestors 'none'`.

  Every response gets `nosniff`, `no-referrer` and `Cross-Origin-Resource-Policy: same-origin`. Runtime and bundle files are `immutable`; the app and catalog are `no-cache` with ETags.

## Handoff from puna

Deferred. The agreed direction:
- **Link.** A per-slot "Track in browser" link on puna's room page, with the server, slot and game in the URL fragment. The page reads it and strips it with `history.replaceState`.
- **Password, testing.** Base64url-encoded in the fragment. This only prevents casual reading.
- **Password, launch.** A single-use handoff token of about 60 seconds, redeemed with one cookie-less CORS request to puna, so the password never appears in a URL.
- **Known hosts.** The page auto-connects only to known room hosts, and asks before connecting anywhere else.

Until then, the page accepts `?address=&slot=` in the query string. It never accepts a password there.

## Isolation and cookies

- **Separate site.** Kalapana runs on `ut.ionium.fyi`, a different registrable domain from puna (`mw.ionium.us`) and the lobby (`ap-lobby.ionium.us`). Their cookies never reach it, and it can't toss cookies onto them. The `.fyi` site keeps no server-side sessions or user-identifying state.
- **Guard.** Recommended for puna and the lobby regardless: reject state-changing requests unless `Sec-Fetch-Site` is `same-origin` (or `none`), with an `Origin` fallback.
- **World code runs in the worker.** UT, catalog worlds and apworlds players supply all run in the Web Worker. Workers have no localStorage or DOM, so saved connections and passwords are out of their reach, and the page renders everything the worker sends as text.
- **Worker CSP.** The server gives `worker.mjs` its own policy, built from the `?room=host:port` the page passes: scripts only from kalapana with no eval, and connections only to kalapana and that room. An IPv6 literal falls back to any WebSocket host, since CSP can't name one. Verified with a probe apworld: eval and `new Function` throw, and fetch and WebSocket requests to another origin never leave the browser.
- **What world code can still reach.** The session's own room address, slot, password, YAML and pack; the room itself, as that slot; and the origin's IndexedDB, Cache API and OPFS. Kalapana stores nothing in those today. A saved library would have to treat their contents as untrusted.
- **Server side.** Index apworlds run only inside the analyzer sandbox, and uploaded apworlds never reach the server. The server process itself never imports world code.

## Known limitations

- **Native dependencies.** Worlds needing native packages fail analysis and don't appear in the catalog (for example soe, which the index also disables).
  - **Stand-ins:** `runtime/native_stubs.py` provides `dolphin_memory_engine` and `tkinter`, which some apworlds import only for their game clients. Imports succeed, and anything called raises (`tkinter.TclError` for tkinter, which AP's dialog helpers treat as "no GUI"). This brought in Luigi's Mansion, PokePark, Minecraft Dig and Oracle of Ages, whose imports touch nothing from those modules while loading.
  - **Vendored for worlds:** `maseya-z3pr` (a PyPI wheel, for Clair Obscur) and `zilliandomizer` (source at the commit AP's Zillion requires, since it isn't on PyPI) are pure Python and ship in the core bundle.
  - **Libraries an apworld ships:** Super Junkoid carries `super_junkoid_randomizer` in its own folder and imports it by its top-level name, which desktop AP arranges by extracting it from the zipped `.apworld`. `runtime/bundled_libraries.py` answers such an import from a world's folder, but only when that world's `requirements.txt` names the package.
- **Rooms without TLS** can't be reached from an https page.
- **No saved library yet.** The test instance doesn't keep uploaded YAMLs and packs between visits. OPFS persistence was proven in the spikes but isn't wired in.
- **Missing UI.** No hints tab, map groups or location icons yet.
- **Uploaded apworlds aren't kept.** The choice lasts until the page is reloaded. A huge or malicious archive can exhaust the tab's memory, but nothing beyond the tab.
- **Saved password.** The room password is kept in plain text in the browser's localStorage, along with the Recent list.
- **Safari** is untested.
- **Randomized YAML options.** UT's own limitation still applies: they need the rolled values filled in.

## Open decisions

1. **Handoff token details.** Token lifetime, and whether redeeming requires the room to be running.
2. **Guard.** Approve the `Sec-Fetch-Site` check as HANDOFFs to puna and the lobby?
3. **UT pinning.** Keep the trackers pinned in `deploy/trackers.json`, or add them to Archipelago-index?

## Milestones

1. **Test instance** (this). Server refresh and sandboxed analysis, catalog, browser client, image and CI. Verified end to end locally against AP 0.6.7 rooms for TUNIC (with map) and Stardew (with YAML), and in the container.
2. **Deploy to `ut.ionium.us`** on the shared volume. Test against a live pahoa room.
3. **Client polish:** persistent library, hints tab, autocomplete, map groups and icons.
4. **Puna handoff:** link, guard, then token.
5. **Launch:** separate domain, uploaded apworlds, Safari pass.

# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for human
contributors.

## What this is

A Gladys Assistant **external integration** for the **Solar Manager** energy
manager (Switzerland), read only, through the official v3 cloud API (Swagger
"Solar Manager External API" 1.100.0, `x-api-key` header). Node.js 22+, ESM, no
build step, its own sandboxed Docker container;
[`@gladysassistant/integration-sdk`](https://github.com/GladysAssistant/integration-sdk-js)
is its only runtime dependency. Neighbour module: gladys-sungrow.

## Commands

```bash
npm install
gi test        # node --test, on this VM (RAM-capped)
gi ci          # the whole CI locally: Prettier, ESLint, Node 22 and 24, Docker, store validator
node scripts/cover.mjs cover.png    # regenerates the cover (800x534)
heavy memcap node scripts/mutants.mjs   # mutation check of the guards (one at a time)
```

## Architecture

```
index.js              SDK wiring only (src/handlers.js registers before connect())
src/app.js            the cycle: live read, statistics, pauses, refused key, status, devices
src/api.js            the two v3 GET paths (stream, range), headers, server time (Date)
src/http.js           HTTPS transport bounded in size and time, abortable; error classes
src/model.js          answers -> values (strict numbers, source time)
src/energy.js         lifetime counters from the 5-minute buckets (cursor, never twice)
src/guard.js          index guard of gladys-p1-monitor (as is)
src/devices.js        site / grid / battery devices, features, UUID v5 of the 30-min feature
src/store.js          /data (FileStore: missing = empty, unreadable = NOT empty) + repair
src/publisher.js      states to Gladys within 250 a minute
src/i18n.js           texts (en, fr), names of 30 characters at most
test/                 node --test, fake Gladys of the SDK, fake cloud, virtual and real clocks
scripts/              cover generator, mutants (list in scripts/mutants.json)
```

## Rules

- **External ids are forever.** Build them with
  `gladys.externalIds(type, platformId)`, `platformId` being the unique id the
  platform gives the device (serial, cloud id, MAC), never a label. Gladys keys
  devices, their history, scenes and dashboards on them: changing one creates a
  new device and orphans the old one. The same goes for every key users store:
  manifest `config_schema`, `actions`, widget and scene keys, feature keys.
- **Every feature carries `name`, `min`, `max`, `read_only` and
  `has_feedback`**, even where they mean nothing: Gladys stores them NOT NULL.
  `min`/`max` are `0`/`1` for a binary feature, the real range for a numeric
  one, `0`/`0` for a feature without a range (text, image...). A missing one
  can pass the publication on a core that does not check it, then fail when
  the user clicks "Add" (HTTP 422 `t_device_feature.min cannot be null`). The
  SDK's fake Gladys refuses it on publication, and `test/manifest.test.js`
  checks them.
- **The container rootfs is read-only.** Write only under `/data`, the one
  writable volume. Never log tokens, passwords or API keys.
- **Versions belong to the Release workflow** (Actions → Release). Never write
  a version in `src/` or in a test: the code reads `package.json` (User-Agent),
  the tests compare the files with each other. 0.1.0 was set by hand.
- **The API key** stays in memory: never in a log, a status, an error, `/data`.
  A refused key leaves two 8-bit prints of a salted HMAC in `/data`.
- **Energy**: a counter is saved to `/data` before it is published (a restart
  never counts a bucket twice); the cursor is a source time (never the local
  clock); a missing bucket is waited for 2 hours (open window, only growth
  added), then left; in doubt, count less. The two Gladys indexes go
  through `src/guard.js`.
- **Clocks**: `monotonic` paces reads and pauses; the wall clock only dates
  `/data`; the guard gets the source time of the buckets.
- **Changelog.** Every user-visible change adds a line under `## [Unreleased]`
  in `CHANGELOG.md` (`### Added`, `Changed`, `Fixed`, `Removed`, `Security`).
  Never write a version heading: the Release workflow moves the section, and it
  becomes the notes of the GitHub Release.
- **Manifest.** Texts are multi-language objects `{ "en": ..., "fr": ... }`:
  `label`, `description` and `placeholder` alike, never a plain string. The
  catalog `description` holds 10 to 100 characters per language. A field the
  older cores do not know needs a higher `gladys_version` minimum
  (`categories`: 4.86.0; `widgets`, `scene_triggers`, `scene_actions`,
  `type: "provider"`: 5.1.0). `test/manifest.test.js` ties the manifest to the
  code (defaults, action, scene and widget handlers): change both sides
  together.
- **User-facing text** is bilingual (English and French): action messages,
  manifest texts, and `docs/en.md` / `docs/fr.md`, kept in sync.
- **Style.** Prettier formats, ESLint catches mistakes. Comments explain why,
  in English. Tests never touch the network.

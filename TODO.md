# TODO — Solar Manager

Handoff document: what is done, what was decided, what comes next. Keep it up
to date at the end of every milestone.

## Status

- [x] **Milestone 1 — core** (2026-12-04): one gateway (smId) read through the
      official v3 cloud API with an API key (`x-api-key`), read only. Live values
      (`/v3/users/{smId}/data/stream`) every 60 s; lifetime counters built from
      the 5-minute statistics (`/v3/users/{smId}/data/range`) every 15 min,
      saved before publication; index guard of gladys-p1-monitor on the two
      Gladys indexes; pauses (429, 5xx, daily budget) and refused key kept in
      `/data`; Test and Accept buttons; docs en/fr; cover. Tested against
      answers made after the Swagger spec only (Node 22 and 24).
- [x] **Review r1 corrections** (2026-12-04): cursor in source time, open
      window of 2 h for missing or late buckets, one bucket size, older live
      dates and stale republication refused, final `stop()`, backoff doubling,
      6-hour statistics window, budget test, `/data` size checked first.
- [x] **Review r2 corrections** (2026-12-04): guard dated by the time the
      counted buckets cover (a late fill is no jump), buckets known by their
      slot on the 5-minute grid (15 s tolerance), a lowered bucket tested, no
      cursor placed again without a readable `Date`, an answer without
      `interval` taken only on the grid.
- [ ] **Milestone 2 — real account**: run against a real account and gateway
      (see below), turn the answers (anonymized) into fixtures, fix what
      differs.
- [ ] **Later**: several gateways (an installer key: `GET /v1/users` lists them);
      per-device values (`devices` of the live answer, `/v3/users/{smId}/devices`:
      heat pump, car charger, water heater temperatures and powers) as read-only
      sensors; the exchange of the key for a short-lived Bearer token
      (`POST /v3/auth/refresh`) if Solar Manager asks for it.

## Decisions

- **Logo (2026-12-09)**: official logo taken from the header of https://www.solarmanager.ch (logo.svg, light on a dark card); /impressum/ and /agb/ have no logo or brand rule (holder Solar Manager AG read in the impressum); trademark notice kept.
- **Version 0.1.0** set by hand (package.json, lock, manifest, `docker_image`);
  never written in `src/` (read from package.json) nor in the tests.
- **API v3 only** (v1 read paths deprecated in the spec 1.100.0). The checked
  endpoint answers `401 {"statusCode":401,"error":"Unauthorized",...}` without a
  key (2026-12-04): the API is live.
- **`x-api-key` header on every request**, not the Bearer exchange of
  `/v3/auth/refresh`: key rotation is not handled in v1. Writing a renewed key
  back is possible (`setConfig` of the SDK, keys outside `config_schema`), but
  with rotation on every refresh voids the previous token at once: a refresh
  whose `setConfig` fails (Gladys unreachable, restart in between) would lose
  the key for good. The docs and the manifest ask to leave rotation off; the
  "key refused" status says that a key with rotation on expires after 30 days.
  Rotation through `/v3/auth/refresh` + `setConfig` (written before the old
  token is dropped) is a later milestone. To check on a real account whether a
  key with rotation on still works in `x-api-key`.
- **smId required in the configuration**: `/v1/users` (to list gateways) is
  meant for installers; not checked with a user key.
- **Lifetime counters from the buckets**: the v3 API has no lifetime counter
  (the `Wh` of the live answer cover its own 10-second interval, the device
  `iWhTotal` / `eWhTotal` restart every day). Counted once each bucket ended
  10 min ago by the server's `Date`; cursor and totals saved before
  publication (a failed save drops the new state). Out of bounds (`max_power_kw`
  × 5 min + 50 Wh), negative or unreadable: not counted. Look-back 2 days.
  The first answer only places the cursor (nothing before is counted). A
  counter without a state starts from the value Gladys holds (re-install).
- **Open window of 2 hours (review r1, I2/I3)**: the cursor is the END of the
  last bucket closed for good; the buckets after it are read again at every
  statistics read, with the Wh already counted by bucket and counter (`seen` in
  `/data`): only growth is added, never a drop. A bucket missing, empty or
  incomplete is waited for until 2 h after its end, then closed (logged).
  Overcounting is irreparable (an index never drops, Gladys counts every rise),
  undercounting is not: in doubt, less. A bucket is known by its slot on the
  5-minute UTC grid (its `t` rounded, within 15 s: the first sample of a bucket
  may come a few seconds after it starts); further off: not counted. Two `t` in
  one slot: the smaller value. An answer whose `interval` is not 300: nothing
  counted, tried at the next read; without `interval` (optional in the spec):
  taken as 300 only when every `t` is on the grid and two slots in a row are
  300 s apart, otherwise nothing counted (logged once). A cursor
  that grew after a late fill is not undone: a bucket the cloud LOWERS after it
  was counted keeps the higher value (10 min of settling first; tested, review
  r2 I3): the overcount is bounded by what was taken off.
- **Cursor in source time (review r1, I1)**: never capped by the local clock in
  `/data` (a gateway without RTC restarts with an old time); the statistics
  window is placed by the `Date` of the live answer just read; a cursor more
  than 1 h ahead of it is placed again (nothing counted up to there, logged).
  Only with a readable `Date` (review r2, m1): without it the time is the local
  clock, which may be the wrong one, so a cursor ahead waits (no statistics
  read, nothing counted, logged once) until a dated answer.
- **Window of 6 h at most per statistics read** (review r1, m3): an outage is
  caught up read after read (a day in about an hour); whether the API refuses
  or cuts longer windows is not documented (to check on a real account).
- **Guard dated with the time covered** (review r2, I1): the cursor plus 5 min
  for each bucket of the open window that brought energy, not the end of the
  newest bucket: energy filled late into older buckets moves the date on, so a
  gateway buffer after an outage is no jump, and the index still never rises
  faster than `max_power_kw` over the time it covers. Source time, not the
  wall clock: no local clock in its decision.
- **Freshness**: live values published only when `t` is newer than the last one
  seen and less than 2 h old by the server's `Date` (more than 5 min ahead:
  unreadable). The last `t` is in `/data` (no republication after a restart).
  `deviceCreated` / `DEVICE_UPDATED` republish the last values only while their
  age (at the read, plus the monotonic time since) is under 2 h and no live
  problem (stale, no date) was seen since.
- **Refusal**: 401 on the live read only. 403 anywhere, 401 on the statistics:
  never a refused key ("non lu", statistics spaced 30 then 60 min). Refused key:
  two 8-bit HMAC prints (labels `a`, `b`, salt of 16 random bytes) in `/data`,
  the key itself in memory only; a new key is compared in full in a running
  process; after a restart, the key in use when the prints matched becomes the
  refused one in memory.
- **No quota published**: 60 s minimum interval, one request at a time, daily
  budget 2,000 (about 1,540 at the default pace), 429 honoured (`Retry-After`,
  1 min–6 h, 15 min default).
- **`/data` unreadable** (not missing): nothing sent (the refused key and the
  pauses are unknown), read again every 10 s, one read at a time, bounded wait.
- **Device names** ≤ 30 characters ("Solar Manager – batterie"); one gateway, so
  no smId in the name.
- **`countries: ["CH"]`**, `gladys_version >= 5.3.0` (countries), category
  `energy`, no `keywords`.
- `poll_frequency` not used (as gladys-sungrow): the app paces itself.
- **`stop()` is final** (review r1, I5): a `closed` flag checked by `schedule`,
  `tick`, `cycle`, the transport (last check before a request), `connected` /
  `start` after `getConfig()`, and the /data retry timer.

## To check on a real account

- Where the API key is created in the Solar Manager web app, and whether a user
  key (not an installer one) reads `/v3/users/{smId}/data/stream` and `/range`.
- The real `t` of the live answer (ISO with `Z`?), the `Date` header, and how
  late the 5-minute buckets are complete (10 min assumed); whether a bucket
  covers `[t, t + 5 min)`.
- The answer of `/range` for a gateway offline (missing buckets? zeros?).
- Whether `iW` / `eW` are both present or only one, and whether `soc` is
  absent without a battery (the battery device appears only with a `soc`).
- Rate limits, if any (429, `Retry-After`).

## Next patch

- Review r3 minors (`_lots/lot28/reviews/solar-manager-r3.md`): a constant offset of more than 15 s (e.g. `t` in the middle of the period) counts nothing, forever, while the status stays "Connected": show it in the status; reviewer mutant T4 survives: add an app test where a cursor ahead is placed back when the response is dated.

Bug confirmed by the Tigo review (lot 31): if the credentials change while /data is unreadable, the /data re-read timer (bound to `generation`) stops for good and the status still says "re-read every 10 s". Fix as in gladys-tigo-energy (mutant 29).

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
- [ ] **Milestone 2 — real account**: run against a real account and gateway
      (see below), turn the answers (anonymized) into fixtures, fix what
      differs.
- [ ] **Later**: several gateways (an installer key: `GET /v1/users` lists them);
      per-device values (`devices` of the live answer, `/v3/users/{smId}/devices`:
      heat pump, car charger, water heater temperatures and powers) as read-only
      sensors; the exchange of the key for a short-lived Bearer token
      (`POST /v3/auth/refresh`) if Solar Manager asks for it.

## Decisions

- **Version 0.1.0** set by hand (package.json, lock, manifest, `docker_image`);
  never written in `src/` (read from package.json) nor in the tests.
- **API v3 only** (v1 read paths deprecated in the spec 1.100.0). The checked
  endpoint answers `401 {"statusCode":401,"error":"Unauthorized",...}` without a
  key (2026-12-04): the API is live.
- **`x-api-key` header on every request**, not the Bearer exchange of
  `/v3/auth/refresh`: with key rotation on, every refresh returns a new refresh
  token and voids the old one, which would have to be kept in `/data` (a secret
  in `/data`: refused by the rules) or written back to the configuration (not
  possible). The docs ask to leave rotation off. To check on a real account
  whether a key with rotation on still works in `x-api-key`.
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
- **Guard dated with the source time** (end of the last bucket counted), not the
  wall clock: no local clock in its decision.
- **Freshness**: live values published only when `t` changed and is less than
  2 h old by the server's `Date` (more than 5 min ahead: unreadable). The last
  `t` is in `/data` (no republication after a restart).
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

# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.3] - 2026-12-09

### Changed

- Cover: the official logo of Solar Manager (with its trademark notice)

## [0.1.2] - 2026-12-05

### Changed

- Trademark notice for Solar Manager and its logo (README, docs, third-party notices)

## [0.1.1] - 2026-12-04

### Added

- First version: one Solar Manager gateway read through the official v3 cloud
  API with an API key, read only. Live solar power, home consumption, grid import
  and export, battery charge and power; lifetime energy counters built from the
  5-minute statistics (solar production and energy bought as guarded Gladys
  indexes, consumption and injection as plain totals). Pauses on 429 and 5xx,
  refused key kept as prints in `/data`, daily budget, Test and Accept buttons.

### Fixed

- Energy counters: a bucket is never counted twice (repeated in an answer,
  answered in another bucket size, or after a restart with the local clock
  behind); a missing, empty or late bucket is waited for 2 hours instead of
  being lost at once; an outage is caught up 6 hours per statistics read.
- Live values: a value dated before the last one seen is never published, and
  adding or editing a device never republishes a value over 2 hours old.
- Stopping the integration leaves no timer and sends no request, even during a
  read or while the configuration is read.
- An unreadable live answer now doubles the wait at each failure, as documented.
- `/data`: the file size is checked before the file is read.
- Docs: the real reason why key rotation must stay off.
- Energy indexes: the buffer a gateway sends after an outage is no longer held
  back as a jump (the guard is dated by the time the counted periods cover).
- Energy counters: a period dated a few seconds off the 5-minute grid is counted
  (once per slot) instead of stopping the count; an answer without a period
  size is counted only on the 5-minute grid (otherwise logged once); without a
  readable server date, a saved position ahead of the local clock waits instead
  of being placed again; a value of 0 is no longer logged as a held jump.

[Unreleased]: https://github.com/LM1LC3N7/gladys-solar-manager/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/LM1LC3N7/gladys-solar-manager/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-solar-manager/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-solar-manager/releases/tag/v0.1.1

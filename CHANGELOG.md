# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

### Added

- First version: one Solar Manager gateway read through the official v3 cloud
  API with an API key, read only. Live solar power, home consumption, grid import
  and export, battery charge and power; lifetime energy counters built from the
  5-minute statistics (solar production and energy bought as guarded Gladys
  indexes, consumption and injection as plain totals). Pauses on 429 and 5xx,
  refused key kept as prints in `/data`, daily budget, Test and Accept buttons.

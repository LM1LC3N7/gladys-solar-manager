# gladys-solar-manager

[Gladys Assistant](https://gladysassistant.com) external integration for the
**Solar Manager** energy manager (Switzerland), **read only**, through the
official Solar Manager cloud API (v3) and your API key: solar power and
production, home consumption, energy bought from and fed into the grid, battery
charge and power.

> Unofficial, not affiliated with Solar Manager. Never tested with a real account
> nor a real gateway yet: tested against answers made after the official API
> specification only.

- User documentation: [English](docs/en.md), [français](docs/fr.md).
- Changes: [CHANGELOG.md](CHANGELOG.md). Work in progress and decisions:
  [TODO.md](TODO.md). Rules for contributors: [CLAUDE.md](CLAUDE.md).

## Development

```bash
npm install
npm test               # node --test (fake Gladys, fake cloud, virtual clock)
npm run lint
npm run format:check
```

The tests never touch the network: the Solar Manager cloud is faked after the
official Swagger specification (`https://cloud.solar-manager.ch/swagger.json`,
1.100.0), and the test API key is built at run time.

## Release

Releases go through the Release workflow (Actions → Release): it bumps
`package.json`, the lock and the manifest, tags, builds and pushes the
multi-arch image to `ghcr.io/lm1lc3n7/gladys-solar-manager`.

## License

Apache-2.0 (see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

Solar Manager and its logo are trademarks of Solar Manager AG. This integration is unofficial and is not affiliated with, endorsed or sponsored by Solar Manager AG.

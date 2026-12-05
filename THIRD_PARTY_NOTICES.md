# Third-party notices

This integration is licensed under the Apache License 2.0 (see `LICENSE`).

It contains **no code ported from another project**. The requests and the
reading of the answers follow the official public specification of the Solar
Manager cloud API ("Solar Manager External API", Swagger 2.0, version 1.100.0,
<https://cloud.solar-manager.ch/swagger.json>, read on 2026-12-04): paths,
parameters, the `x-api-key` header and the field names of the answers. No text
of that specification is copied.

The `src/guard.js` file comes from gladys-p1-monitor and gladys-sungrow (same
author, Apache-2.0).

Runtime dependency: `@gladysassistant/integration-sdk` (Apache-2.0), with its
own notices in its package.

Solar Manager and its logo are trademarks of Solar Manager AG. This integration is unofficial and is not affiliated with, endorsed or sponsored by Solar Manager AG.

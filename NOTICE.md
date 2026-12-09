# Notice

## Nibloft

Nibloft is a modified version of **Nootion**.

- Nootion: https://github.com/btronquo/Nootion
- Author: Boris Tronquoy
- Licence: GNU Affero General Public License, version 3 only (AGPL-3.0-only)
- Forked at commit `1b2888a` (2 December 2026, 27 commits after Nootion 4.3.1), tagged `nootion-base-1b2888a` in this
  repository.

Nootion: Copyright (C) 2026 Boris Tronquoy.
Modifications for Nibloft: Copyright (C) 2026 the Nibloft authors.

Nibloft is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public
License as published by the Free Software Foundation, version 3 of the License. It is distributed in the hope that it
will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

## Modified version (AGPL-3.0 section 5)

This is a modified version of Nootion. It was modified starting on **3 December 2026**. Nibloft is not Nootion and is
not endorsed by its author; please report problems with Nibloft here, not to Nootion.

## Source code for network users (AGPL-3.0 section 13)

Everyone who uses Nibloft over a network can get its source code through the "Source code" link in the app (on the
sign-in page, in My account and in Administration). The link points to `SOURCE_CODE_URL`, which defaults to
https://github.com/tinkerlyn/nibloft. Whoever runs a further modified version must point it at that version's source.

## Nibloft for iPad

The iPad app is part of this modified version of Nootion by Boris Tronquoy. The combined app is licensed under the GNU
Affero General Public License, version 3 only (AGPL-3.0-only). The Nootion and Nibloft copyright notices above apply.
See [LICENSE](LICENSE) for the full text and warranty terms.

The app's [source code](https://github.com/tinkerlyn/nibloft/tree/main/apps/mobile) is in `apps/mobile`.
Third-party notices are generated for inclusion in the app bundle from its locked dependencies and the
[mobile inventory](apps/mobile/legal/README.md).

## Significant modifications

Newest last. Keep this list up to date with each significant change.

- 2026-12-03, 0.1.0: renamed Nootion to Nibloft in the interface, e-mails, package names, cookies, storage keys, the
  plugin API global, CSS classes, the desktop app and the Docker image. `NOOTION_*` environment variables became
  `NIBLOFT_*`. The default database file is `nibloft.db`. Placeholder logo.
- 2026-12-03, 0.1.0: "Based on Nootion by Boris Tronquoy" credit and a "Source code" link in the app
  (`SOURCE_CODE_URL`). Version numbering restarted at 0.1.0; Nootion's changelog moved to
  [docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).
- 2026-12-03, 0.1.0: the update check is off by default (`UPDATE_CHECK=true` turns it on) and never asks Nootion's
  repository. Nootion's website (`site/`), its GitHub Pages workflow and the screenshots were removed.
- 2026-12-03, 0.1.0: CI publishes a linux/amd64 image to `ghcr.io/tinkerlyn/nibloft` once the tests pass; the desktop
  installers are built by hand only, unsigned.
- 2026-12-03, 0.1.0: a non-secret `nibloft_signed_in=1` cookie on `SESSION_HINT_COOKIE_DOMAIN` while signed in, for the
  landing page.
- 2026-12-03: a landing page for nibloft.com in `landing/` (static Cloudflare Worker, outside the app).
- 2026-12-07: security fixes before the source code was published (see the "Security" section of
  [CHANGELOG.md](CHANGELOG.md)): access checks in sync, imports, relations, public forms and automations; route-based
  guards; live editing sessions ended when access or a session ends; e-mail confirmation and stricter SSO linking;
  login limits; a narrower Content-Security-Policy; approved PeerTube instances; desktop IPC limited to the launcher.
- 2026-12-07: Docker and desktop releases carry licence texts and generated third-party notices. The web app links
  to the AGPL licence and the third-party notices.
- 2026-12-09: started Nibloft for iPad and its bundled licence notices.

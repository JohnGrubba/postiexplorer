# Third-party license texts

The complete generated attribution set is
[`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) (`npm run notices`).

This directory holds verbatim texts that are also bundled as Tauri resources
because their licenses require the notice to accompany binary distributions:

| Directory | Contents |
| --------- | -------- |
| `oracledb/` | Verbatim [`rust-oracledb`](https://crates.io/crates/oracledb) `26.0.0-beta.6` LICENSE/NOTICE (UPL-1.0 OR Apache-2.0, Copyright © 2026 Oracle and/or its affiliates) |
| `spdx/` | Canonical SPDX texts used when a crate declares only a license expression; the generator adds a new file when needed |

The font licenses live next to the fonts in
[`src/assets/fonts/`](../src/assets/fonts/): `Inter-OFL.txt` and
`JetBrainsMono-OFL.txt` (SIL OFL 1.1).

`tauri.conf.json` bundles `LICENSE`, both OFL texts, the `oracledb`
license/NOTICE, and `THIRD_PARTY_NOTICES.md` with the app resources.

Re-run `npm run notices` whenever `Cargo.lock` or `package.json` changes; it
also refreshes `oracledb/` and adds any needed `spdx/` text. CI runs
`npm run license:check` to reject GPL/AGPL/unknown licenses and fails if the
committed notices/vendored texts differ from a fresh generation.

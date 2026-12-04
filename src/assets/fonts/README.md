# Bundled fonts

These files are self-hosted copies of the fonts used by the UI, so the app never
contacts Google Fonts at runtime.

| Family | Files | Upstream | Copyright |
| ------ | ----- | -------- | --------- |
| Inter (variable 400–700) | `inter-*.woff2` | <https://github.com/rsms/inter> | Copyright 2020 The Inter Project Authors |
| JetBrains Mono (variable 400–500) | `jetbrains-mono-*.woff2` | <https://github.com/JetBrains/JetBrainsMono> | Copyright 2020 The JetBrains Mono Project Authors |

The files are the subsetted `woff2` builds served by the Google Fonts API for
this CSS request:

```
https://fonts.googleapis.com/css2?family=Inter:wght@400..700&family=JetBrains+Mono:wght@400..500&display=swap
```

Both families are licensed under the **SIL Open Font License, Version 1.1**:

- Inter: [`Inter-OFL.txt`](./Inter-OFL.txt)
- JetBrains Mono: [`JetBrainsMono-OFL.txt`](./JetBrainsMono-OFL.txt)

They are **not** covered by the repository's MIT license. Neither family
declares a Reserved Font Name, so keeping the original family names on the
unmodified subsets is permitted by the OFL. The OFL requires the copyright and
license notice to accompany the fonts; `tauri.conf.json` bundles both
`*-OFL.txt` files as application resources, and the texts live here in the
source tree as well.

#!/usr/bin/env node
/**
 * Generate THIRD_PARTY_NOTICES.md.
 *
 * Sources:
 *   - `cargo metadata` for every Rust package in src-tauri/Cargo.lock
 *     (all platforms, including build-only crates — over-inclusive on purpose)
 *   - the production npm dependency closure of package.json
 *   - the bundled Inter / JetBrains Mono OFL texts
 *
 * License texts are read from each package's own LICENSE/NOTICE files when it
 * ships them. Crates that only declare an SPDX expression (no license file)
 * fall back to the canonical SPDX text in licenses/spdx/ (fetched and added
 * there automatically when a new identifier appears), plus the metadata authors.
 *
 * Re-run after changing Cargo.lock / package.json:
 *   npm ci
 *   cargo fetch --locked --manifest-path src-tauri/Cargo.toml
 *   node scripts/generate-notices.mjs
 *
 * `cargo fetch` matters: it downloads every target's sources (Windows/macOS
 * crates too), so the output does not depend on the host OS. The script needs
 * network access only when a new SPDX fallback text has to be fetched.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

const ROOT = process.cwd();
const OUT = join(ROOT, "THIRD_PARTY_NOTICES.md");
const SPDX_DIR = join(ROOT, "licenses", "spdx");

const LICENSE_FILE_RE =
  /^(LICEN[CS]E|COPYING|COPYRIGHT|NOTICE|UNLICENSE)([-._].*)?$/i;

// ── helpers ──────────────────────────────────────────────────────

function cargoMetadata() {
  const args = [
    "metadata",
    "--format-version",
    "1",
    "--locked",
    "--manifest-path",
    join(ROOT, "src-tauri", "Cargo.toml"),
  ];
  try {
    return JSON.parse(
      execFileSync("cargo", [...args, "--offline"], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    return JSON.parse(
      execFileSync("cargo", args, {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  }
}

function readText(file) {
  try {
    return readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim();
  } catch {
    return "";
  }
}

function licenseFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => LICENSE_FILE_RE.test(name))
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile());
}

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

/** Give a license file a human label instead of "LICENSE / LICENSE-MIT / …". */
function fileLabel(name, text, licenseExpr) {
  const n = name.toLowerCase();
  if (/mit/.test(n)) return "MIT";
  if (/apache/.test(n)) return "Apache-2.0";
  if (/bsd-3|bsd3/.test(n)) return "BSD-3-Clause";
  if (/bsd-2|bsd2/.test(n)) return "BSD-2-Clause";
  if (/isc/.test(n)) return "ISC";
  if (/mpl/.test(n)) return "MPL-2.0";
  if (/upl/.test(n)) return "UPL-1.0";
  if (/unlicense/.test(n)) return "Unlicense";
  if (/zlib/.test(n)) return "Zlib";
  if (/cc0/.test(n)) return "CC0-1.0";
  if (/copyright/.test(n)) return "Copyright";

  if (/Apache License,?\s+Version 2\.0/i.test(text)) return "Apache-2.0";
  if (/Mozilla Public License,?\s+Version 2\.0/i.test(text)) return "MPL-2.0";
  if (/SIL OPEN FONT LICENSE/i.test(text)) return "SIL OFL 1.1";
  if (/Permission is hereby granted, free of charge/i.test(text)) return "MIT";
  if (/Redistribution and use in source and binary forms/i.test(text)) {
    return "BSD";
  }
  if (/Permission to use, copy, modify, and\/or distribute/i.test(text)) {
    return "ISC";
  }

  const first = licenseOptions(licenseExpr)[0]?.[0]?.join(" AND ");
  return first || "License";
}

function normalizeLicense(expr) {
  if (!expr) return "";
  return expr
    .replace(/[()]/g, " ")
    .replace(/\//g, " OR ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split an SPDX expression into OR branches, each a list of single IDs. */
function licenseOptions(expr) {
  const normalized = normalizeLicense(expr);
  if (!normalized) return [];
  return normalized.split(/\s+OR\s+/i).map((branch) =>
    branch
      .split(/\s+AND\s+/i)
      .map((token) =>
        token
          .split(/\s+WITH\s+/i)
          .map((part) => part.trim())
          .filter(Boolean),
      )
      .filter((parts) => parts.length > 0),
  );
}

/** All distinct SPDX identifiers (including exception IDs) in an expression. */
function licenseIds(expr) {
  const ids = new Set();
  for (const branch of licenseOptions(expr)) {
    for (const parts of branch) for (const id of parts) ids.add(id);
  }
  return [...ids].sort();
}

// Copyleft options in a dual/triple licence are not used by this project;
// don't reproduce their texts. A GPL-only dependency will still fail the
// `npm run license:check` gate.
const SKIP_CANONICAL = new Set([
  "GPL-2.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "AGPL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "LGPL-2.1",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
]);

async function canonicalText(id) {
  if (SKIP_CANONICAL.has(id)) return "";
  const local = join(SPDX_DIR, `${id}.txt`);
  if (existsSync(local)) return readFileSync(local, "utf8").trim();
  for (const url of [
    `https://raw.githubusercontent.com/spdx/license-list-data/main/text/${id}.txt`,
    `https://raw.githubusercontent.com/spdx/license-list-data/main/exceptions/${id}.txt`,
  ]) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (text) {
        mkdirSync(SPDX_DIR, { recursive: true });
        writeFileSync(local, text + "\n");
        return text;
      }
    } catch {
      /* try next */
    }
  }
  return "";
}

function addTo(map, key, value) {
  if (!map.has(key)) map.set(key, value);
  return map.get(key);
}

const unresolved = new Set();
const licenseTexts = new Map(); // hash -> { text, labels:Set, usedBy:Set }
function addLicenseText(text, label, usedBy) {
  const clean = String(text ?? "").trim();
  if (!clean) return;
  const hash = createHash("sha256").update(clean).digest("hex");
  const entry = addTo(licenseTexts, hash, {
    text: clean,
    labels: new Set(),
    usedBy: new Set(),
  });
  if (label) entry.labels.add(label);
  if (usedBy) entry.usedBy.add(usedBy);
}

const noticeTexts = new Map(); // hash -> { text, usedBy:Set }
function addNoticeText(text, usedBy) {
  const clean = String(text ?? "").trim();
  if (!clean) return;
  const hash = createHash("sha256").update(clean).digest("hex");
  const entry = addTo(noticeTexts, hash, { text: clean, usedBy: new Set() });
  if (usedBy) entry.usedBy.add(usedBy);
}

// ── Rust crates ──────────────────────────────────────────────────

const metadata = cargoMetadata();
const rustPackages = metadata.packages
  .filter((p) => p.source !== null && p.name !== "postiexplorer")
  .sort((a, b) =>
    a.name === b.name
      ? a.version.localeCompare(b.version)
      : a.name.localeCompare(b.name),
  );

const rustRows = [];
const missingRust = [];

for (const pkg of rustPackages) {
  const key = `${pkg.name}@${pkg.version}`;
  const dir = dirname(pkg.manifest_path);
  const files = licenseFiles(dir);
  const license = normalizeLicense(pkg.license) || "UNKNOWN";
  const authors = (pkg.authors ?? []).join(", ") || pkg.repository || "";

  // Keep the vendored Oracle driver texts in sync with Cargo.lock.
  if (pkg.name === "oracledb") {
    const dest = join(ROOT, "licenses", "oracledb");
    mkdirSync(dest, { recursive: true });
    for (const name of ["LICENSE.txt", "NOTICE.txt"]) {
      const src = join(dir, name);
      if (existsSync(src)) writeFileSync(join(dest, name), readText(src) + "\n");
    }
  }

  rustRows.push(
    `| [${escapeCell(pkg.name)}](https://crates.io/crates/${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}) | ${escapeCell(pkg.version)} | ${escapeCell(license)} | ${escapeCell(authors)} |`,
  );

  if (files.length === 0) {
    missingRust.push(key);
    const ids = licenseIds(pkg.license);
    if (ids.length === 0) {
      addLicenseText(
        `This package declares no SPDX license expression.\n\nPackage: ${key}\nRepository: ${pkg.repository ?? "unknown"}`,
        "UNKNOWN",
        key,
      );
      continue;
    }
    for (const id of ids) {
      const text = await canonicalText(id);
      if (!text) {
        if (!SKIP_CANONICAL.has(id)) unresolved.add(id);
        continue;
      }
      const prefix =
        authors && !/copyright/i.test(text)
          ? `Copyright: ${authors}\n\n`
          : "";
      addLicenseText(prefix + text, id, key);
    }
    continue;
  }

  for (const file of files) {
    const text = readText(file);
    if (!text) continue;
    const name = basename(file);
    if (/^NOTICE/i.test(name)) addNoticeText(text, key);
    else addLicenseText(text, fileLabel(name, text, pkg.license), key);
  }
}

// ── npm production dependency closure ────────────────────────────

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const queue = Object.keys(rootPkg.dependencies ?? {});
const npmSeen = new Map();

while (queue.length > 0) {
  const name = queue.shift();
  if (!name || npmSeen.has(name)) continue;
  const pkgFile = join(ROOT, "node_modules", name, "package.json");
  if (!existsSync(pkgFile)) continue;
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  npmSeen.set(name, pkg);
  for (const dep of Object.keys({
    ...(pkg.dependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  })) {
    queue.push(dep);
  }
}

const npmPackages = [...npmSeen.values()].sort((a, b) =>
  a.name.localeCompare(b.name),
);

const npmRows = [];
const missingNpm = [];

for (const pkg of npmPackages) {
  const key = `${pkg.name}@${pkg.version}`;
  const dir = join(ROOT, "node_modules", pkg.name);
  const files = licenseFiles(dir);
  const license =
    typeof pkg.license === "string"
      ? pkg.license
      : pkg.license?.type ||
        (Array.isArray(pkg.licenses)
          ? pkg.licenses.map((l) => l.type).join(" OR ")
          : "") ||
        "UNKNOWN";
  const author =
    typeof pkg.author === "string"
      ? pkg.author
      : [pkg.author?.name, pkg.author?.email].filter(Boolean).join(" ");
  const repo =
    typeof pkg.repository === "string"
      ? pkg.repository
      : pkg.repository?.url ?? "";

  npmRows.push(
    `| [${escapeCell(pkg.name)}](https://www.npmjs.com/package/${encodeURIComponent(pkg.name)}/v/${encodeURIComponent(pkg.version)}) | ${escapeCell(pkg.version)} | ${escapeCell(normalizeLicense(license))} | ${escapeCell(author || repo)} |`,
  );

  if (files.length === 0) {
    missingNpm.push(key);
    const ids = licenseIds(license);
    if (ids.length === 0) {
      addLicenseText(
        `This package declares no SPDX license expression.\n\nPackage: ${key}\nRepository: ${repo || "unknown"}`,
        "UNKNOWN",
        key,
      );
      continue;
    }
    for (const id of ids) {
      const text = await canonicalText(id);
      if (!text) {
        if (!SKIP_CANONICAL.has(id)) unresolved.add(id);
        continue;
      }
      const prefix =
        author && !/copyright/i.test(text) ? `Copyright: ${author}\n\n` : "";
      addLicenseText(prefix + text, id, key);
    }
    continue;
  }

  for (const file of files) {
    const text = readText(file);
    if (!text) continue;
    const name = basename(file);
    if (/^NOTICE/i.test(name)) addNoticeText(text, key);
    else addLicenseText(text, fileLabel(name, text, license), key);
  }
}

// ── bundled fonts ────────────────────────────────────────────────

const fonts = [
  {
    name: "Inter",
    file: join(ROOT, "src", "assets", "fonts", "Inter-OFL.txt"),
  },
  {
    name: "JetBrains Mono",
    file: join(ROOT, "src", "assets", "fonts", "JetBrainsMono-OFL.txt"),
  },
];

// ── render ───────────────────────────────────────────────────────

const lines = [];
lines.push("# Third-Party Notices");
lines.push("");
lines.push(
  "PostiExplorer includes the third-party software below. This file is generated by",
  "`node scripts/generate-notices.mjs` from `src-tauri/Cargo.lock` (via `cargo metadata`)",
  "and the production npm dependency tree; do not edit it by hand. Re-run the",
  "generator after dependency changes.",
  "",
  "The PostiExplorer source code itself is MIT-licensed; see [`LICENSE`](./LICENSE).",
  "Bundled fonts are licensed under the SIL Open Font License 1.1 (texts below).",
  "",
  `Generated from ${rustPackages.length} Rust packages and ${npmPackages.length} production npm packages.`,
  "",
);
lines.push("## Rust crates");
lines.push("");
lines.push("| Crate | Version | License | Copyright / authors |");
lines.push("| ----- | ------- | ------- | ------------------- |");
lines.push(...rustRows);
lines.push("");
lines.push("## npm packages (production)");
lines.push("");
lines.push("| Package | Version | License | Copyright / authors |");
lines.push("| ------- | ------- | ------- | ------------------- |");
lines.push(...npmRows);
lines.push("");
lines.push("## Bundled fonts");
lines.push("");
for (const font of fonts) {
  lines.push(`### ${font.name}`);
  lines.push("");
  lines.push(readText(font.file));
  lines.push("");
}

lines.push("## License texts");
lines.push("");
lines.push(
  "Identical license files are listed once. `Used by` lists every package whose",
  "license file has exactly this text; see the package tables above for the full",
  "SPDX expression and authors. For dual/triple-licensed crates the tables list",
  "every option; this project uses a permissive option and does not reproduce",
  "unused copyleft texts.",
  "",
);
const sortedTexts = [...licenseTexts.values()].sort((a, b) => {
  const aLabel = [...a.labels].sort()[0] ?? "";
  const bLabel = [...b.labels].sort()[0] ?? "";
  if (aLabel !== bLabel) return aLabel.localeCompare(bLabel);
  return [...a.usedBy].sort()[0].localeCompare([...b.usedBy].sort()[0]);
});
for (const entry of sortedTexts) {
  const labels = [...entry.labels].sort().join(" / ") || "License";
  const used = [...entry.usedBy].sort();
  lines.push(`### ${labels} — ${used[0]}`);
  lines.push("");
  lines.push(used.join(", "));
  lines.push("");
  lines.push("```text");
  lines.push(entry.text);
  lines.push("```");
  lines.push("");
}

if (noticeTexts.size > 0) {
  lines.push("## NOTICE files");
  lines.push("");
  const sortedNotices = [...noticeTexts.values()].sort((a, b) =>
    [...a.usedBy].sort()[0].localeCompare([...b.usedBy].sort()[0]),
  );
  for (const entry of sortedNotices) {
    const used = [...entry.usedBy].sort();
    lines.push(`### ${used.join(", ")}`);
    lines.push("");
    lines.push("```text");
    lines.push(entry.text);
    lines.push("```");
    lines.push("");
  }
}

writeFileSync(OUT, lines.join("\n").trimEnd() + "\n");

console.log(
  `Wrote ${OUT} (${(readFileSync(OUT).length / 1024).toFixed(0)} KiB)`,
);
console.log(`  Rust packages: ${rustPackages.length}`);
console.log(`  npm packages:  ${npmPackages.length}`);
console.log(`  license texts: ${licenseTexts.size}`);
console.log(`  unique NOTICE files: ${noticeTexts.size}`);
if (missingRust.length > 0) {
  console.log(
    `  Rust packages without a license file (SPDX text used): ${missingRust.length}`,
  );
}
if (missingNpm.length > 0) {
  console.log(
    `  npm packages without a license file (SPDX text used): ${missingNpm.length}`,
  );
}
if (unresolved.size > 0) {
  console.log(
    `  unresolved SPDX license texts: ${[...unresolved].sort().join(", ")}`,
  );
}

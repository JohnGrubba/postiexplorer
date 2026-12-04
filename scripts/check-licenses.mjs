#!/usr/bin/env node
/**
 * CI license gate.
 *
 * - Rust: every package resolved by `cargo metadata` for src-tauri (all targets)
 * - npm: the production dependency closure of package.json
 *
 * A package passes when at least one SPDX "OR" branch is entirely allow-listed.
 * That means `MIT OR Apache-2.0 OR LGPL-2.1-or-later` passes via MIT/Apache,
 * while a GPL-only dependency fails.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();

const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "Unicode-3.0",
  "Unlicense",
  "UPL-1.0",
  "Zlib",
]);

const ALLOWED_EXCEPTIONS = new Set(["LLVM-exception"]);

const BLOCKED_HINTS =
  /\b(?:A?GPL|SSPL|BUSL|Commons-Clause|CC-BY-NC|CPAL|EUPL|OSL|RPL)\b/i;

function normalize(expr) {
  return String(expr ?? "")
    .replace(/[()]/g, " ")
    .replace(/\//g, " OR ")
    .replace(/\s+/g, " ")
    .trim();
}

function options(expr) {
  const normalized = normalize(expr);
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

function isAllowed(expr) {
  if (!expr) return false;
  if (BLOCKED_HINTS.test(expr)) return false;
  const branches = options(expr);
  if (branches.length === 0) return false;
  return branches.some((branch) =>
    branch.every((parts) =>
      parts.every((token) => ALLOWED.has(token) || ALLOWED_EXCEPTIONS.has(token)),
    ),
  );
}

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
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return JSON.parse(
      execFileSync("cargo", args, {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  }
}

const failures = [];
const metadata = cargoMetadata();
const rustPackageCount = metadata.packages.filter(
  (p) => p.source !== null && p.name !== "postiexplorer",
).length;

// ── Rust ─────────────────────────────────────────────────────────
for (const pkg of metadata.packages) {
  if (pkg.source === null || pkg.name === "postiexplorer") continue;
  if (!isAllowed(pkg.license)) {
    failures.push({
      ecosystem: "cargo",
      name: pkg.name,
      version: pkg.version,
      license: pkg.license || "(none)",
    });
  }
}

// ── npm production closure ───────────────────────────────────────
const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const queue = Object.keys(rootPkg.dependencies ?? {});
const seen = new Set();

while (queue.length > 0) {
  const name = queue.shift();
  if (!name || seen.has(name)) continue;
  const pkgFile = join(ROOT, "node_modules", name, "package.json");
  if (!existsSync(pkgFile)) {
    failures.push({
      ecosystem: "npm",
      name,
      version: "?",
      license: "(not installed)",
    });
    continue;
  }
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  seen.add(name);
  const license =
    typeof pkg.license === "string"
      ? pkg.license
      : pkg.license?.type ||
        (Array.isArray(pkg.licenses)
          ? pkg.licenses.map((l) => l.type).join(" OR ")
          : "");
  if (!isAllowed(license)) {
    failures.push({
      ecosystem: "npm",
      name: pkg.name,
      version: pkg.version,
      license: license || "(none)",
    });
  }
  for (const dep of Object.keys({
    ...(pkg.dependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  })) {
    queue.push(dep);
  }
}

if (failures.length > 0) {
  console.error("License check failed:\n");
  for (const f of failures) {
    console.error(`  ${f.ecosystem}\t${f.name}@${f.version}\t${f.license}`);
  }
  console.error(
    "\nAllowed licenses: " + [...ALLOWED].sort().join(", "),
    "\nAllowed exceptions: " + [...ALLOWED_EXCEPTIONS].sort().join(", "),
    "\nIf a new dependency is genuinely needed, update this gate deliberately.",
  );
  process.exit(1);
}

console.log(
  `License check passed (${rustPackageCount} Rust packages, ${seen.size} production npm packages).`,
);

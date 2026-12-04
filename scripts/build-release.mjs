/**
 * Release build helper.
 *
 *   npm run dist                build for the current OS, collect bundles into ./releases/
 *   npm run dist -- --bundles nsis|appimage|dmg ...
 *   SKIP_PORTABLE=1 npm run dist   skip collecting the raw portable binary
 *                                 (CI: only Windows x64 publishes the raw exe;
 *                                 Linux/macOS ship AppImage/dmg, avoiding flat
 *                                 release-asset name collisions)
 *
 * Why not `./dist`? That folder is Vite's frontend output (and Tauri's
 * `frontendDist`). Overwriting it would break `tauri build`. All finished
 * installers / portable binaries are copied to top-level `./releases/`
 * instead, preserving per-OS subfolders:
 *
 *   releases/windows/*.exe *.msi
 *   releases/linux/*.AppImage *.deb *.rpm
 *   releases/macos/*.dmg *.app.tar.gz
 *   releases/portable/postiexplorer*   (raw single-file binary)
 *
 * Collected bundle files are renamed to stable, versionless names
 * (see scripts/artifact-names.mjs), e.g.
 * `PostiExplorer_0.1.1_x64-setup.exe` → `PostiExplorer_x64-setup.exe`,
 * so `releases/latest/download/<file>` URLs never break on a version bump.
 * Set KEEP_VERSIONED_NAMES=1 to keep Tauri's original file names.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { stableName } from "./artifact-names.mjs";

const ROOT = process.cwd();
const OUT = join(ROOT, "releases");
const BUNDLE = join(ROOT, "src-tauri", "target", "release", "bundle");

const extraArgs = process.argv.slice(2); // forwarded to `tauri build`

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  // No shell: avoids DEP0190 and quoting issues. The Tauri CLI ships with
  // devDependencies, so call the local binary directly.
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: false });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function collect(dir, destSub, filter = () => true) {
  const src = join(BUNDLE, dir);
  if (!existsSync(src)) return 0;
  const dest = join(OUT, destSub);
  mkdirSync(dest, { recursive: true });
  const keepVersioned = !!process.env.KEEP_VERSIONED_NAMES;
  let n = 0;
  for (const f of readdirSync(src)) {
    const p = join(src, f);
    if (statSync(p).isFile() && filter(f)) {
      const out = keepVersioned ? f : stableName(f);
      cpSync(p, join(dest, out));
      console.log(`  collected ${dir}/${out}${out !== f ? ` (renamed from ${f})` : ""}`);
      n++;
    }
  }
  return n;
}

// 1. Full Tauri release build (runs `npm run build` for the frontend first).
// The CLI entry is a Node script — run it with the current node binary.
// No shell needed on any OS (and .cmd files can't run shell-less on Windows).
run(process.execPath, [
  join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js"),
  "build",
  ...extraArgs,
]);

// 2. Copy bundles to ./releases/. Start clean so a previous run (for example
// one that collected the portable binary) cannot leave stale release assets.
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let n = 0;
// Only collect the actual installer files. Tauri may also copy bundle
// resources (LICENSE, notices, icons) into these folders; uploading those as
// separate assets would duplicate the notice files across platforms and make
// the flat GitHub Release namespace collide.
n += collect("nsis", "windows", (f) => f.endsWith(".exe"));
n += collect("msi", "windows", (f) => f.endsWith(".msi"));
n += collect("appimage", "linux", (f) => f.endsWith(".AppImage"));
n += collect("deb", "linux", (f) => f.endsWith(".deb"));
n += collect("rpm", "linux", (f) => f.endsWith(".rpm"));
n += collect("dmg", "macos", (f) => f.endsWith(".dmg"));

// Raw portable binary (single file, no installer).
// Skipped with SKIP_PORTABLE=1. CI sets it on Linux, macOS and Windows ARM64,
// so only Windows x64 publishes `postiexplorer.exe` plus its notice files;
// this avoids duplicate names in the flat GitHub Release namespace.
const binName = process.platform === "win32" ? "postiexplorer.exe" : "postiexplorer";
const binSrc = join(ROOT, "src-tauri", "target", "release", binName);
if (!process.env.SKIP_PORTABLE && existsSync(binSrc)) {
  const dest = join(OUT, "portable");
  mkdirSync(dest, { recursive: true });
  cpSync(binSrc, join(dest, binName));
  console.log(`  collected portable/${binName}`);
  // The raw binary has no installer around it, so ship the license/notice
  // files as sibling release assets too (project MIT, bundled fonts, Oracle
  // driver). Keep the names flat so GitHub Release assets stay unique.
  const notices = [
    ["LICENSE", "LICENSE"],
    [join("src", "assets", "fonts", "Inter-OFL.txt"), "Inter-OFL.txt"],
    [join("src", "assets", "fonts", "JetBrainsMono-OFL.txt"), "JetBrainsMono-OFL.txt"],
    [join("licenses", "oracledb", "LICENSE.txt"), "oracledb-LICENSE.txt"],
    [join("licenses", "oracledb", "NOTICE.txt"), "oracledb-NOTICE.txt"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
  ];
  for (const [src, name] of notices) {
    const p = join(ROOT, src);
    if (existsSync(p)) cpSync(p, join(dest, name));
  }
  console.log(`  collected portable/${binName} + license notices`);
  n++;
}

if (n === 0) {
  console.error("No bundles found under src-tauri/target/release/bundle/");
  process.exit(1);
}
console.log(`\nDone: ${n} file(s) in ./releases/`);

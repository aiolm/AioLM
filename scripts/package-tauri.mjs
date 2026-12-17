/* global process, console */
// Packaging entry point for the current host's desktop installers.
//
// Tauri builds both desktop executables with one production configuration.
// Its frontend hook runs once, then the bundle command packages the verified
// outputs without invoking Cargo again. Both commands keep the path remapping
// and pinned AppImage runtime required by distribution builds.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { provisionAppImageRuntime, readVerifiedRuntime, verifyBundledAppImages } from "./appimage-runtime/runtime.mjs";
import { releaseBuildEnv } from "./build-path-remap.mjs";

/**
 * @typedef {{status: number | null, error?: Error, stdout?: string | Buffer, stderr?: string | Buffer}} PackagingResult
 * @typedef {{cwd: string, env: NodeJS.ProcessEnv, stdio: "inherit" | ["inherit", "pipe", "pipe"], encoding?: "utf8", maxBuffer?: number}} PackagingSpawnOptions
 * @typedef {(command: string, args: string[], options: PackagingSpawnOptions) => PackagingResult} PackagingSpawn
 * @typedef {{root: string, platform: string, env: NodeJS.ProcessEnv, provisionRuntime?: typeof provisionAppImageRuntime}} PackagingEnvironmentOptions
 */

/** @param {string} platform */
export function bundleTargets(platform) {
  switch (platform) {
    case "win32": return "nsis,msi";
    case "linux": return "deb,appimage";
    case "darwin": return "app,dmg";
    default: throw new Error(`Desktop packaging is not supported on ${platform}`);
  }
}

/** @param {string} platform */
export function packagingArgs(platform, stage = "build") {
  const targets = bundleTargets(platform);
  const common = ["--config", "src-tauri/tauri-package.conf.json", "--features", "tauri/custom-protocol"];
  // Tauri adds --bins, so aiolm and aiolm-cli share the production context.
  // Keep test-fixtures disabled in Cargo and absent from bundle's feature list:
  // bundle uses this list to exclude binaries with required-features.
  if (stage === "build") return ["build", ...common, "--no-bundle", "--", "--locked", "--no-default-features", "--timings"];
  // Preserve the DMG helper's underlying diagnostics instead of its generic failure.
  if (stage === "bundle") return ["bundle", ...common, "--bundles", targets, ...(platform === "darwin" ? ["-vv"] : [])];
  throw new Error(`Unknown packaging stage: ${stage}`);
}

/**
 * The packaging environment. Linux AppImages embed the pinned, repaired type2
 * runtime (scripts/appimage-runtime) through linuxdeploy-plugin-appimage's
 * LDAI_RUNTIME_FILE; other hosts build no AppImage and are left unchanged.
 * @param {string} platform
 * @param {NodeJS.ProcessEnv} env
 * @param {(env: NodeJS.ProcessEnv) => string} provisionRuntime
 * @returns {NodeJS.ProcessEnv}
 */
export function packagingEnv(platform, env, provisionRuntime) {
  return platform === "linux" ? { ...env, LDAI_RUNTIME_FILE: provisionRuntime(env) } : env;
}

/** @param {PackagingEnvironmentOptions} options */
export function preparePackagingEnv({ root, platform, env, provisionRuntime = provisionAppImageRuntime }) {
  bundleTargets(platform);
  const targetDirectory = resolve(root, env.CARGO_TARGET_DIR ?? ".codex-target");
  return packagingEnv(platform, env, (base) => provisionRuntime({ env: base, cacheRoot: join(targetDirectory, "appimage-runtime") }));
}

// Hosted macOS runners intermittently fail the DMG step with hdiutil "Resource
// busy" (for example "couldn't eject disk2"). The executables are already
// built, so only a bundle stage that reports this error is retried; any other
// failure stops at once. The short bundle stage is captured to find the error
// and echoed afterwards. Tauri recreates bundle/dmg on every run, but
// create-dmg works in bundle/macos: a failed run leaves its rw.<pid>.<name>.dmg
// there, and its final `hdiutil convert` refuses to overwrite an earlier image,
// so those disk images are removed before a retry.
const MACOS_BUNDLE_ATTEMPTS = 3;
const MACOS_BUNDLE_RETRY_DELAY_MS = 15_000;
const MACOS_BUSY = /hdiutil: [^\n]*Resource busy/;
/** @param {number} ms */
const sleepSync = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** @param {string} root @param {string} platform @param {NodeJS.ProcessEnv} env */
function verifyExecutables(root, platform, env) {
  const directory = resolve(root, env.CARGO_TARGET_DIR ?? ".codex-target", "release");
  for (const name of ["aiolm", "aiolm-cli"]) {
    const path = join(directory, name + (platform === "win32" ? ".exe" : ""));
    let metadata;
    try { metadata = statSync(path); } catch { throw new Error(`Production build did not create ${name}: ${path}`); }
    if (!metadata.isFile() || metadata.size === 0) throw new Error(`Production executable is missing or empty: ${path}`);
  }
}

/** @param {{root: string, platform?: string, env?: NodeJS.ProcessEnv, spawn?: PackagingSpawn, provisionRuntime?: typeof provisionAppImageRuntime, readRuntime?: typeof readVerifiedRuntime, verifyImages?: typeof verifyBundledAppImages, cli?: string, sleep?: (ms: number) => void}} options */
export function runPackaging({
  root,
  platform = process.platform,
  env = releaseBuildEnv(),
  spawn = spawnSync,
  provisionRuntime = provisionAppImageRuntime,
  readRuntime = readVerifiedRuntime,
  verifyImages = verifyBundledAppImages,
  cli = fileURLToPath(import.meta.resolve("@tauri-apps/cli/tauri.js")),
  sleep = sleepSync,
}) {
  const prepared = preparePackagingEnv({ root, platform, env, provisionRuntime });
  const targetDirectory = resolve(root, prepared.CARGO_TARGET_DIR ?? ".codex-target");
  const started = Date.now();
  // Invoke the installed CLI through Node so paths with spaces work on every
  // host without shell interpolation or downloading another CLI through npx.
  for (const stage of ["build", "bundle"]) {
    const retried = stage === "bundle" && platform === "darwin";
    const attempts = retried ? MACOS_BUNDLE_ATTEMPTS : 1;
    /** @type {PackagingSpawnOptions} */
    const options = retried
      ? { cwd: root, env: prepared, stdio: ["inherit", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
      : { cwd: root, env: prepared, stdio: "inherit" };
    for (let attempt = 1; ; attempt += 1) {
      const result = spawn(process.execPath, [cli, ...packagingArgs(platform, stage)], options);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      if (retried) {
        process.stdout.write(`${result.stdout ?? ""}`);
        process.stderr.write(`${result.stderr ?? ""}`);
      }
      if (result.error) throw result.error;
      if (result.status === 0) break;
      if (attempt === attempts || !MACOS_BUSY.test(output)) return result.status ?? 1;
      console.error(`macOS bundling hit hdiutil "Resource busy" (attempt ${attempt} of ${attempts}); retrying in ${MACOS_BUNDLE_RETRY_DELAY_MS / 1000}s`);
      const macosBundle = join(targetDirectory, "release", "bundle", "macos");
      for (const name of existsSync(macosBundle) ? readdirSync(macosBundle) : []) {
        if (name.endsWith(".dmg")) rmSync(join(macosBundle, name), { force: true });
      }
      sleep(MACOS_BUNDLE_RETRY_DELAY_MS);
    }
    if (stage === "build") verifyExecutables(root, platform, prepared);
  }
  if (platform === "linux" && prepared.LDAI_RUNTIME_FILE) {
    // Re-read and re-hash after the build: a file swapped between provisioning
    // and bundling must not be accepted just because it was valid earlier.
    verifyImages(
      join(targetDirectory, "release", "bundle", "appimage"),
      readRuntime(prepared.LDAI_RUNTIME_FILE),
      started,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--prepare-runtime") {
    const env = preparePackagingEnv({ root, platform: process.platform, env: releaseBuildEnv() });
    console.log(env.LDAI_RUNTIME_FILE ? `Pinned AppImage runtime ready: ${env.LDAI_RUNTIME_FILE}` : "This platform does not need an AppImage runtime.");
  } else if (args.length === 0) {
    process.exit(runPackaging({ root }));
  } else {
    throw new Error("Usage: node scripts/package-tauri.mjs [--prepare-runtime]");
  }
}

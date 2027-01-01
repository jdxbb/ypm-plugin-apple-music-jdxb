import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withPlaylistTransport } from "./playlist-transport.mjs";

const root = resolve(import.meta.dirname, "..");
const reference = resolve(root, "../资料/参考实现/ypm-plugin-apple-music-main");
const receipt = join(root, "bin", "local-build.json");
const targets = [
  ["amhelper", "darwin", "arm64"],
  ["amhelper-macos-x64", "darwin", "amd64"],
  ["amhelper-linux-x64", "linux", "amd64"],
  ["amhelper.exe", "windows", "amd64"],
  ["amtranslate", "darwin", "arm64"],
  ["amtranslate-macos-x64", "darwin", "x86_64"],
];
const inputs = [
  "../helper/amhelper/go.mod",
  "../helper/amhelper/go.sum",
  "../helper/amhelper/main.go",
  "../helper/amhelper/local_mode.go",
  "../helper/amhelper/aac.go",
  "../helper/amhelper/account.go",
  "../helper/amhelper/alac.go",
  "../helper/amhelper/cover.go",
  "../helper/amhelper/hls.go",
  "../helper/amhelper/loudness.go",
  "../helper/amhelper/mp4.go",
  "../helper/amhelper/queue.go",
  "../helper/amhelper/resume.go",
  "../helper/amhelper/store.go",
  "../helper/amhelper/upload.go",
  "../helper/amhelper/wrapper.go",
  "../helper/amhelper/sidecar.go",
  "../helper/amhelper/sidecar_amdl.go",
  "../helper/amhelper/sidecar_cbcs.go",
  "../helper/amhelper/sidecar_mp4.go",
  "../helper/amhelper/sidecar_proc_unix.go",
  "../helper/amhelper/sidecar_proc_linux.go",
  "../helper/amhelper/sidecar_proc_darwin.go",
  "../helper/amhelper/sidecar_proc_windows.go",
  "../helper/amhelper/login-page.html",
  "../helper/amhelper/internal/fairplay/decrypt.go",
  "../helper/amhelper/internal/fairplay/doc.go",
  "../helper/amhelper/internal/fairplay/rounds.go",
  "../helper/amhelper/internal/fairplay/template.go",
  "../helper/translate.swift",
  "../scripts/build-local.sh",
  "../scripts/build-amdl.sh",
  "patches/amdl-media-user-token.patch",
  "patches/amdl-auth-errors.patch",
  "patches/amdl-auth-errors_test.go",
  "patches/amdl-cooldown_test.go",
  "patches/amdl-media-user-token.go",
  "scripts/release-inputs.mjs",
];
const network = [
  "music.apple.com",
  "amp-api.music.apple.com",
  "play.music.apple.com",
  "play.itunes.apple.com",
  "*.itunes.apple.com",
  "*.mzstatic.com",
  "raw.githubusercontent.com",
  "cdn.jsdelivr.net",
  "fastly.jsdelivr.net",
  "api.amll.dev",
  "music.163.com",
  "interface.music.163.com",
  "interface3.music.163.com",
  "c.y.qq.com",
  "shc.y.qq.com",
  "u.y.qq.com",
  "u6.y.qq.com",
  "krcs.kugou.com",
  "lyrics.kugou.com",
  "api.qishui.com",
  "beta-luna.douyin.com",
  "search.kuwo.cn",
  "kuwo.cn",
  "www.kuwo.cn",
  "pd.musicapp.migu.cn",
  "app.c.nf.migu.cn",
  "c.musicapp.migu.cn",
  "d.musicapp.migu.cn",
  "auth.deezer.com",
  "pipe.deezer.com",
  "api.deezer.com",
  "lrclib.net",
  "edge.microsoft.com",
  "translate.googleapis.com",
  "api.mymemory.translated.net", "api.deepseek.com", "api.openai.com", "generativelanguage.googleapis.com",
  "xfverse.fun"
];

export const RELEASE_VARIANTS = Object.freeze({
  primary: Object.freeze({
    name: "primary",
    repository: "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb",
    suffix: "",
    processPermissions: Object.freeze([
      "bin/amhelper",
      "bin/amhelper-macos-x64",
      "bin/amhelper.exe",
      "bin/amhelper-linux-x64",
      "bin/amtranslate",
      "bin/amtranslate-macos-x64",
      "/bin/chmod",
    ]),
    binTargets: Object.freeze([
      "bin/amhelper",
      "bin/amhelper-macos-x64",
      "bin/amhelper.exe",
      "bin/amhelper-linux-x64",
      "bin/amtranslate",
      "bin/amtranslate-macos-x64",
    ]),
    amdlTargets: Object.freeze([
      "helper/amdl/amdl-darwin-arm64",
      "helper/amdl/amdl-windows-amd64.exe",
    ]),
    pinnedPaths: Object.freeze([
      "bin/amtranslate",
      "bin/amtranslate-macos-x64",
    ]),
    losslessTargets: Object.freeze([
      "darwin/arm64",
      "windows/x64",
      "windows/arm64",
    ]),
    helperTargets: Object.freeze([
      "darwin/arm64",
      "darwin/x64",
      "windows/x64",
      "windows/arm64",
      "linux/x64",
    ]),
    amtranslateTargets: Object.freeze([
      "darwin/arm64",
      "darwin/x64",
    ]),
  }),
  "linux-macintel": Object.freeze({
    name: "linux-macintel",
    repository: "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel",
    suffix: "-linux-macintel",
    processPermissions: Object.freeze([
      "bin/amhelper-macos-x64",
      "bin/amhelper-linux-x64",
      "bin/amtranslate-macos-x64",
      "/bin/chmod",
    ]),
    binTargets: Object.freeze([
      "bin/amhelper-macos-x64",
      "bin/amhelper-linux-x64",
      "bin/amtranslate-macos-x64",
    ]),
    amdlTargets: Object.freeze([
      "helper/amdl/amdl-linux-amd64",
      "helper/amdl/amdl-darwin-amd64",
    ]),
    pinnedPaths: Object.freeze([
      "bin/amtranslate-macos-x64",
    ]),
    losslessTargets: Object.freeze([
      "linux/x64",
      "darwin/x64",
    ]),
    helperTargets: Object.freeze([
      "linux/x64",
      "darwin/x64",
    ]),
    amtranslateTargets: Object.freeze([
      "darwin/x64",
    ]),
  }),
});

export function verifyPermissions(permissions, variant = "primary") {
  const spec = RELEASE_VARIANTS[variant];
  if (!spec) throw Error(`Unknown release variant: ${variant}`);
  if (!isDeepStrictEqual(permissions.process, [...spec.processPermissions]) ||
    !isDeepStrictEqual(Object.keys(permissions).sort(), ["network", "player", "process"]) ||
    !isDeepStrictEqual(permissions.player, ["state"]) ||
    !isDeepStrictEqual(permissions.network, network)) {
    throw Error(`Unexpected release permissions for variant ${variant}`);
  }
}

export function verifyBuild(saved, current) {
  if (!saved?.go?.trim() || !saved?.swift?.trim() ||
    !isDeepStrictEqual(saved.sources, current.sources) ||
    !isDeepStrictEqual(saved.targets, current.targets) ||
    (current.amdl !== undefined && !isDeepStrictEqual(saved.amdl, current.amdl))) {
    throw Error("Local helper sources or artifacts changed. Rebuild before packaging.");
  }
}

export async function digest(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function hashes(base, paths) {
  const result = {};
  for (const path of paths) result[path] = await digest(join(base, path));
  return result;
}

const targetFiles = targets.map(([file]) => "bin/" + file);
const amdlTargets = [
  "helper/amdl/amdl-darwin-arm64",
  "helper/amdl/amdl-windows-amd64.exe",
  "helper/amdl/amdl-linux-amd64",
  "helper/amdl/amdl-darwin-amd64",
];

export async function buildLocal({ helperOnly = false } = {}) {
  const go = execFileSync("go", ["version"], { encoding: "utf8" }).trim();
  let swift = "";
  if (helperOnly) {
    try {
      const prev = JSON.parse(await readFile(receipt, "utf8"));
      if (typeof prev?.swift === "string" && prev.swift.trim()) swift = prev.swift.trim();
    } catch {
      // Fall back to current swiftc version if no prior receipt exists.
    }
  }
  if (!swift) {
    swift = execFileSync("swiftc", ["--version"], { encoding: "utf8" }).trim();
  }
  const sources = await hashes(root, inputs);
  await mkdir(join(root, "bin"), { recursive: true });
  const stage = await mkdtemp(join(root, "bin", ".build-"));
  try {
    await mkdir(join(stage, "bin"));
    for (const [file, os, arch] of targets) {
      const out = join(stage, "bin", file);
      if (file.startsWith("amtranslate")) {
        if (helperOnly) {
          // Preserve baseline-pinned amtranslate* binaries when rebuilding Go amhelper* only.
          const existing = await readFile(join(root, "bin", file));
          await writeFile(out, existing);
        } else {
          execFileSync("swiftc", ["-O", "-parse-as-library", "-target", arch + "-apple-macosx14.0",
            "helper/translate.swift", "-o", out], { cwd: resolve(root, ".."), stdio: "inherit" });
        }
      } else {
        execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w -buildid=", "-o", out, "."],
          {
            cwd: resolve(root, "../helper/amhelper"),
            stdio: "inherit",
            env: { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: "0", GOPROXY: "off" },
          });
      }
    }
    if (!isDeepStrictEqual(sources, await hashes(root, inputs))) throw Error("Build inputs changed during compilation");
    const amdl = await hashes(root, amdlTargets);
    const record = { go, swift, sources, targets: await hashes(stage, targetFiles), amdl };
    await writeFile(join(stage, "receipt.json"), JSON.stringify(record, null, 2));
    for (const file of targetFiles) {
      if (helperOnly && file.startsWith("bin/amtranslate")) continue;
      await rename(join(stage, file), join(root, file));
    }
    await rename(join(stage, "receipt.json"), receipt);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function pickKeys(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj?.[k];
  return out;
}

// The bridge stays pinned to the community snapshot after transport wiring.
// These exact message substitutions are reviewed plugin-side catalog fallback
// wording. Normalizing them keeps --reuse-local strict without rejecting the
// account-region guidance shipped by this version.
function normalizeReviewedMygoPlayback(source) {
  const replacements = [
    ["Apple Music sign-in rejected. Sign in again.", "Apple Music didn't accept the sign-in. Sign in again."],
    ["Unavailable in your account region. Search in that region", "Apple Music's web player could not stream this song"],
    ["Apple Music cannot play this song", "Apple Music won't play this song"],
    ["No AAC version is available for this song.", "Apple Music has no AAC of this song"],
    ["Library track unavailable. Use a local copy.", "Apple Music's web player no longer offers this library track. If you have a local copy, add it to YesPlayMusic as a local file."],
  ];
  for (const [current, baseline] of replacements) {
    source = source.replaceAll(current, baseline);
  }
  return source;
}

export async function releaseInputs(payload, mode, variant = "primary") {
  const spec = RELEASE_VARIANTS[variant];
  if (!spec) throw Error(`Unknown release variant: ${variant}`);
  const unifiedArtifacts = [
    ...spec.binTargets,
    ...spec.amdlTargets,
    "mygo-playback.mjs",
  ];
  const saved = JSON.parse(await readFile(receipt, "utf8"));
  // Verify the full local build receipt against workspace inputs and all 4-platform binaries.
  verifyBuild(saved, {
    sources: await hashes(root, inputs),
    targets: await hashes(root, targetFiles),
    amdl: await hashes(root, amdlTargets),
  });
  // Verify every binary staged into this variant's payload matches the verified receipt.
  if (
    !isDeepStrictEqual(pickKeys(saved.targets, spec.binTargets), await hashes(payload, spec.binTargets)) ||
    !isDeepStrictEqual(pickKeys(saved.amdl, spec.amdlTargets), await hashes(payload, spec.amdlTargets))
  ) {
    throw Error(`Payload binaries do not match local-build.json for variant ${variant}`);
  }
  if (mode === "--baseline-014") {
    const archive = join(root, "dist/jdxb.apple-music-0.1.14.zip");
    const sha256 = await digest(archive);
    if (sha256 !== "399bd43f39af1613c0e66feace896b2f7a578e5c12cb42bdadf9562bfe842efe") throw Error("Invalid baseline");
    // Pin amtranslate* byte-for-byte against the 0.1.14 baseline. The MyGo
    // playback bridge is included from the workspace so reviewed catalog
    // fallback wording can ship with the plugin. Unified Go amhelper* and
    // patched amdl binaries are verified via local-build.json + SHA-256 provenance.
    for (const path of spec.pinnedPaths) {
      const bytes = execFileSync("unzip", ["-p", archive, path], { maxBuffer: 16 * 1024 * 1024 });
      if (!bytes.equals(await readFile(join(payload, path)))) throw Error("Baseline mismatch: " + path);
    }
    return {
      variant,
      repository: spec.repository,
      losslessTargets: [...spec.losslessTargets],
      baseline: sha256,
      local: saved,
      unifiedHelperSources: saved.sources,
      artifacts: await hashes(payload, unifiedArtifacts),
      manifestSha256: await digest(join(payload, "plugin.json")),
    };
  }
  const sums = (await readFile(resolve(root, "../资料/元数据/SHA256SUMS"), "utf8")).split(/\r?\n/);
  const bundleHash = await digest(join(reference, "mygo-playback.mjs"));
  if (!sums.includes(bundleHash + "  资料/参考实现/ypm-plugin-apple-music-main/mygo-playback.mjs")) {
    throw Error("Unverified community snapshot: mygo-playback.mjs");
  }
  const bundle = "mygo-playback.mjs";
  const referenceBundle = await readFile(join(reference, bundle), "utf8");
  const expectedBundles = [referenceBundle, withPlaylistTransport(referenceBundle)];
  const actualBundle = await readFile(join(payload, bundle), "utf8");
  if (!expectedBundles.some((expected) => expected === normalizeReviewedMygoPlayback(actualBundle))) {
    throw Error("Unexpected playback bundle changes");
  }
  return {
    variant,
    repository: spec.repository,
    losslessTargets: [...spec.losslessTargets],
    local: saved,
    platforms: targets,
    community: "52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e",
    mygo: "b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac",
    artifacts: await hashes(payload, unifiedArtifacts),
    bundle: await digest(join(payload, bundle)),
    manifestSha256: await digest(join(payload, "plugin.json")),
  };
}

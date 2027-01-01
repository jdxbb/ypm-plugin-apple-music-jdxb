import {
  RELEASE_VARIANTS,
  digest,
  releaseInputs,
  verifyPermissions,
} from "./release-inputs.mjs";
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const plugin = root;
const dist = join(root, "dist");
const manifest = JSON.parse(
  await readFile(join(plugin, "plugin.json"), "utf8"),
);
const repositoryUrl =
  typeof manifest.repository === "string"
    ? manifest.repository
    : manifest.repository?.url;
if (
  !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
  manifest.id !== "jdxb.apple-music" ||
  manifest.author !== "jdxb" ||
  repositoryUrl !== RELEASE_VARIANTS.primary.repository
) {
  throw new Error(
    "Expected a release version, the jdxb.apple-music plugin identity and its release repository URL.",
  );
}
if (manifest.main !== "index.mjs" || manifest.icon !== "icon.png") {
  throw new Error("Update the release file list to match the plugin manifest.");
}

verifyPermissions(manifest.permissions, "primary");

const args = process.argv.slice(2);
const mode = args[0];
const targetArg = args[1] ?? "--primary";
if (
  args.length < 1 ||
  args.length > 2 ||
  !["--build-local", "--reuse-local", "--baseline-014"].includes(mode) ||
  !["--primary", "--linux-macintel", "--all"].includes(targetArg)
) {
  throw Error(
    "Usage: package-release.mjs <--build-local|--reuse-local|--baseline-014> [--primary|--linux-macintel|--all]",
  );
}
if (mode === "--build-local") {
  execFileSync("bash", [join(root, "../scripts/build-local.sh")], {
    stdio: "inherit",
  });
}

const variantsToBuild =
  targetArg === "--all"
    ? ["primary", "linux-macintel"]
    : [targetArg === "--linux-macintel" ? "linux-macintel" : "primary"];

const commonFiles = [
  "plugin.json",
  "index.mjs",
  "album-dedupe.mjs",
  "account.mjs",
  "apple-api.mjs",
  "activity.mjs",
  "models.mjs",
  "pagination.mjs",
  "playlists.mjs",
  "lyrics-ai.mjs",
  "browse.mjs",
  "radio.mjs",
  "catalog.mjs",
  "favorites.mjs",
  "jp-titles.mjs",
  "library.mjs",
  "lossless-bundle.mjs",
  "lyrics.mjs",
  "lyrics-preference.mjs",
  "lyrics-han.mjs",
  "lyrics-crypto.mjs",
  "lyrics-cache.mjs",
  "lyrics-meta.mjs",
  "lyrics-format.mjs",
  "lyrics-match.mjs",
  "lyrics-providers.mjs",
  "mygo-playback.mjs",
  "net-guard.mjs",
  "diag.mjs",
  "stats.mjs",
  "playback.mjs",
  "alac.mjs",
  "icon.png",
  "locales/zh-CN.json",
  "locales/zh-TW.json",
  "locales/ja.json",
  "locales/ko.json",
  "locales/fr.json",
  "locales/de.json",
  "locales/es.json",
  "locales/ru.json",
  "locales/pt.json",
  "locales/id.json",
  "locales/it.json",
  "locales/tr.json",
  "locales/vi.json",
  "locales/th.json",
  "locales/pl.json",
  "locales/nl.json",
];

async function readHelper(filePath) {
  return readFile(join(plugin, filePath));
}
function assertMachO(filePath, helper, architecture, label) {
  if (
    helper.length < 8 ||
    helper.readUInt32LE(0) !== 0xfeedfacf ||
    helper.readUInt32LE(4) !== architecture
  )
    throw new Error(`Expected ${label} ${filePath}`);
}
function assertPE(filePath, helper, label) {
  const offset = helper.length >= 64 ? helper.readUInt32LE(0x3c) : -1;
  if (
    helper.toString("ascii", 0, 2) !== "MZ" ||
    offset < 0 ||
    offset + 6 > helper.length ||
    helper.readUInt32LE(offset) !== 0x4550 ||
    helper.readUInt16LE(offset + 4) !== 0x8664
  )
    throw new Error(`Expected ${label} ${filePath}`);
}
function assertELF(filePath, helper, label) {
  if (
    helper.length < 20 ||
    helper.readUInt32BE(0) !== 0x7f454c46 ||
    helper[4] !== 2 ||
    helper[5] !== 1 ||
    helper.readUInt16LE(18) !== 0x3e
  )
    throw new Error(`Expected ${label} ${filePath}`);
}

const binaryChecks = {
  "bin/amhelper.exe": (b) => assertPE("bin/amhelper.exe", b, "a Windows x64 helper"),
  "bin/amhelper": (b) => assertMachO("bin/amhelper", b, 0x0100000c, "a macOS arm64 helper"),
  "bin/amhelper-macos-x64": (b) => assertMachO("bin/amhelper-macos-x64", b, 0x01000007, "a macOS Intel helper"),
  "bin/amhelper-linux-x64": (b) => assertELF("bin/amhelper-linux-x64", b, "a Linux x64 helper"),
  "bin/amtranslate": (b) => assertMachO("bin/amtranslate", b, 0x0100000c, "macOS arm64 amtranslate"),
  "bin/amtranslate-macos-x64": (b) => assertMachO("bin/amtranslate-macos-x64", b, 0x01000007, "macOS x64 amtranslate"),
  "helper/amdl/amdl-darwin-arm64": (b) => assertMachO("helper/amdl/amdl-darwin-arm64", b, 0x0100000c, "a macOS arm64 amdl engine"),
  "helper/amdl/amdl-windows-amd64.exe": (b) => assertPE("helper/amdl/amdl-windows-amd64.exe", b, "a Windows x64 amdl engine"),
  "helper/amdl/amdl-linux-amd64": (b) => assertELF("helper/amdl/amdl-linux-amd64", b, "a Linux x64 amdl engine"),
  "helper/amdl/amdl-darwin-amd64": (b) => assertMachO("helper/amdl/amdl-darwin-amd64", b, 0x01000007, "a macOS Intel amdl engine"),
};

function patchLosslessBundleModule(source, spec) {
  const other = RELEASE_VARIANTS[spec.name === "primary" ? "linux-macintel" : "primary"];
  const startTag = "// BUNDLE_CONFIG_START";
  const endTag = "// BUNDLE_CONFIG_END";
  const startIdx = source.indexOf(startTag);
  const endIdx = source.indexOf(endTag);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error("lossless-bundle.mjs is missing BUNDLE_CONFIG markers");
  }
  const block = [
    startTag,
    "export const BUNDLE_CONFIG = Object.freeze({",
    `  variant: ${JSON.stringify(spec.name)},`,
    `  repository: ${JSON.stringify(spec.repository)},`,
    `  otherRepository: ${JSON.stringify(other.repository)},`,
    `  otherTargets: Object.freeze(${JSON.stringify(other.losslessTargets)}),`,
    `  helperTargets: Object.freeze(${JSON.stringify([...spec.helperTargets])}),`,
    `  amdlTargets: Object.freeze(${JSON.stringify([...spec.losslessTargets])}),`,
    `  amtranslateTargets: Object.freeze(${JSON.stringify([...spec.amtranslateTargets])}),`,
    "});",
    endTag,
  ].join("\n");
  return source.slice(0, startIdx) + block + source.slice(endIdx + endTag.length);
}

await mkdir(dist, { recursive: true });

for (const variant of variantsToBuild) {
  const spec = RELEASE_VARIANTS[variant];
  const helpers = [...spec.binTargets, ...spec.amdlTargets];
  for (const h of helpers) {
    const check = binaryChecks[h];
    if (!check) throw new Error(`Missing binary format assertion for ${h}`);
    check(await readHelper(h));
  }
  const files = [...commonFiles, ...helpers];
  const name = `${manifest.id}-${manifest.version}${spec.suffix}.zip`;
  const work = await mkdtemp(join(dist, `.package-${variant}-`));
  try {
    const payload = join(work, "payload");
    for (const file of files) {
      const target = join(payload, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(plugin, file), target);
    }
    for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      await copyFile(join(root, file), join(payload, file));
    }

    const expectedManifest =
      variant === "primary"
        ? manifest
        : {
            ...manifest,
            repository: spec.repository,
            permissions: {
              ...manifest.permissions,
              process: [...spec.processPermissions],
            },
          };

    if (variant !== "primary") {
      verifyPermissions(expectedManifest.permissions, variant);
      await writeFile(
        join(payload, "plugin.json"),
        JSON.stringify(expectedManifest, null, 2) + "\n",
      );
      const bundleSrc = await readFile(join(plugin, "lossless-bundle.mjs"), "utf8");
      await writeFile(
        join(payload, "lossless-bundle.mjs"),
        patchLosslessBundleModule(bundleSrc, spec),
      );
    }

    if (
      JSON.stringify(
        JSON.parse(await readFile(join(payload, "plugin.json"), "utf8")),
      ) !== JSON.stringify(expectedManifest)
    ) {
      throw Error(`Manifest mismatch while packaging variant ${variant}`);
    }

    const provenance = await releaseInputs(payload, mode, variant);
    const archive = join(work, name);
    const entries = [...files, "LICENSE", "THIRD_PARTY_NOTICES.md"].sort();
    let expanded = 0;
    for (const file of entries) {
      const path = join(payload, file);
      expanded += (await stat(path)).size;
      await chmod(
        path,
        helpers.includes(file) && !file.endsWith(".exe") ? 0o755 : 0o644,
      );
      await utimes(path, 946684800, 946684800);
    }
    if (expanded > 200 * 1024 ** 2 || entries.length > 5000)
      throw Error(`YPM unpack limit exceeded for ${variant}`);
    execFileSync("zip", ["-q", "-X", archive, ...entries], {
      env: { ...process.env, TZ: "UTC", ZIPOPT: "" },
      cwd: payload,
      stdio: "inherit",
    });
    execFileSync("unzip", ["-tq", archive], { stdio: "inherit" });
    const zipBytes = (await stat(archive)).size;
    if (zipBytes > 50 * 1024 ** 2)
      throw Error(`YPM ZIP too large for ${variant}: ${zipBytes}`);
    const zipSha = await digest(archive);
    const report = name + ".build.json";
    await writeFile(
      join(work, report),
      JSON.stringify(
        {
          mode,
          version: manifest.version,
          ...provenance,
          sha256: zipSha,
        },
        null,
        2,
      ),
    );
    await rename(join(work, report), join(dist, report));
    await rename(archive, join(dist, name));
    console.log(
      `dist/${name} (${zipBytes} B / ${(zipBytes / 1024 ** 2).toFixed(2)} MiB, expanded ${(expanded / 1024 ** 2).toFixed(2)} MiB, ${entries.length} files, sha256=${zipSha})`,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

import { digest, releaseInputs, verifyPermissions } from "./release-inputs.mjs";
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
  manifest.id !== "jdxb.apple-music" || manifest.author !== "jdxb" ||
  repositoryUrl !== "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb"
) {
  throw new Error(
    "Expected a release version, the jdxb.apple-music plugin identity and its release repository URL.",
  );
}
if (manifest.main !== "index.mjs" || manifest.icon !== "icon.png") {
  throw new Error("Update the release file list to match the plugin manifest.");
}

verifyPermissions(manifest.permissions);
const mode = process.argv[2];
if (process.argv.length !== 3 || !["--build-local","--reuse-local","--baseline-014"].includes(mode)) {
  throw Error("Choose --build-local or --reuse-local with a matching local-build.json");
}
if (mode === "--build-local") execFileSync("bash",[join(root,"../scripts/build-local.sh")],{stdio:"inherit"});

const helpers = [
  "bin/amhelper",
  "bin/amhelper-macos-x64",
  "bin/amhelper.exe",
  "bin/amhelper-linux-x64",
];
helpers.push(...helpers.map(path => path.replace("amhelper", "amlocal")));
helpers.push("bin/amtranslate", "bin/amtranslate-macos-x64", "bin/amserver");
// 0.1.18:amdl 后端二进制随包分发(darwin-arm64);自动获得可执行位
helpers.push("helper/amdl/amdl-darwin-arm64");
const files = [
  "plugin.json",
  "index.mjs",
  "account.mjs",
  "apple-api.mjs",
  "activity.mjs",
  "models.mjs",
  "pagination.mjs",
  "playlists.mjs",
  "lyrics-ai.mjs",
  "browse.mjs",
  "catalog.mjs",
  "favorites.mjs",
  "jp-titles.mjs",
  "library.mjs",
  "lyrics.mjs",
  "lyrics-han.mjs",
  "lyrics-crypto.mjs",
  "lyrics-cache.mjs",
  "lyrics-meta.mjs",
  "lyrics-format.mjs",
  "lyrics-match.mjs",
  "lyrics-providers.mjs",
  "mygo-playback.mjs",
  "net-guard.mjs",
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
  "helper/server/server.js",
  "helper/server/mp4.js",
  "helper/server/cbcs-decrypt.js",
  "helper/server/stream-amdl.js",
  "helper/server/amdl-manager.js",
  "helper/server/login-page.html",
  "helper/server/config.example.json",
  ...helpers,
];
const name = `${manifest.id}-${manifest.version}.zip`;
async function readHelper(name) {
  return readFile(join(plugin, name));
}
function assertMachO(name, helper, architecture, label) {
  if (
    helper.length < 8 ||
    helper.readUInt32LE(0) !== 0xfeedfacf ||
    helper.readUInt32LE(4) !== architecture
  )
    throw new Error(`Expected ${label} ${name}`);
}
function assertPE(name, helper, label) {
  const offset = helper.length >= 64 ? helper.readUInt32LE(0x3c) : -1;
  if (
    helper.toString("ascii", 0, 2) !== "MZ" ||
    offset < 0 ||
    offset + 6 > helper.length ||
    helper.readUInt32LE(offset) !== 0x4550 ||
    helper.readUInt16LE(offset + 4) !== 0x8664
  )
    throw new Error(`Expected ${label} ${name}`);
}
function assertELF(name, helper, label) {
  if (
    helper.length < 20 ||
    helper.readUInt32BE(0) !== 0x7f454c46 ||
    helper[4] !== 2 ||
    helper[5] !== 1 ||
    helper.readUInt16LE(18) !== 0x3e
  )
    throw new Error(`Expected ${label} ${name}`);
}
assertPE(
  "bin/amhelper.exe",
  await readHelper("bin/amhelper.exe"),
  "a Windows x64 helper",
);
assertMachO(
  "bin/amhelper",
  await readHelper("bin/amhelper"),
  0x0100000c,
  "a macOS arm64 helper",
);
assertMachO(
  "bin/amhelper-macos-x64",
  await readHelper("bin/amhelper-macos-x64"),
  0x01000007,
  "a macOS Intel helper",
);
assertELF(
  "bin/amhelper-linux-x64",
  await readHelper("bin/amhelper-linux-x64"),
  "a Linux x64 helper",
);
assertMachO("amlocal", await readHelper("bin/amlocal"), 0x0100000c, "macOS arm64");
assertMachO("amlocal-macos-x64", await readHelper("bin/amlocal-macos-x64"), 0x01000007, "macOS x64");
assertPE("amlocal.exe", await readHelper("bin/amlocal.exe"), "Windows x64");
assertELF("amlocal-linux-x64", await readHelper("bin/amlocal-linux-x64"), "Linux x64");
assertMachO("amtranslate", await readHelper("bin/amtranslate"), 0x0100000c, "macOS arm64");
assertMachO("amtranslate-macos-x64", await readHelper("bin/amtranslate-macos-x64"), 0x01000007, "macOS x64");
await mkdir(dist, { recursive: true });
const work = await mkdtemp(join(dist, ".package-"));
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
  if (JSON.stringify(JSON.parse(await readFile(join(payload,"plugin.json"),"utf8"))) !== JSON.stringify(manifest)) {
    throw Error("Manifest changed while packaging");
  }
  const provenance = await releaseInputs(payload,mode);
  const archive = join(work, name);
  const entries = [...files, "LICENSE", "THIRD_PARTY_NOTICES.md"].sort();
  let expanded = 0;
  for (const file of entries) {
    const path = join(payload, file);
    expanded += (await stat(path)).size;
    await chmod(path, helpers.includes(file) && !file.endsWith(".exe") ? 0o755 : 0o644);
    await utimes(path, 946684800, 946684800);
  }
  if (expanded > 200 * 1024 ** 2 || entries.length > 5000) throw Error("YPM unpack limit exceeded");
  execFileSync("zip", ["-q", "-X", archive, ...entries], {
    env: { ...process.env, TZ: "UTC", ZIPOPT: "" },
    cwd: payload,
    stdio: "inherit",
  });
  execFileSync("unzip", ["-tq", archive], { stdio: "inherit" });
  if ((await stat(archive)).size > 50 * 1024 ** 2) throw Error("YPM ZIP too large");
  const report = name + ".build.json";
  await writeFile(join(work,report),JSON.stringify({mode, version:manifest.version, ...provenance,
    sha256:await digest(archive)},null,2));
  await rename(join(work,report),join(dist,report));
  await rename(archive, join(dist, name));
  console.log(`dist/${name}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

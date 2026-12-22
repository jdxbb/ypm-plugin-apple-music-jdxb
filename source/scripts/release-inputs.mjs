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
  ["amlocal", "darwin", "arm64"],
  ["amlocal-macos-x64", "darwin", "amd64"],
  ["amlocal-linux-x64", "linux", "amd64"],
  ["amlocal.exe", "windows", "amd64"],
  ["amtranslate", "darwin", "arm64"],
  ["amtranslate-macos-x64", "darwin", "x86_64"],
];
const inputs = ["../helper/local.go", "../helper/translate.swift", "../scripts/build-local.sh", "scripts/release-inputs.mjs"];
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
  "api.mymemory.translated.net", "api.deepseek.com", "api.openai.com", "api.siliconflow.cn",
  "xfverse.fun"
];

export function verifyPermissions(permissions) {
  const programs = ["bin/amhelper","bin/amhelper-macos-x64","bin/amhelper.exe","bin/amhelper-linux-x64"];
  if (!isDeepStrictEqual(permissions.process, [...programs, ...programs.map(p => p.replace("amhelper","amlocal")),
      "bin/amtranslate", "bin/amtranslate-macos-x64", "bin/amserver", "/bin/chmod"]) ||
      !isDeepStrictEqual(Object.keys(permissions).sort(), ["network","player","process"]) ||
      !isDeepStrictEqual(permissions.player, ["state"]) || !isDeepStrictEqual(permissions.network, network)) throw Error("Unexpected release permissions");
}

export function verifyBuild(saved, current) {
  if (!saved?.go?.trim() || !saved?.swift?.trim() ||
      !isDeepStrictEqual(saved.sources, current.sources) ||
      !isDeepStrictEqual(saved.targets, current.targets)) {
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

export async function buildLocal() {
  const go = execFileSync("go", ["version"], {encoding:"utf8"}).trim();
  const swift = execFileSync("swiftc", ["--version"], {encoding:"utf8"}).trim();
  const sources = await hashes(root, inputs);
  await mkdir(join(root, "bin"), {recursive:true});
  const stage = await mkdtemp(join(root, "bin", ".build-"));
  try {
    await mkdir(join(stage, "bin"));
    for (const [file, os, arch] of targets) {
      const out = join(stage, "bin", file);
      if (file.startsWith("amtranslate")) {
        execFileSync("swiftc", ["-O","-parse-as-library","-target",arch+"-apple-macosx14.0",
          "helper/translate.swift","-o",out], {cwd:resolve(root,".."),stdio:"inherit"});
      } else {
        execFileSync("go", ["build","-trimpath","-ldflags=-s -w -buildid=","-o",out,"helper/local.go"],
          {cwd:resolve(root,".."),stdio:"inherit",env:{...process.env,GOOS:os,GOARCH:arch,CGO_ENABLED:"0"}});
      }
    }
    if (!isDeepStrictEqual(sources, await hashes(root, inputs))) throw Error("Build inputs changed during compilation");
    const record = {go, swift, sources, targets:await hashes(stage,targetFiles)};
    await writeFile(join(stage,"receipt.json"), JSON.stringify(record,null,2));
    for (const file of targetFiles) await rename(join(stage,file),join(root,file));
    await rename(join(stage,"receipt.json"),receipt);
  } finally {
    await rm(stage,{recursive:true,force:true});
  }
}

export async function releaseInputs(payload,mode) {
  if (mode === "--baseline-014") {
    const archive = join(root,"dist/jdxb.apple-music-0.1.14.zip");
    const sha256 = await digest(archive);
    if (sha256 !== "399bd43f39af1613c0e66feace896b2f7a578e5c12cb42bdadf9562bfe842efe") throw Error("Invalid baseline");
    const paths = [...targetFiles,"bin/amhelper","bin/amhelper.exe","bin/amhelper-linux-x64","bin/amhelper-macos-x64","mygo-playback.mjs"];
    for (const path of paths) {
      const bytes = execFileSync("unzip",["-p",archive,path],{maxBuffer:16*1024*1024});
      if (!bytes.equals(await readFile(join(payload,path)))) throw Error("Baseline mismatch: " + path);
    }
    return {baseline:sha256,artifacts:await hashes(payload,paths),manifestSha256:await digest(join(payload,"plugin.json"))};
  }
  const saved = JSON.parse(await readFile(receipt,"utf8"));
  verifyBuild(saved, {sources:await hashes(root,inputs),targets:await hashes(payload,targetFiles)});
  const upstream = ["bin/amhelper","bin/amhelper.exe","bin/amhelper-linux-x64","bin/amhelper-macos-x64"];
  const sums = (await readFile(resolve(root,"../资料/元数据/SHA256SUMS"),"utf8")).split(/\r?\n/);
  const baseline = await hashes(reference,upstream);
  for (const [path, hash] of Object.entries({...baseline, "mygo-playback.mjs":await digest(join(reference,"mygo-playback.mjs"))})) {
    if (!sums.includes(hash + "  资料/参考实现/ypm-plugin-apple-music-main/" + path)) {
      throw Error("Unverified community snapshot: " + path);
    }
  }
  if (!isDeepStrictEqual(baseline,await hashes(payload,upstream))) throw Error("Playback helper differs from pinned community snapshot");
  const bundle = "mygo-playback.mjs";
  if (withPlaylistTransport(await readFile(join(reference,bundle),"utf8")) !== await readFile(join(payload,bundle),"utf8")) {
    throw Error("Unexpected playback bundle changes");
  }
  return {local:saved, platforms:targets, community:"52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e",
    mygo:"b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac", playback:baseline,
    bundle:await digest(join(payload,bundle)), manifestSha256:await digest(join(payload,"plugin.json"))};
}

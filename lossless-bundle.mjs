// Bundled platform capabilities for this release package.
// Primary repo (ypm-plugin-apple-music-jdxb): macOS Apple Silicon + Windows x64/ARM64 lossless.
// Linux & macOS Intel repo (ypm-plugin-apple-music-jdxb-linux-macintel) replaces
// the BUNDLE_CONFIG block below at package time without duplicating logic.
// BUNDLE_CONFIG_START
export const BUNDLE_CONFIG = Object.freeze({
  variant: "primary",
  repository: "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb",
  helperTargets: Object.freeze(["darwin/arm64", "darwin/x64", "windows/x64", "windows/arm64", "linux/x64"]),
  amdlTargets: Object.freeze(["darwin/arm64", "windows/x64", "windows/arm64"]),
  amtranslateTargets: Object.freeze(["darwin/arm64", "darwin/x64"]),
});
// BUNDLE_CONFIG_END

export const BUNDLE_VARIANT = BUNDLE_CONFIG.variant;
export const BUNDLED_HELPER_TARGETS = BUNDLE_CONFIG.helperTargets;
export const BUNDLED_AMDL_TARGETS = BUNDLE_CONFIG.amdlTargets;
export const BUNDLED_AMTRANSLATE_TARGETS = BUNDLE_CONFIG.amtranslateTargets;

export function normalizePlatformArch(arch) {
  return arch === "amd64" || arch === "x64" || arch === "x86_64"
    ? "x64"
    : String(arch ?? "");
}

function matchesBundleTargets(platform, arch, targets) {
  if (typeof platform !== "string" || !platform || !Array.isArray(targets)) {
    return false;
  }
  return targets.includes(`${platform}/${normalizePlatformArch(arch)}`);
}

export function isLosslessPlatformBundled(
  platform,
  arch,
  targets = BUNDLED_AMDL_TARGETS,
) {
  return matchesBundleTargets(platform, arch, targets);
}

export function isHelperPlatformBundled(
  platform,
  arch,
  targets = BUNDLED_HELPER_TARGETS,
) {
  return matchesBundleTargets(platform, arch, targets);
}

export function isTranslatePlatformBundled(
  platform,
  arch,
  targets = BUNDLED_AMTRANSLATE_TARGETS,
) {
  return matchesBundleTargets(platform, arch, targets);
}

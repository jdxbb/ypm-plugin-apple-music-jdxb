// Bundled platform capabilities for this release package.
// Primary repo (ypm-plugin-apple-music-jdxb): macOS Apple Silicon + Windows x64/ARM64 lossless.
// Linux & macOS Intel repo (ypm-plugin-apple-music-jdxb-linux-macintel) replaces
// the BUNDLE_CONFIG block below at package time without duplicating logic.
// BUNDLE_CONFIG_START
export const BUNDLE_CONFIG = Object.freeze({
  variant: "primary",
  repository: "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb",
  otherRepository: "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel",
  otherTargets: Object.freeze(["linux/x64", "darwin/x64"]),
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

// Both packages share the plugin ID. Acknowledgement belongs to this installation,
// independent of the signed-in account, language, version and heartbeat.
const noticeKey = "platformNoticeDismissed";
let noticeHost;

export async function notifyPlatformOnce() {
  const h = globalThis.host;
  if (!h?.platform || !h.arch || !h.ui?.dialog || noticeHost === h || isLosslessPlatformBundled(h.platform, h.arch)) return;
  noticeHost = h; // Suppress concurrent calls while the dialog is open.
  const canSwitch = matchesBundleTargets(h.platform, h.arch, BUNDLE_CONFIG.otherTargets);
  let confirmed;
  try {
    if (h.storage.get(noticeKey)) return;
    const title = h.t("Platform compatibility");
    confirmed = await h.ui.dialog(canSwitch ? {
      title,
      message: [
        BUNDLE_VARIANT === "primary"
          ? h.t("On this system, this package only supports AAC for online playback. The Linux x64 / Intel Mac version supports online lossless audio and automatic updates.")
          : h.t("You installed the Linux x64 / Intel Mac package. For Apple Silicon Macs and Windows (x64 or ARM64), use the main repository instead."),
        h.t("Go to Settings → Plugins → Install Plugin → Install from Link. Paste the link below and confirm replacement.") + "\n" + BUNDLE_CONFIG.otherRepository,
        h.t("Switching repositories resets your plugin settings and signs you out. After installation, enable “Run local programs” and sign in again."),
      ].join("\n\n"),
      confirmText: h.t("Open GitHub page"),
      cancelText: h.t("Not now"),
    } : {
      title,
      message: h.t("This plugin does not yet support your operating system or CPU architecture. Some features may be unavailable or cause unexpected errors.") + "\n\n" + h.platform + " / " + normalizePlatformArch(h.arch),
      confirmText: h.t("OK"),
    });
  } catch {
    // A rejected request (e.g. a full host queue) was never shown.
    if (noticeHost === h) noticeHost = undefined;
    return;
  }
  try { h.storage.set(noticeKey, true); } catch { /* Keep the in-memory acknowledgement. */ }
  if (confirmed === true && canSwitch) {
    try { h.openURL(BUNDLE_CONFIG.otherRepository); } catch { /* The dialog also shows the link. */ }
  }
}

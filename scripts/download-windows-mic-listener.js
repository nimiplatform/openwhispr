#!/usr/bin/env node
/**
 * Downloads prebuilt Windows mic listener binary from GitHub releases.
 * Used for microphone activity detection on Windows.
 *
 * Usage:
 *   node scripts/download-windows-mic-listener.js [--force]
 *
 * Options:
 *   --force    Re-download even if binary already exists
 *
 * The release tag is pinned to MIC_LISTENER_VERSION in the C source (override
 * with the WINDOWS_MIC_LISTENER_VERSION env var). In CI a failed download
 * fails the job; locally it falls back to polling mode.
 */

const fs = require("fs");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const path = require("path");
const {
  downloadFile,
  extractZip,
  setExecutable,
} = require("./lib/download-utils");

const REPO = "OpenWhispr/openwhispr";
const TAG_PREFIX = "windows-mic-listener-v";
const ZIP_NAME = "windows-mic-listener-win32-x64.zip";
const BINARY_NAME = "windows-mic-listener.exe";
const ROOT_DIR = path.join(__dirname, "..");
const SOURCE_FILE = path.join(ROOT_DIR, "resources", "windows-mic-listener.c");
const OBJECT_DIR = path.join(ROOT_DIR, ".nimi", "local", "windows-mic-listener");
const PINNED_V1_1_0_SHA256 = "120395242bb2bb5956903e30b5344716656fc748c161063222de0a39d91d158d";

// Full tag override via environment variable (e.g. windows-mic-listener-v1.1.0)
const VERSION_OVERRIDE = process.env.WINDOWS_MIC_LISTENER_VERSION || null;

const BIN_DIR = path.join(ROOT_DIR, "resources", "bin");

function quote(value) {
  if (/["\r\n%]/.test(value)) throw new Error("Unsupported compiler path");
  return '"' + value + '"';
}

function tryCompileLocally(outputPath) {
  if (!fs.existsSync(SOURCE_FILE)) return false;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.mkdirSync(OBJECT_DIR, { recursive: true });
  const clCommand =
    "cl /O2 /utf-8 /nologo " +
    quote(SOURCE_FILE) +
    " /Fo:" +
    quote(path.join(OBJECT_DIR, "windows-mic-listener.obj")) +
    " /Fe:" +
    quote(outputPath) +
    " ole32.lib oleaut32.lib user32.lib";
  const candidates = [{ command: "cmd.exe", args: ["/d", "/s", "/c", clCommand] }];
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe"
  );
  if (fs.existsSync(vswhere)) {
    const discovery = spawnSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf8", windowsHide: true }
    );
    const installation = discovery.status === 0 ? discovery.stdout.trim() : "";
    const devcmd = installation && path.join(installation, "Common7", "Tools", "VsDevCmd.bat");
    if (devcmd && fs.existsSync(devcmd)) {
      candidates.unshift({
        command: "cmd.exe",
        args: [
          "/d",
          "/s",
          "/c",
          "call " + quote(devcmd) + " -arch=x64 -host_arch=x64 && " + clCommand,
        ],
      });
    }
  }
  for (const command of ["gcc", "clang"]) {
    candidates.push({
      command,
      args: ["-O2", SOURCE_FILE, "-o", outputPath, "-lole32", "-loleaut32", "-luser32"],
    });
  }
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, candidate.args, {
      cwd: ROOT_DIR,
      windowsHide: true,
      windowsVerbatimArguments: candidate.command === "cmd.exe",
      stdio: "inherit",
    });
    if (result.status === 0 && fs.existsSync(outputPath)) {
      setExecutable(outputPath);
      const stats = fs.statSync(outputPath);
      console.log(
        `\n[windows-mic-listener] Built from local source (${Math.round(stats.size / 1024)}KB)`
      );
      return true;
    }
  }
  return false;
}

// The C source's MIC_LISTENER_VERSION is the single source of truth for which
// release tag matches this checkout, so a build can never silently pick up a
// binary published from older source (the publisher workflow tags from the
// same constant).
function readPinnedTag() {
  const source = fs.readFileSync(SOURCE_FILE, "utf8");
  const match = source.match(/MIC_LISTENER_VERSION "([0-9.]+)"/);
  if (!match) {
    throw new Error(`MIC_LISTENER_VERSION not found in ${SOURCE_FILE}`);
  }
  return `${TAG_PREFIX}${match[1]}`;
}

// CI must never fall back to polling silently — a missing pinned release means
// the publisher workflow has not finished (or failed) and the job should retry
// instead of baking a stale or absent binary into the build cache.
function failDownload(message) {
  console.error(`[windows-mic-listener] ${message}`);
  if (process.env.CI) {
    process.exitCode = 1;
    return;
  }
  console.log("[windows-mic-listener] Mic detection will use fallback mode (polling)");
  console.log(
    "[windows-mic-listener] To compile locally, install Visual Studio Build Tools or MinGW-w64"
  );
}

async function main() {
  // Only needed on Windows
  if (process.platform !== "win32") {
    console.log("[windows-mic-listener] Skipping download (not Windows)");
    return;
  }

  const forceDownload = process.argv.includes("--force");
  const outputPath = path.join(BIN_DIR, BINARY_NAME);

  // Check if already exists
  if (fs.existsSync(outputPath) && !forceDownload) {
    console.log("[windows-mic-listener] Already exists (use --force to re-download)");
    console.log(`  ${outputPath}`);
    return;
  }

  // Prefer compiling directly from the repository's audited C source when a
  // local compiler is available so builds do not depend on mutable upstream tags.
  if (!VERSION_OVERRIDE && tryCompileLocally(outputPath)) {
    return;
  }

  const tagToFind = VERSION_OVERRIDE || readPinnedTag();
  console.log(`\n[windows-mic-listener] Using pinned version: ${tagToFind}`);
  if (!/^windows-mic-listener-v\d+\.\d+\.\d+$/.test(tagToFind)) {
    throw new Error("Invalid Windows mic listener release tag");
  }
  const archiveUrl = `https://github.com/${REPO}/releases/download/${tagToFind}/${ZIP_NAME}`;
  console.log(`\nDownloading Windows mic listener (${tagToFind})...\n`);

  // Ensure bin directory exists
  fs.mkdirSync(BIN_DIR, { recursive: true });

  const zipPath = path.join(BIN_DIR, ZIP_NAME);
  console.log(`  Downloading from: ${archiveUrl}`);

  try {
    await downloadFile(archiveUrl, zipPath);
    if (tagToFind === "windows-mic-listener-v1.1.0") {
      const actual = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
      if (actual !== PINNED_V1_1_0_SHA256) {
        throw new Error("Pinned Windows mic listener archive checksum mismatch");
      }
    }

    // Extract zip
    const extractDir = path.join(BIN_DIR, "temp-windows-mic-listener");
    fs.mkdirSync(extractDir, { recursive: true });

    console.log("  Extracting...");
    await extractZip(zipPath, extractDir);

    // Find and copy the binary
    const binaryPath = path.join(extractDir, BINARY_NAME);
    if (fs.existsSync(binaryPath)) {
      fs.copyFileSync(binaryPath, outputPath);
      setExecutable(outputPath);
      console.log(`  Extracted to: ${BINARY_NAME}`);
    } else {
      throw new Error(`Binary not found in archive: ${BINARY_NAME}`);
    }

    // Cleanup
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }

    const stats = fs.statSync(outputPath);
    console.log(
      `\n[windows-mic-listener] Successfully downloaded ${tagToFind} (${Math.round(stats.size / 1024)}KB)`
    );
  } catch (error) {
    // Cleanup on failure
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }

    failDownload(`Download failed: ${error.message}`);
  }
}

main().catch((error) => {
  failDownload(`Unexpected error: ${error.message}`);
});

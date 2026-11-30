import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";
import { VIDEO_PATH } from "./env";

const SECONDS = 36;

/** `ffmpeg` on PATH, else the one Playwright downloads next to Chromium (used for its video recording). */
function findFfmpeg(): string {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return "ffmpeg";
  } catch {
    // Not installed: fall back to Playwright's copy.
  }
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "darwin"
      ? join(homedir(), "Library/Caches/ms-playwright")
      : process.platform === "win32"
        ? join(process.env.LOCALAPPDATA ?? homedir(), "ms-playwright")
        : join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ms-playwright"));
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("ffmpeg-")).sort().reverse() : [];
  for (const d of dirs) {
    const bin = readdirSync(join(cache, d)).find((f) => f.startsWith("ffmpeg-"));
    if (bin) return join(cache, d, bin);
  }
  throw new Error("e2e needs ffmpeg: install it, or run `npx playwright install chromium` (which also downloads Playwright's ffmpeg).");
}

/**
 * Makes a tiny 36-second WebM (64x48, one frame a second) for the upload tests: the upload page reads the
 * duration in the browser and only accepts 30–120 s. JPEG frames come from a Chromium screenshot because
 * Playwright's ffmpeg build only decodes MJPEG.
 */
async function makeVideo(out: string) {
  const ffmpeg = findFfmpeg();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 64, height: 48 } });
    await page.setContent("<body style='margin:0;background:#5a8f7b'></body>");
    const jpeg = await page.screenshot({ type: "jpeg" });
    mkdirSync(dirname(out), { recursive: true });
    const frames = `${out}.mjpeg`;
    writeFileSync(frames, Buffer.concat(Array.from({ length: SECONDS }, () => jpeg)));
    // No -c:v: the WebM muxer picks whichever VP8/VP9 encoder this ffmpeg build has.
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", "1", "-i", frames, "-b:v", "20k", "-f", "webm", out], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    rmSync(frames);
  } finally {
    await browser.close();
  }
}

export default async function globalSetup() {
  if (!existsSync(VIDEO_PATH)) await makeVideo(VIDEO_PATH);
}

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";
import { API_LOG_PATH, HUGE_VIDEO_BYTES, HUGE_VIDEO_PATH, LONG_VIDEO_PATH, SHORT_VIDEO_PATH, VIDEO_PATH } from "./env";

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
 * Makes a tiny WebM (64x48, one frame a second) of the given length for the upload tests: the upload page reads
 * the duration in the browser and only accepts 30–120 s. JPEG frames come from a Chromium screenshot because
 * Playwright's ffmpeg build only decodes MJPEG.
 */
async function makeVideo(out: string, seconds: number) {
  const ffmpeg = findFfmpeg();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 64, height: 48 } });
    await page.setContent("<body style='margin:0;background:#5a8f7b'></body>");
    const jpeg = await page.screenshot({ type: "jpeg" });
    mkdirSync(dirname(out), { recursive: true });
    const frames = `${out}.mjpeg`;
    writeFileSync(frames, Buffer.concat(Array.from({ length: seconds }, () => jpeg)));
    // No -c:v: the WebM muxer picks whichever VP8/VP9 encoder this ffmpeg build has.
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", "1", "-i", frames, "-b:v", "20k", "-f", "webm", out], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    rmSync(frames);
  } finally {
    await browser.close();
  }
}

/**
 * A sparse file of `bytes` (takes no disk space): the upload page rejects anything over 1.5 GB from the file's size
 * before it reads any of it.
 */
function makeSparse(out: string, bytes: number) {
  if (existsSync(out) && statSync(out).size === bytes) return;
  mkdirSync(dirname(out), { recursive: true });
  const fd = openSync(out, "w");
  try {
    ftruncateSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

export default async function globalSetup() {
  const clips: [string, number][] = [
    [VIDEO_PATH, 36],
    [SHORT_VIDEO_PATH, 10],
    [LONG_VIDEO_PATH, 130],
  ];
  for (const [path, seconds] of clips) if (!existsSync(path)) await makeVideo(path, seconds);
  makeSparse(HUGE_VIDEO_PATH, HUGE_VIDEO_BYTES);
  // The test server appends to this; each run starts from an empty file (a reused server keeps appending to it).
  writeFileSync(API_LOG_PATH, "");
}

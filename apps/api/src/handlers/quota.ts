import { AppError } from "@roomfit/adapters";
import type { Deps } from "../deps.js";

/** Today's paid-scan caps for this user: the admin allowance or the per-user limit, and the global cap. */
export const scanQuota = (config: Deps["config"], isAdmin: boolean) => ({
  user: isAdmin ? config.limits.adminDailyScans : config.limits.userDailyScans,
  global: config.limits.globalDailyScans,
});

/** The limit refusal, shared by scan start and the upload reservation (POST /rooms checks it before the upload). */
export const scanQuotaError = (config: Deps["config"], kind: "quota_user" | "quota_global", isAdmin: boolean) =>
  kind === "quota_user"
    ? new AppError(429, "scan_quota", `You've used today's ${scanQuota(config, isAdmin).user} scans. Try again tomorrow (UTC).`)
    : new AppError(429, "global_scan_quota", "Roomfit has reached today's scan limit. Try again tomorrow (UTC).");

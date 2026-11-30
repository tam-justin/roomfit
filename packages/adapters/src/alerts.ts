import type { Logger } from "./log.js";

/** Operator alerts (terminal scan failures). Local: a structured log line + stderr. AWS: publish to the SNS topic. */
export interface Alert {
  subject: string;
  message: string;
  attemptId?: string;
  roomId?: string;
  code?: string;
}

export interface Alerts {
  notify(alert: Alert): Promise<void>;
}

export function createLogAlerts(log: Logger): Alerts {
  return {
    async notify(alert) {
      log.error("ALERT", { kind: "alert", ...alert });
    },
  };
}

export function createMemoryAlerts(): Alerts & { sent: Alert[] } {
  const sent: Alert[] = [];
  return {
    sent,
    async notify(alert) {
      sent.push(alert);
    },
  };
}

/** Test doubles. Never selected by env: tests and the test server import them explicitly. */
export { createStubScanWorker, type StubPlan, type StubScanWorker } from "./scanWorker/stub.js";
export { createFakeTurnstile } from "./turnstile.js";
export { createFakeAi, type FakeAi, type FakeStep } from "./ai/fake.js";
export { createMemoryLogger } from "./log.js";
export { createMemoryAlerts } from "./alerts.js";
export { createManualTasks } from "./tasks/local.js";
export { noPageFetch } from "./page.js";

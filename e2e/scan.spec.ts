import { createS3Storage } from "@roomfit/adapters";
import { E2E_S3, saveRetrySignalKey } from "./env";
import { apiGet, devLogin, expect, setFailure, startRoomScan, test, uniqueEmail, waitForStatus, type Detail } from "./helpers";

/** The test server's bucket, read with the app's own storage adapter. */
const storage = createS3Storage(E2E_S3);

test("S7: a database outage while the scan saves is retried, and the result is saved once it's back", async ({ request }) => {
  const token = await devLogin(request, uniqueEmail("s7"));
  const { roomId, attemptId } = await startRoomScan(request, token, "E2E database drill");
  const scope = `attempt:${attemptId}`;
  // Wait until the worker job is running, so the drill can't hit the start step (which is a different test).
  await expect
    .poll(async () => (await apiGet<Detail>(request, token, `/rooms/${roomId}`)).scan?.attempt?.state, { intervals: [50], timeout: 10_000 })
    .toBe("running");
  await setFailure(request, { name: "database", scope, on: true });
  try {
    // The test server marks each retry of this attempt's save step: at least one save failed against the drill.
    await expect.poll(async () => (await storage.head(saveRetrySignalKey(attemptId))) !== null, { intervals: [100], timeout: 20_000 }).toBe(true);
    const during = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(during.room.status).toBe("scanning");
    expect(during.version).toBeNull();

    // Database back: the save step's retries go through without a user retry (no lost scan).
    await setFailure(request, { name: "database", scope, on: false });
    const done = await waitForStatus(request, token, roomId, ["ready", "failed"], 45_000);
    expect(done.room.status).toBe("ready");
    expect(done.version).toBe(1);
    expect(done.scan?.attempt).toMatchObject({ id: attemptId, state: "succeeded" });
    expect(done.layout?.items.length).toBeGreaterThan(0);
  } finally {
    await setFailure(request, { name: "database", scope, on: false });
  }
});

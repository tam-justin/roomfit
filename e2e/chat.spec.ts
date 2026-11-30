import { expect, test, type Page } from "@playwright/test";
import { fakeTurnstile, signIn, uniqueEmail, uploadRoom } from "./helpers";

/**
 * Chat turns run as background jobs: the POST returns 202 with a turn ID, the panel shows "Thinking…" and polls
 * GET /rooms/{id}/chat/{turnId} every 2 s until the job (the test server's fake AI) has filled the turn in.
 */
async function openAssistant(page: Page) {
  if (!(await page.getByRole("region", { name: "Assistant" }).isVisible())) await page.getByRole("button", { name: "Assistant" }).click();
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message").fill(text);
  const posted = page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/rooms\/[^/]+\/chat$/.test(r.url()));
  await page.getByRole("button", { name: "Send" }).click();
  return posted;
}

test("a chat turn runs in the background: 202, Thinking…, polled to its reply, still there after a reload", async ({ page, context }) => {
  await fakeTurnstile(context);
  await signIn(page, uniqueEmail("chat"));
  const roomId = await uploadRoom(page, "E2E chat room");
  await expect(page.getByRole("application", { name: "Floor plan of E2E chat room" })).toBeVisible({ timeout: 30_000 });

  await openAssistant(page);
  const polls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "GET" && /\/api\/rooms\/[^/]+\/chat\/\d+$/.test(r.url())) polls.push(r.url());
  });
  const posted = await send(page, "move the desk");
  expect(posted.status()).toBe(202);
  const started = (await posted.json()) as { turnId: number; state: string };
  expect(started).toEqual({ turnId: expect.any(Number), state: "running" });

  // Waiting: "Thinking…" and the input is locked until the turn is filled in.
  await expect(page.getByRole("status").filter({ hasText: "Thinking…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();

  const reply = page.getByText("Test server: which item do you mean?");
  await expect(reply).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("status").filter({ hasText: "Thinking…" })).toHaveCount(0);
  expect(polls.length).toBeGreaterThanOrEqual(1);
  expect(polls.every((u) => u.endsWith(`/rooms/${roomId}/chat/${started.turnId}`))).toBe(true);

  // The finished turn is in the stored history.
  await page.reload();
  await expect(page.getByRole("application", { name: "Floor plan of E2E chat room" })).toBeVisible();
  await openAssistant(page);
  await expect(page.getByText("move the desk")).toBeVisible();
  await expect(page.getByText("Test server: which item do you mean?")).toBeVisible();
  await expect(page.getByText("Thinking…")).toHaveCount(0);
});

test("a product link in a chat message runs its lookup in the chat job and ends on the typed-size path", async ({ page, context }) => {
  await fakeTurnstile(context);
  await signIn(page, uniqueEmail("chatlink"));
  await uploadRoom(page, "E2E link room");
  await expect(page.getByRole("application", { name: "Floor plan of E2E link room" })).toBeVisible({ timeout: 30_000 });

  await openAssistant(page);
  const posted = await send(page, "will this fit? https://www.ikea.com/us/en/p/lack-side-table-white-30449908/");
  expect(posted.status()).toBe(202);
  const body = (await posted.json()) as { turnId: number; state: string; lookup?: { lookupId: string; step: string } };
  expect(body).toMatchObject({ state: "running", lookup: { lookupId: expect.any(String) } });
  // The fake AI can't read product pages, so the turn offers a typed size.
  await expect(page.getByRole("button", { name: "Type the size" })).toBeVisible({ timeout: 15_000 });
});

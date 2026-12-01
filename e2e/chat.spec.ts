import type { Page } from "@playwright/test";
import {
  apiCall,
  apiGet,
  apiOk,
  expect,
  fakeTurnstile,
  openAssistant,
  openRoom,
  scannedRoom,
  sendChat,
  setFailure,
  signIn,
  test,
  uniqueEmail,
  uploadRoom,
  type Detail,
} from "./helpers";

/**
 * Chat turns run as background jobs: the POST returns 202 with a turn ID, the panel shows "Thinking…" and polls
 * GET /rooms/{id}/chat/{turnId} every 2 s until the job (the test server's fake AI) has filled the turn in.
 * The fake AI answers with recorded replies keyed by the message text (testServer.ts, CHAT_REPLIES); the chat
 * engine resolves names, places items and checks the result exactly as it does with Gemini.
 */

interface Version {
  version: number;
  source: string;
}

const conversation = (page: Page) => page.getByRole("list", { name: "Conversation" });
const assistantBubble = (page: Page, text: string | RegExp) => conversation(page).locator('[data-role="assistant"]').filter({ hasText: text });

async function versions(request: Parameters<typeof apiGet>[0], token: string, roomId: string) {
  return (await apiGet<{ versions: Version[] }>(request, token, `/rooms/${roomId}/versions`)).versions;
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
  const posted = await sendChat(page, "move the desk");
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
  const posted = await sendChat(page, "will this fit? https://www.ikea.com/us/en/p/e2e-unknown-side-table-30000003/");
  expect(posted.status()).toBe(202);
  const body = (await posted.json()) as { turnId: number; state: string; lookup?: { lookupId: string; step: string } };
  expect(body).toMatchObject({ state: "running", lookup: { lookupId: expect.any(String) } });
  // The fake AI can't read product pages, so the turn offers a typed size.
  await expect(page.getByRole("button", { name: "Type the size" })).toBeVisible({ timeout: 15_000 });
});

test.describe("C2: each command applies and is saved", () => {
  /** Signs in as the room's owner, opens it and the assistant. */
  async function chatRoom(page: Page, request: Parameters<typeof scannedRoom>[0], tag: string) {
    const r = await scannedRoom(request, tag, "E2E command room");
    await signIn(page, r.email);
    await openRoom(page, r.roomId, "E2E command room");
    await openAssistant(page);
    return r;
  }
  const chairOf = (d: Detail) => d.layout!.items.find((i) => i.name === "Desk chair");

  test("rotate: turns the item and saves a chat version", async ({ page, request }) => {
    const { token, roomId, detail } = await chatRoom(page, request, "c2rotate");
    const before = chairOf(detail)!;
    await sendChat(page, "turn the desk chair 90 degrees");
    await expect(assistantBubble(page, "Turned the desk chair 90° counter-clockwise.")).toHaveAttribute("data-tone", "applied");

    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    const chair = chairOf(after)!;
    expect(after.version).toBe(2);
    expect(Math.cos(chair.angle - before.angle)).toBeCloseTo(0, 5);
    expect(Math.sin(chair.angle - before.angle)).toBeCloseTo(1, 5);
    expect(chair.center).toEqual(before.center);
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("chat");
  });

  test("move: puts the item under the window and saves a chat version", async ({ page, request }) => {
    const { token, roomId } = await chatRoom(page, request, "c2move");
    await sendChat(page, "move the desk chair under the window");
    await expect(assistantBubble(page, "Moved the desk chair under the window")).toHaveAttribute("data-tone", "applied");

    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    const chair = chairOf(after)!;
    expect(after.version).toBe(2);
    // The window is on the x = 3.6 m wall around y = 1.8 m; the chair's back is against that wall.
    expect(chair.center[0]).toBeCloseTo(3.35, 1);
    expect(chair.center[1]).toBeCloseTo(1.8, 1);
    expect(chair.origin).toBe("chat");
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("chat");
  });

  test("place_near: puts the item next to the target and saves a chat version", async ({ page, request }) => {
    const { token, roomId, detail } = await chatRoom(page, request, "c2near");
    const bed = detail.layout!.items.find((i) => i.name === "Bed")!;
    await sendChat(page, "put the desk chair next to the bed");
    await expect(assistantBubble(page, "Moved the desk chair next to the bed")).toHaveAttribute("data-tone", "applied");

    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    const chair = chairOf(after)!;
    expect(after.version).toBe(2);
    // Beside the bed: level with it, just past its side (bed 1.52 m wide, chair 0.5 m).
    expect(chair.center[1]).toBeCloseTo(bed.center[1], 1);
    expect(Math.abs(chair.center[0] - bed.center[0])).toBeGreaterThan((1.52 + 0.5) / 2 - 0.01);
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("chat");
  });

  test("remove: previews the removal, and Confirm saves it as a chat version", async ({ page, request }) => {
    const { token, roomId, detail } = await chatRoom(page, request, "c2remove");
    await sendChat(page, "remove the desk chair");
    const bubble = assistantBubble(page, "Remove the desk chair? This is a preview; confirm to apply it.");
    await expect(bubble).toHaveAttribute("data-tone", "preview");
    await expect(page.getByTestId("compare-overlay")).toBeVisible();
    // Nothing is saved until the user confirms.
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);

    await bubble.getByRole("button", { name: "Confirm" }).click();
    await expect(bubble.getByText("Applied")).toBeVisible();
    await expect(page.getByTestId("item")).toHaveCount(detail.layout!.items.length - 1);
    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.version).toBe(2);
    expect(chairOf(after)).toBeUndefined();
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("chat");
  });

  test("find_spot: answers with spots from findSpots, and Place here saves the new item", async ({ page, request }) => {
    const { token, roomId, detail } = await chatRoom(page, request, "c2spot");
    await sendChat(page, "will a 50 x 40 x 50 cm stool fit?");
    const bubble = assistantBubble(page, /^Yes, a stool \(.+\) fits in \d+ spots\./);
    await expect(bubble).toHaveAttribute("data-tone", "answer");
    // The spots are drawn on the plan; an answer alone changes nothing.
    await expect(page.getByTestId("candidate").first()).toBeVisible();
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);

    await bubble.getByRole("button", { name: "Place here (1)" }).click();
    // The answer's bubble now says what was placed (its text changes, so find it again).
    await expect(assistantBubble(page, / placed\.$/)).toBeVisible();
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.version).toBe(2);
    expect(after.layout!.items).toHaveLength(detail.layout!.items.length + 1);
    const added = after.layout!.items.find((i) => !detail.layout!.items.some((o) => o.id === i.id))!;
    expect(added.size.map((v) => Math.round(v * 100))).toEqual([50, 40, 50]);
    // Placing a spot is the user's own edit through the normal save.
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("user");
  });
});

test.describe("C3: suggest_layout", () => {
  test("shows a preview, and Confirm applies it through /chat/confirm", async ({ page, request }) => {
    const { email, token, roomId, detail } = await scannedRoom(request, "c3confirm", "E2E layout room");
    await signIn(page, email);
    await openRoom(page, roomId, "E2E layout room");
    await openAssistant(page);

    await sendChat(page, "make more room to walk around");
    const bubble = assistantBubble(page, /^Here's a layout with .+ of open floor reachable from the door .+moving the desk chair\. It's a preview; confirm to apply it\./);
    await expect(bubble).toHaveAttribute("data-tone", "preview");
    await expect(page.getByTestId("compare-overlay")).toBeVisible();
    await expect(page.getByText("Dashed: the suggested change")).toBeVisible();
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);

    const confirmed = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith(`/rooms/${roomId}/chat/confirm`));
    await bubble.getByRole("button", { name: "Confirm" }).click();
    expect((await confirmed).status()).toBe(200);
    await expect(bubble.getByText("Applied")).toBeVisible();
    await expect(page.getByTestId("compare-overlay")).toHaveCount(0);

    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.version).toBe(2);
    const moved = after.layout!.items.find((i) => i.name === "Desk chair")!;
    expect(moved.center).not.toEqual(detail.layout!.items.find((i) => i.name === "Desk chair")!.center);
    expect((await versions(request, token, roomId)).find((v) => v.version === 2)?.source).toBe("chat");
  });

  test("Discard drops the preview and leaves the room unchanged", async ({ page, request }) => {
    const { email, token, roomId, detail } = await scannedRoom(request, "c3discard", "E2E layout room");
    await signIn(page, email);
    await openRoom(page, roomId, "E2E layout room");
    await openAssistant(page);
    const confirms: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/chat/confirm")) confirms.push(r.url());
    });

    await sendChat(page, "make more room to walk around");
    const bubble = assistantBubble(page, /It's a preview; confirm to apply it\./);
    await expect(page.getByTestId("compare-overlay")).toBeVisible();
    await bubble.getByRole("button", { name: "Discard" }).click();
    await expect(bubble.getByText("Discarded")).toBeVisible();
    await expect(page.getByTestId("compare-overlay")).toHaveCount(0);

    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.version).toBe(1);
    expect(after.layout).toEqual(detail.layout);
    expect(confirms).toEqual([]);
  });
});

test("C7: with the Gemini drill on the assistant says it's unavailable, and Try again works once it's cleared", async ({ page, request }) => {
  const { email, token, roomId } = await scannedRoom(request, "c7", "E2E drill chat");
  const me = await apiGet<{ id: string }>(request, token, "/me");
  const scope = `user:${me.id}`;
  await setFailure(request, { name: "gemini", scope, on: true });
  try {
    await signIn(page, email);
    await openRoom(page, roomId, "E2E drill chat");
    await openAssistant(page);

    await sendChat(page, "turn the desk chair 90 degrees");
    const bubble = assistantBubble(page, "The assistant is unavailable right now. Your room wasn't changed; please try again in a minute.");
    await expect(bubble).toHaveAttribute("data-tone", "error");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);

    await setFailure(request, { name: "gemini", scope, on: false });
    await bubble.getByRole("button", { name: "Try again" }).click();
    await expect(assistantBubble(page, "Turned the desk chair 90° counter-clockwise.")).toHaveAttribute("data-tone", "applied");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(2);
  } finally {
    // Never leave the drill on, whatever failed above.
    await setFailure(request, { name: "gemini", scope, on: false });
  }
});

test.describe("C4/C5: requests the assistant can't carry out as asked", () => {
  async function chatRoom(page: Page, request: Parameters<typeof scannedRoom>[0], tag: string) {
    const r = await scannedRoom(request, tag, "E2E question room");
    await signIn(page, r.email);
    await openRoom(page, r.roomId, "E2E question room");
    await openAssistant(page);
    return r;
  }

  test("C5: an ambiguous name ('the nightstand' with two of them) gets a clarifying question, and nothing changes", async ({ page, request }) => {
    const { token, roomId } = await chatRoom(page, request, "c5amb");
    await sendChat(page, "turn the nightstand 90 degrees");
    await expect(assistantBubble(page, "Which one do you mean: Nightstand 1 or Nightstand 2?")).toHaveAttribute("data-tone", "clarify");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);
  });

  test("C5: an item that isn't in the room gets a question listing what is", async ({ page, request }) => {
    const { token, roomId } = await chatRoom(page, request, "c5unknown");
    await sendChat(page, "turn the sofa 90 degrees");
    await expect(assistantBubble(page, `I couldn't find "sofa" in this room. The furniture here is: Bed, Nightstand 1, Nightstand 2, Desk or Desk chair. Which one did you mean?`)).toHaveAttribute("data-tone", "clarify");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);
  });

  test("C4: a turn that would break a rule is refused with the reasons, and the room is unchanged", async ({ page, request }) => {
    const { token, roomId } = await chatRoom(page, request, "c4");
    await sendChat(page, "turn the bed 90 degrees");
    const bubble = assistantBubble(page, "I didn't turn the bed:");
    await expect(bubble).toHaveAttribute("data-tone", "refused");
    await expect(bubble.getByRole("list", { name: "Reasons" })).toContainText("The bed overlaps Nightstand 1");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(1);
  });

  test("an empty or over-long message is refused by the API", async ({ request }) => {
    const r = await scannedRoom(request, "c5len", "E2E question room");
    const empty = await apiCall(request, r.token, "POST", `/rooms/${r.roomId}/chat`, { message: "   " });
    expect(empty.status()).toBe(400);
    expect(((await empty.json()) as { error: { message: string } }).error.message).toContain("Type a message");
    const long = await apiCall(request, r.token, "POST", `/rooms/${r.roomId}/chat`, { message: "x".repeat(501) });
    expect(long.status()).toBe(400);
    expect(((await long.json()) as { error: { message: string } }).error.message).toContain("Messages can be up to 500 characters");
  });
});

test.describe("C6: the room changes while a turn is running", () => {
  test("the turn finishes as a stale reply, changes nothing, and offers the latest layout", async ({ page, request }) => {
    const { email, token, roomId, detail } = await scannedRoom(request, "c6", "E2E stale chat");
    await signIn(page, email);
    await openRoom(page, roomId, "E2E stale chat");
    await openAssistant(page);
    // The recorded reply for this message takes 3 s; save another change meanwhile.
    const posted = await sendChat(page, "turn the desk chair 90 degrees, slowly");
    expect(posted.status()).toBe(202);
    const layout = structuredClone(detail.layout!);
    layout.items = layout.items.filter((i) => i.name !== "Nightstand 2");
    await apiOk(request, token, "PUT", `/rooms/${roomId}/layout`, { baseVersion: 1, layout, units: "ft" });

    const bubble = assistantBubble(page, "The room changed while I was thinking, so I didn't change anything. Please try again.");
    await expect(bubble).toHaveAttribute("data-tone", "error", { timeout: 15_000 });
    const dialog = page.getByRole("dialog", { name: "This room changed elsewhere" });
    await expect(dialog).toContainText("(version 2)");
    await dialog.getByRole("button", { name: "Load the latest" }).click();
    await expect(page.getByTestId("item")).toHaveCount(detail.layout!.items.length - 1);
    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.version).toBe(2);
    expect(after.layout!.items.find((i) => i.name === "Desk chair")!.angle).toBe(detail.layout!.items.find((i) => i.name === "Desk chair")!.angle);
  });

  test("a message sent from a tab that's behind is refused at once (409) and offers the latest layout", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 409.*\/api\/rooms\/[^/]+\/chat\)$/, "POST /rooms/{id}/chat with an old baseVersion answers 409");
    const { email, token, roomId, detail } = await scannedRoom(request, "c6b", "E2E stale chat");
    await signIn(page, email);
    await openRoom(page, roomId, "E2E stale chat");
    await openAssistant(page);
    await apiOk(request, token, "PUT", `/rooms/${roomId}/layout`, { baseVersion: 1, layout: detail.layout, units: "ft" });
    const posted = await sendChat(page, "turn the desk chair 90 degrees");
    expect(posted.status()).toBe(409);
    await expect(assistantBubble(page, "The room changed while the assistant was thinking. Reload and ask again.")).toHaveAttribute("data-tone", "error");
    await expect(page.getByRole("dialog", { name: "This room changed elsewhere" })).toBeVisible();
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(2);
  });

  test("unsaved edits block a message until they're saved; Save and send sends it on the new version", async ({ page, request }) => {
    const { email, token, roomId, detail } = await scannedRoom(request, "c6c", "E2E stale chat");
    await signIn(page, email);
    await openRoom(page, roomId, "E2E stale chat");
    await openAssistant(page);
    await page.locator(`[data-testid="item"][data-item-id="${detail.layout!.items.find((i) => i.name === "Desk")!.id}"]`).focus();
    await page.keyboard.press("ArrowLeft");
    await page.getByLabel("Message").fill("turn the desk chair 90 degrees");
    await page.getByRole("button", { name: "Send" }).click();
    const notice = page.getByRole("region", { name: "Assistant" }).getByRole("alert");
    await expect(notice).toContainText("You have unsaved changes. Save them first so the assistant works on the layout you see.");
    await notice.getByRole("button", { name: "Save and send" }).click();
    await expect(assistantBubble(page, "Turned the desk chair 90° counter-clockwise.")).toHaveAttribute("data-tone", "applied");
    expect((await apiGet<Detail>(request, token, `/rooms/${roomId}`)).version).toBe(3);
  });
});

test.describe("C11: where the assistant isn't available", () => {
  test("a shared (signed-out) page has no assistant and no editing wording", async ({ browser, request }) => {
    const { token, roomId, detail } = await scannedRoom(request, "c11", "E2E shared chat");
    const { shareCode } = await apiOk<{ shareCode: string }>(request, token, "POST", `/rooms/${roomId}/share`);
    const guest = await browser.newContext();
    const page = await guest.newPage();
    await page.goto(`/s/${shareCode}`);
    await expect(page.getByRole("application", { name: "Floor plan of E2E shared chat" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Assistant" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Assistant" })).toHaveCount(0);
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await expect(inspector).toContainText("Select an item to see its details.");
    await expect(inspector).not.toContainText("to edit it");
    await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Correct the size" })).toHaveCount(0);
    // At phone width the selected item's card doesn't send a guest off to edit it elsewhere.
    await page.setViewportSize({ width: 390, height: 800 });
    const first = detail.layout!.items[0]!;
    await page.locator(`[data-testid="item"][data-item-id="${first.id}"]`).click();
    await expect(page.locator("main").getByRole("paragraph").getByText(first.name, { exact: true })).toBeVisible();
    await expect(page.getByText("Open this room on a tablet or laptop to edit it.")).toHaveCount(0);
    await guest.close();
  });

  test("a dev sample room shows the assistant as unavailable, with the reason", async ({ page }) => {
    await signIn(page, uniqueEmail("c11dev"));
    await page.goto("/dev/room/1");
    await expect(page.getByText("Dev sample, saved in this tab only")).toBeVisible();
    await page.getByRole("button", { name: "Assistant" }).click();
    const panel = page.getByRole("region", { name: "Assistant" });
    await expect(panel.getByLabel("Message")).toBeDisabled();
    await expect(panel).toContainText("The assistant needs the API. It isn't available on sample rooms.");
  });
});

test("the chat rate limit answers 429 with a retry time after 20 messages", async ({ request }) => {
  const { token, roomId } = await scannedRoom(request, "chatrate", "E2E rate room");
  for (let i = 0; i < 20; i++) expect((await apiCall(request, token, "POST", `/rooms/${roomId}/chat`, { message: "move the desk" })).status()).toBe(202);
  const res = await apiCall(request, token, "POST", `/rooms/${roomId}/chat`, { message: "move the desk" });
  expect(res.status()).toBe(429);
  expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
  expect(((await res.json()) as { error: { code: string; retryable: boolean } }).error).toMatchObject({ code: "rate_limited", retryable: true });
});

test.describe("C10: walls, doors, windows and items by the names the app shows", () => {
  const NAME = "E2E names room";
  /** Internal IDs ("w1", "d0", "win0", "i3") never reach the user. */
  const NO_IDS = /\b(w|d|win|i)\d/;
  async function namesRoom(page: Page, request: Parameters<typeof scannedRoom>[0], tag: string) {
    const r = await scannedRoom(request, tag, NAME);
    await signIn(page, r.email);
    await openRoom(page, r.roomId, NAME);
    await openAssistant(page);
    return r;
  }
  const assistantTexts = (page: Page) => conversation(page).locator('[data-role="assistant"]').allInnerTexts();

  test("'put the bed against wall 2' puts it against the second wall, and the reply says so by name", async ({ page, request }) => {
    const r = await scannedRoom(request, "c10wall", NAME);
    const { token, roomId, detail } = r;
    // Clear wall 2 (the nightstand and desk chair would be in the bed's way there).
    const layout = structuredClone(detail.layout!);
    layout.items = layout.items.filter((i) => i.name !== "Nightstand 2" && i.name !== "Desk chair");
    await apiOk(request, token, "PUT", `/rooms/${roomId}/layout`, { baseVersion: detail.version, layout, units: "ft" });
    await signIn(page, r.email);
    await openRoom(page, roomId, NAME);
    await openAssistant(page);
    await sendChat(page, "put the bed against wall 2");
    const bubble = assistantBubble(page, /^Moved the bed/);
    await expect(bubble).toHaveAttribute("data-tone", "applied", { timeout: 15_000 });
    await expect(bubble).toContainText("against wall 2");
    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    const wall2 = detail.layout!.walls[1]!;
    const bed = after.layout!.items.find((i) => i.name === "Bed")! as NonNullable<Detail["layout"]>["items"][number] & { back_wall_id?: string };
    expect(bed.back_wall_id).toBe(wall2.id);
    // Wall 2 runs along x = 3.6 m: the bed's back (half its 2.03 m length behind the centre) is right at it.
    expect(wall2.a[0]).toBeCloseTo(wall2.b[0], 6);
    const gap = Math.abs(wall2.a[0] - bed.center[0]) - bed.size[1] / 2;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(0.1);
    for (const t of await assistantTexts(page)) expect(t).not.toMatch(NO_IDS);
  });

  test("an answer that used internal IDs shows the door, walls, window and desk by name", async ({ page, request }) => {
    await namesRoom(page, request, "c10ids");
    await sendChat(page, "where is the door?");
    const bubble = assistantBubble(page, /^The door is on wall 4/);
    await expect(bubble).toBeVisible({ timeout: 15_000 });
    await expect(bubble).toContainText("near the corner with wall 1");
    await expect(bubble).toContainText("The window is on wall 2");
    await expect(bubble).toContainText("the desk");
    for (const t of await assistantTexts(page)) expect(t).not.toMatch(NO_IDS);
  });

  test("two items with the same name get a 'which one?' question; picking an option moves that one", async ({ page, request }) => {
    const r = await scannedRoom(request, "c10pick", NAME);
    // Both nightstands named "Nightstand": the question can only tell them apart by position.
    const layout = structuredClone(r.detail.layout!);
    for (const it of layout.items) if (it.type === "nightstand") it.name = "Nightstand";
    await apiOk(request, r.token, "PUT", `/rooms/${r.roomId}/layout`, { baseVersion: r.detail.version, layout, units: "ft" });
    const [first, second] = layout.items.filter((i) => i.type === "nightstand");
    await signIn(page, r.email);
    await openRoom(page, r.roomId, NAME);
    await openAssistant(page);

    await sendChat(page, "turn the nightstand around");
    const question = assistantBubble(page, /^Which one do you mean:/);
    await expect(question).toHaveAttribute("data-tone", "clarify", { timeout: 15_000 });
    await expect(question).toContainText("Nightstand (2nd in the furniture list) or Nightstand (3rd in the furniture list)");
    // The user answers with the second option.
    await sendChat(page, "Nightstand (3rd in the furniture list)");
    await expect(assistantBubble(page, /^Turned the nightstand 180°/)).toHaveAttribute("data-tone", "applied", { timeout: 15_000 });
    const after = (await apiGet<Detail>(request, r.token, `/rooms/${r.roomId}`)).layout!.items;
    const turned = after.find((i) => i.id === second!.id)!;
    const kept = after.find((i) => i.id === first!.id)!;
    expect(Math.cos(turned.angle - second!.angle)).toBeCloseTo(-1, 6);
    expect(kept.angle).toBe(first!.angle);
    expect(kept.center).toEqual(first!.center);
    for (const t of await assistantTexts(page)) expect(t).not.toMatch(NO_IDS);
  });
});

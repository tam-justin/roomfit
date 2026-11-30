import type { Page } from "@playwright/test";
import {
  apiGet,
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
    await expect(page.getByText("Layout saved")).toBeVisible();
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

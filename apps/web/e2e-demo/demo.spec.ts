import { expect, test } from "@playwright/test";
import { cardIn, columnByTitle, dragCardTo } from "../e2e/helpers";

// Against the built demo (ADR 0132): it opens on the visitor's demo board, a move survives a reload,
// and Start over brings the sample board back.

test("open the demo, move a card, reload, and start over", async ({ page }) => {
  await page.goto("/login");
  await expect(page).toHaveURL(/\/board\/DEMO$/);
  await expect(page.getByRole("region", { name: "Demo" })).toContainText("This is a demo. Changes stay in this browser.");

  const todo = columnByTitle(page, "To do");
  const done = columnByTitle(page, "Done");
  const card = cardIn(todo, "Drag me to Done");
  await expect(card).toBeVisible();

  await dragCardTo(page, card, done.locator("ul"));
  await expect(cardIn(done, "Drag me to Done")).toBeVisible();
  await expect(cardIn(todo, "Drag me to Done")).toHaveCount(0);
  // Saved once the demo server took it, which is when it echoed the confirmation.
  const savedColumn = () =>
    page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem("foxban-demo-board") ?? "null") as { board: { state: { cards: { id: string; columnId: string }[] } } } | null;
      return stored?.board.state.cards.find((saved) => saved.id === "sample-card-drag")?.columnId;
    });
  await expect.poll(savedColumn).toBe("sample-col-done");

  await page.reload();
  await expect(cardIn(done, "Drag me to Done")).toBeVisible();
  await expect(cardIn(todo, "Drag me to Done")).toHaveCount(0);

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(cardIn(todo, "Drag me to Done")).toBeVisible();
  await expect(cardIn(done, "Drag me to Done")).toHaveCount(0);
});

test("a move in one tab shows live in another, and Start over in one resets both", async ({ page, context }) => {
  await page.goto("/board/DEMO");
  const other = await context.newPage();
  await other.goto("/board/DEMO");
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toBeVisible();

  await dragCardTo(page, cardIn(columnByTitle(page, "To do"), "Drag me to Done"), columnByTitle(page, "Done").locator("ul"));
  await expect(cardIn(columnByTitle(other, "Done"), "Drag me to Done")).toBeVisible();
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toHaveCount(0);

  await other.getByRole("button", { name: "Start over" }).click();
  for (const tab of [other, page]) {
    await expect(cardIn(columnByTitle(tab, "To do"), "Drag me to Done")).toBeVisible();
    await expect(cardIn(columnByTitle(tab, "Done"), "Drag me to Done")).toHaveCount(0);
  }
});

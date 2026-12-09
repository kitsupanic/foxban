import { expect, test } from "@playwright/test";
import { DEMO_STORAGE_KEY } from "../src/demo/storage";
import { cardIn, columnByTitle, dragCardTo, openCardSection } from "../e2e/helpers";

// Against the built demo (ADR 0021): it opens on the visitor's demo board, a move survives a reload,
// Start over brings the sample board back, and what needs an instance says so.

/** A real 1x1 PNG, for the image upload the demo refuses. */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

test("open the demo, move a card, reload, and start over", async ({ page }) => {
  await page.goto("/login");
  await expect(page).toHaveURL(/\/board\/DEMO$/);
  await expect(page.getByRole("region", { name: "Demo" })).toContainText(
    "This is a demo. Changes stay in this browser.",
  );

  const todo = columnByTitle(page, "To do");
  const done = columnByTitle(page, "Done");
  const card = cardIn(todo, "Drag me to Done");
  await expect(card).toBeVisible();

  await dragCardTo(page, card, done.locator("ul"));
  await expect(cardIn(done, "Drag me to Done")).toBeVisible();
  await expect(cardIn(todo, "Drag me to Done")).toHaveCount(0);
  // Saved once the demo server took it, which is when it echoed the confirmation.
  const savedColumn = () =>
    page.evaluate((key) => {
      const stored = JSON.parse(localStorage.getItem(key) ?? "null") as {
        board: { state: { cards: { id: string; columnId: string }[] } };
      } | null;
      return stored?.board.state.cards.find((saved) => saved.id === "sample-card-drag")?.columnId;
    }, DEMO_STORAGE_KEY);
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

  await dragCardTo(
    page,
    cardIn(columnByTitle(page, "To do"), "Drag me to Done"),
    columnByTitle(page, "Done").locator("ul"),
  );
  await expect(cardIn(columnByTitle(other, "Done"), "Drag me to Done")).toBeVisible();
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toHaveCount(0);

  await other.getByRole("button", { name: "Start over" }).click();
  for (const tab of [other, page]) {
    await expect(cardIn(columnByTitle(tab, "To do"), "Drag me to Done")).toBeVisible();
    await expect(cardIn(columnByTitle(tab, "Done"), "Drag me to Done")).toHaveCount(0);
  }
});

test("a tab that stays on a board another tab replaced says so in the banner, and its Reload shows the fresh board", async ({
  page,
  context,
}) => {
  await page.goto("/board/DEMO");
  const other = await context.newPage();
  await other.goto("/board/DEMO");
  const banner = other.getByRole("region", { name: "Demo" });
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toBeVisible();
  // A move before Start over, so only the fresh board has the card back in To do.
  await dragCardTo(
    other,
    cardIn(columnByTitle(other, "To do"), "Drag me to Done"),
    columnByTitle(other, "Done").locator("ul"),
  );
  await expect(cardIn(columnByTitle(page, "Done"), "Drag me to Done")).toBeVisible();
  // The visitor keeps this page (a card draft open): its leave prompt, needing a click first, is dismissed.
  await banner.getByText("This is a demo.").click({ position: { x: 2, y: 2 } });
  await other.evaluate(() =>
    window.addEventListener("beforeunload", (event) => event.preventDefault(), { once: true }),
  );
  other.once("dialog", (dialog) => void dialog.dismiss());

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(banner.getByRole("alert")).toHaveText(
    "This demo board was replaced in another tab or by clearing site data. Reload",
  );
  await banner.getByRole("button", { name: "Reload" }).click();
  await expect(banner.getByRole("alert")).toHaveCount(0);
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toBeVisible();
  await expect(cardIn(columnByTitle(other, "Done"), "Drag me to Done")).toHaveCount(0);
});

test("Start over on a tab whose board was replaced clears the notice, even when its reload is cancelled", async ({
  page,
  context,
}) => {
  await page.goto("/board/DEMO");
  const other = await context.newPage();
  await other.goto("/board/DEMO");
  const banner = other.getByRole("region", { name: "Demo" });
  await expect(cardIn(columnByTitle(other, "To do"), "Drag me to Done")).toBeVisible();
  await banner.getByText("This is a demo.").click({ position: { x: 2, y: 2 } });
  // Both reloads below are cancelled, as with a card draft open; the marker shows the page was never reloaded.
  await other.evaluate(() => {
    window.addEventListener("beforeunload", (event) => event.preventDefault());
    (window as { stayed?: boolean }).stayed = true;
  });
  other.on("dialog", (dialog) => void dialog.dismiss());

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(banner.getByRole("alert")).toBeVisible();
  await banner.getByRole("button", { name: "Start over" }).click();
  await expect(banner.getByRole("alert")).toHaveCount(0);
  expect(await other.evaluate(() => (window as { stayed?: boolean }).stayed)).toBe(true);
});

test("a board link with a trailing slash keeps the card it opens", async ({ page }) => {
  await page.goto("/board/DEMO/?card=DEMO-1");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page).toHaveURL(/\?card=DEMO-1$/);
});

test("features that need a real instance say so where they live, and the page fits under the banner", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/board\/DEMO$/);
  const note = "Not available in the demo.";

  // The banner sits above viewport-tall pages: they shrink to fit, so the page itself never scrolls.
  await expect(cardIn(columnByTitle(page, "To do"), "Drag me to Done")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);

  // MCP and workspace admin, in the navigation.
  const expand = page.getByRole("button", { name: "Expand navigation" });
  if (await expand.isVisible()) await expand.click();
  const accountNavigation = page.getByRole("navigation", { name: "Account navigation" });
  await expect(accountNavigation.getByRole("button", { name: /MCP server/ })).toContainText(note);
  await expect(accountNavigation.getByRole("button", { name: /Profile/ })).toContainText(note);
  const workspacePages = page.getByRole("list", { name: "Demo pages" });
  await expect(workspacePages.getByRole("button", { name: /Members/ })).toContainText(note);
  await expect(workspacePages.getByRole("button", { name: /Settings/ })).toContainText(note);

  // Profile and Sign out, in the account menu.
  await page.getByRole("button", { name: "Your account" }).first().click();
  const accountMenu = page.getByRole("menu");
  // Every item is unavailable, and still reached from the keyboard, so its note is heard.
  await expect(accountMenu.getByRole("menuitem", { name: /Profile/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(accountMenu.getByRole("menuitem", { name: /MCP server/ })).toBeFocused();
  await expect(accountMenu.getByRole("menuitem", { name: /Profile/ })).toContainText(note);
  await expect(accountMenu.getByRole("menuitem", { name: /Sign out/ })).toContainText(note);
  await page.keyboard.press("Escape");
  await expect(accountMenu).toHaveCount(0);

  // Invites, beside the board's members.
  const rail = page.getByRole("complementary", { name: "Board members" });
  if (!(await rail.isVisible())) await page.locator(".board-members-button").click();
  await expect(rail).toContainText(`Invites: ${note}`);

  // Attachments and GitHub development, in the card.
  await cardIn(columnByTitle(page, "To do"), "Drag me to Done").click();
  const dialog = page.getByRole("dialog");
  await openCardSection(dialog, "attachments");
  await expect(dialog.getByTestId("card-attachments-section")).toContainText(note);
  await expect(dialog.getByRole("button", { name: "+ Attach file" })).toHaveCount(0);
  const development = dialog.locator("details", { has: page.getByRole("heading", { name: "Development" }) });
  await development.locator("summary").click();
  await expect(development).toContainText(note);

  // An image put in a comment says the same, not that its upload failed.
  await dialog
    .getByTestId("comment-image-input")
    .first()
    .setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PNG_1X1 });
  await expect(dialog.getByRole("alert").filter({ hasText: note })).toBeVisible();

  // Transfer, in the card's actions menu.
  await dialog.getByRole("button", { name: "Card actions" }).click();
  await expect(dialog.getByRole("menuitem", { name: /Transfer card/ })).toBeFocused();
  await expect(dialog.getByRole("menuitem", { name: /Transfer card/ })).toContainText(note);
});

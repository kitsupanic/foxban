import { expect, test } from "@playwright/test";
import { addCard, addColumn, cardIn, columnByTitle, createBoard, openBoardList, signup, uniqueEmail } from "./helpers";

/** A held Escape keeps unsaved text, and board and workspace edits send only what changed. */
test("a held Escape warns about unsaved text and does not discard it", async ({ page }) => {
  await signup(page, uniqueEmail("held-escape"), "Audit Author");
  const boardName = `Audit35 ${Date.now()}`;
  await createBoard(page, boardName);
  await page.getByRole("link", { name: boardName }).click();
  await addColumn(page, "Todo");
  await addCard(page, "Todo", "held card");
  await cardIn(columnByTitle(page, "Todo"), "held card").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Add a description…" }).click();
  await dialog.getByLabel("Card description").fill("keep me");

  // A second `down` without an `up` is a key repeat.
  for (let i = 0; i < 5; i += 1) await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(dialog.getByTestId("description-view")).toContainText("keep me");

  await page.keyboard.press("Escape");
  await expect(dialog.getByText("Discard unsaved changes?")).toBeVisible();
});

test("a board edit sends only what changed", async ({ page }) => {
  await signup(page, uniqueEmail("partial-edit"), "Audit Author");
  const boardName = `Audit35 edit ${Date.now()}`;
  await createBoard(page, boardName);
  await openBoardList(page);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: boardName }) });
  await row.getByRole("button", { name: `Board settings for ${boardName}` }).click();
  await row.getByRole("menuitem", { name: "Edit" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit board" });
  await dialog.getByLabel("Board name").fill(`${boardName} two`);
  const sent = page.waitForRequest((request) => request.method() === "PATCH");
  await dialog.getByRole("button", { name: "Save" }).click();
  expect((await sent).postDataJSON()).toEqual({ name: `${boardName} two` });
  await expect(page.getByRole("link", { name: `${boardName} two` })).toBeVisible();
});

test("workspace settings send only what changed", async ({ page }) => {
  await signup(page, uniqueEmail("partial-workspace"), "Audit Author");
  await openBoardList(page);
  await page.goto(`${new URL(page.url()).pathname.replace(/\/$/, "")}/settings`);
  const save = page.getByRole("button", { name: "Save changes" });
  await expect(save).toBeDisabled();
  await expect(page.getByLabel("Workspace name")).not.toHaveValue("");
  // A personal workspace starts Private.
  await page.getByLabel("Default access for new boards").selectOption("workspace");
  const sent = page.waitForRequest((request) => request.method() === "PATCH");
  await save.click();
  expect((await sent).postDataJSON()).toEqual({ defaultBoardAccess: "workspace" });
  await expect(save).toBeDisabled();
});

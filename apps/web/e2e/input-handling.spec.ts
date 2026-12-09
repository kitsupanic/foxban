import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { addCard, addColumn, cardBody, cardIn, columnByTitle, createBoard, signup, uniqueEmail } from "./helpers";

/** Input handling: pasted cells and images, one Discard, shortcuts behind a dialog, a label edit while disconnected, IME composition and the pull request field. */
async function boardWithCard(page: Page, suffix: string, cardTitle: string): Promise<void> {
  await signup(page, uniqueEmail(suffix), "Test Author");
  const boardName = `Case34 ${suffix} ${Date.now()}`;
  await createBoard(page, boardName);
  await page.getByRole("link", { name: boardName }).click();
  await expect(page.getByRole("button", { name: "Add column", exact: true })).toBeVisible();
  await addColumn(page, "Todo");
  await addCard(page, "Todo", cardTitle);
}

test("pasting copied cells keeps their text; a copied web image still uploads", async ({ page }) => {
  await boardWithCard(page, "cells", "cells card");
  await cardIn(columnByTitle(page, "Todo"), "cells card").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Add a description…" }).click();
  const textarea = dialog.getByLabel("Card description");
  /** Dispatches a paste with a picture beside `text` and `html`; true when the editor took it over. */
  const paste = (text: string, html: string) =>
    textarea.evaluate(
      async (element, data) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 4;
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob!], "image.png", { type: "image/png" }));
        if (data.text) transfer.setData("text/plain", data.text);
        transfer.setData("text/html", data.html);
        return !element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
        );
      },
      { text, html },
    );

  expect(await paste("a\tb", "<style>td{}</style><table><tr><td>a</td><td>b</td></tr></table>")).toBe(false);
  expect(await paste("", '<meta charset="utf-8"><img src="https://example.test/a.png" alt="a">')).toBe(true);
  await expect(textarea).toHaveValue(/!\[image\.\w+\]\(\/boards\//);
});

test("one Discard opens the card a dirty card was leaving for", async ({ page }) => {
  await boardWithCard(page, "discard", "parent card");
  await cardIn(columnByTitle(page, "Todo"), "parent card").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Add subtask" }).click();
  await dialog.getByLabel("Subtask title").fill("child card");
  await dialog.getByLabel("Subtask title").press("Enter");
  const child = dialog.getByRole("button", { name: "Open subtask child card" });
  await expect(child).toBeVisible();

  await dialog.getByRole("button", { name: "Add a description…" }).click();
  await dialog.getByLabel("Card description").fill("unsaved");
  await child.click();
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "child card" })).toBeVisible();
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
});

test("board shortcuts stay quiet behind the Create workspace dialog", async ({ page }) => {
  await boardWithCard(page, "shortcut", "quiet card");
  await page.getByRole("button", { name: "Expand navigation" }).click();
  await page.getByRole("button", { name: /new workspace|create workspace/i }).click();
  const dialog = page.getByRole("dialog", { name: "Create workspace" });
  await dialog.getByRole("button", { name: "Cancel" }).focus();
  await page.keyboard.press("n");
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.keyboard.press("n");
  await expect(page.getByRole("dialog")).toHaveCount(1);
});

test("a label edit saved while disconnected keeps what was typed", async ({ page }) => {
  let socket: WebSocketRoute | null = null;
  let down = false;
  await page.routeWebSocket(/\/boards\/[^/]+\/ws(?:\?.*)?$/, (ws) => {
    if (down) return void ws.close();
    socket = ws;
    ws.connectToServer();
  });
  await boardWithCard(page, "label", "label card");
  await cardBody(cardIn(columnByTitle(page, "Todo"), "label card")).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "+ Add label…" }).click();
  await dialog.getByRole("button", { name: "Create label", exact: true }).click();
  await dialog.getByLabel("New label name").fill("Bug");
  await dialog.getByLabel("New label name").press("Enter");
  await dialog.getByLabel("Edit label Bug").click();
  const name = dialog.getByRole("textbox", { name: /label name/i });
  await name.fill("Defect");
  down = true;
  await socket!.close();
  await dialog.getByRole("button", { name: "Save label" }).click();
  await expect(name).toHaveValue("Defect");
});

test("the timezone search leaves composition keys to the input method", async ({ page }) => {
  await signup(page, uniqueEmail("ime"), "Test Author");
  await page.goto("/profile");
  await page.getByRole("button", { name: "Timezone", exact: true }).click();
  const search = page.getByLabel("Search timezones");
  for (const key of ["ArrowDown", "Escape"]) {
    const taken = await search.evaluate(
      (element, pressed) =>
        !element.dispatchEvent(
          new KeyboardEvent("keydown", { key: pressed, isComposing: true, bubbles: true, cancelable: true }),
        ),
      key,
    );
    expect(taken).toBe(false);
    await expect(search).toBeFocused();
  }
});

test("typing in the pull request field cancels a blocked Back", async ({ page }) => {
  await page.route(/\/boards\/[^/]+\/connected-repos$/, (route) =>
    route.fulfill({ json: { repos: [{ id: 1, fullName: "org/repo", private: false }] } }),
  );
  await boardWithCard(page, "pr", "pr card");
  await cardIn(columnByTitle(page, "Todo"), "pr card").click();
  const dialog = page.getByRole("dialog");
  await expect(page).toHaveURL(/card=/);
  await dialog.getByTestId("pr-link-trigger").click();
  const field = dialog.getByLabel("Pull request URL or number");
  await field.fill("#1");
  await page.evaluate(() => history.back());
  await expect(dialog.getByText("Discard unsaved changes?")).toBeVisible();
  await field.fill("#12");
  await expect(dialog.getByText("Discard unsaved changes?")).toHaveCount(0);
  await expect(page).toHaveURL(/card=/);
  // With nothing unsaved left, a Back still pending would close the card now.
  await field.fill("");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/card=/);
});

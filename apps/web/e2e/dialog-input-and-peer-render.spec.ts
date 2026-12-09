import { expect, test, type Page } from "@playwright/test";
import {
  addCard,
  addColumn,
  cardIn,
  columnByTitle,
  createBoard,
  generateAccountInvite,
  openBoardList,
  signup,
  uniqueEmail,
} from "./helpers";

/** A peer's change renders only its card, and dialogs keep or ask about input that was not sent. */
async function openBoard(page: Page, suffix: string, ...cards: string[]): Promise<string> {
  await signup(page, uniqueEmail(suffix), "Test Author");
  const boardName = `Case38 ${suffix} ${Date.now()}`;
  const boardKey = await createBoard(page, boardName);
  await page.getByRole("link", { name: boardName }).click();
  await addColumn(page, "Todo");
  for (const card of cards) await addCard(page, "Todo", card);
  return boardKey;
}

test("a peer's change renders only the card it touches", async ({ page, context }) => {
  // React reports each commit to this hook; a `CardView` whose function ran is recorded by its card's title.
  await context.addInitScript(() => {
    const rendered: string[] = [];
    type Fiber = {
      type: unknown;
      flags: number;
      child: Fiber | null;
      sibling: Fiber | null;
      alternate: Fiber | null;
      memoizedProps: { card?: { title: string } };
    };
    const PERFORMED_WORK = 1;
    const visit = (next: Fiber, previous: Fiber | null) => {
      if (
        typeof next.type === "function" &&
        next.type.name === "CardView" &&
        (previous === null || next.flags & PERFORMED_WORK)
      ) {
        rendered.push(next.memoizedProps.card?.title ?? "?");
      }
      // The same child means React skipped the subtree.
      if (next.child === previous?.child) return;
      for (let child = next.child; child; child = child.sibling) visit(child, child.alternate);
    };
    Object.assign(window, {
      __renderedCards: rendered,
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        renderers: new Map(),
        supportsFiber: true,
        inject: () => 1,
        onCommitFiberRoot: (_id: number, root: { current: Fiber }) => visit(root.current, root.current.alternate),
        onCommitFiberUnmount: () => {},
      },
    });
  });
  const boardKey = await openBoard(page, "renders", "One", "Two", "Three");
  const peer = await context.newPage();
  await peer.goto(`/board/${boardKey}`);
  await cardIn(columnByTitle(peer, "Todo"), "Two").click();
  const dialog = peer.getByRole("dialog");
  await page.evaluate(() => void ((window as unknown as { __renderedCards: string[] }).__renderedCards.length = 0));

  await dialog.getByRole("button", { name: "Priority", exact: true }).click();
  await peer.getByRole("option", { name: "High", exact: true }).click();

  const card = cardIn(columnByTitle(page, "Todo"), "Two");
  await expect(card.getByTestId("priority-badge")).toHaveAttribute("title", "High");
  const rendered = await page.evaluate(() => (window as unknown as { __renderedCards: string[] }).__renderedCards);
  expect([...new Set(rendered)]).toEqual(["Two"]);
});

test("Enter in a blank label search toggles nothing", async ({ page }) => {
  await openBoard(page, "labels", "Labelled");
  await cardIn(columnByTitle(page, "Todo"), "Labelled").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "+ Add label…", exact: true }).click();
  await dialog.getByRole("button", { name: "Create label", exact: true }).click();
  await dialog.getByLabel("New label name").fill("Bug");
  await dialog.getByLabel("New label name").press("Enter");
  await expect(dialog.getByLabel("Remove label Bug", { exact: true })).toBeVisible();
  const search = dialog.getByLabel("Search labels", { exact: true });
  await expect(search).toBeFocused();

  await search.press("Enter");
  await expect(dialog.getByLabel("Remove label Bug", { exact: true })).toBeVisible();
  await search.fill("bug");
  await search.press("Enter");
  await expect(dialog.getByLabel("Remove label Bug", { exact: true })).toHaveCount(0);
});

test("Cancel and Escape ask about a subtask that could not be sent", async ({ page }) => {
  let drop = true;
  await page.routeWebSocket(/\/boards\/[^/]+\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (drop && String(message).includes('"subtask.create"')) drop = false;
      else server.send(message);
    });
    server.onMessage((message) => ws.send(message));
  });
  await openBoard(page, "unsent", "Parent");
  await cardIn(columnByTitle(page, "Todo"), "Parent").click();
  const dialog = page.getByRole("dialog", { name: "Parent" });
  await dialog.getByRole("button", { name: "Add subtask" }).click();
  const title = dialog.getByRole("textbox", { name: "Subtask title", exact: true });
  await title.fill("Lost child");
  await title.press("Enter");
  await expect(dialog.getByRole("button", { name: "Retry unsent subtask" })).toBeVisible({ timeout: 15_000 });

  await title.fill("");
  await title.press("Escape");
  await expect(dialog.getByText("Discard unsaved changes?")).toBeVisible();
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await title.locator("xpath=ancestor::form").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog.getByText("Discard unsaved changes?")).toBeVisible();
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(title).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Retry unsent subtask" })).toHaveCount(0);
  await expect(dialog).toBeVisible();
});

for (const place of ["workspace", "board"] as const) {
  test(`an add that lands late keeps the next person's entry in the ${place} dialog`, async ({ page, browser }) => {
    const boardName = `Case38 late ${Date.now()}`;
    await signup(page, uniqueEmail(`late-${place}`), "Test Author");
    await createBoard(page, boardName);
    const { token } = await generateAccountInvite(page);
    const annContext = await browser.newContext();
    const annEmail = uniqueEmail(`late-${place}-ann`, "example.test");
    await signup(await annContext.newPage(), annEmail, "Ann Late", token);
    await annContext.close();

    // The server takes the add and confirms it only once `landed`.
    let landed = false;
    await page.route(/\/(workspaces|boards)\/[^/]+\/members$/, (route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        json: { operationId: route.request().postDataJSON().operationId, state: "preparing", recoveryPending: true },
      });
    });
    await page.route("**/access-changes/**", (route) => {
      const operationId = new URL(route.request().url()).pathname.split("/").pop();
      return route.fulfill({
        json: landed
          ? { operationId, state: "completed", outcome: "committed", result: null }
          : { operationId, state: "preparing", recoveryPending: true },
      });
    });

    await openBoardList(page);
    if (place === "workspace") {
      await page.getByRole("link", { name: "Members", exact: true }).filter({ visible: true }).first().click();
      await page.getByRole("button", { name: "Add member" }).click();
    } else {
      const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: boardName }) });
      await row.getByRole("button", { name: `Board settings for ${boardName}` }).click();
      await row.getByRole("menuitem", { name: "Add member" }).click();
    }
    const dialog = page.getByRole("dialog", { name: /^Add member to / });
    const search = dialog.getByRole("combobox").first();
    await search.fill(annEmail);
    await dialog.getByRole("option", { name: /Ann Late/ }).click();
    await dialog.getByRole("button", { name: "Add member" }).click();
    await expect(search).toBeEnabled();

    await search.fill("bob@example.test");
    landed = true;
    await expect(page.getByText(`Added Ann Late to the ${place}.`)).toBeAttached({ timeout: 20_000 });
    await expect(dialog).toBeVisible();
    await expect(search).toHaveValue("bob@example.test");
  });
}

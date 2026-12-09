import { expect, test } from "@playwright/test";
import { signup, uniqueEmail } from "./helpers";

test("a failed sign-in check on load offers Try again, which reads it again", async ({ page }) => {
  await signup(page, uniqueEmail("root-error"));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
  await page.route("**/me", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, body: "{}" }) : route.fallback(),
  );
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText("Could not reach foxban.");
  await expect(page.getByText("GET /me failed")).toHaveCount(0);

  await page.unroute("**/me");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
});

test("a workspace delete whose answer is lost still lands on Home once the list shows it gone", async ({ page }) => {
  await signup(page, uniqueEmail("delete-lost"));
  const created = await page.request.post("/workspaces", { data: { name: `Lost answer ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const workspaceId = ((await created.json()) as { workspace: { id: string } }).workspace.id;
  await page.goto(`/w/${workspaceId}/settings`);
  await expect(page.getByRole("heading", { name: "Workspace settings", exact: true })).toBeVisible();

  // The delete reaches the server and commits; only its answer is lost.
  await page.route(`**/workspaces/${workspaceId}`, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await page.getByRole("button", { name: "Delete workspace", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete workspace", exact: true }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
});

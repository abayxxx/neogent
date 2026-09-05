import { expect, test } from "@playwright/test";

test("homepage renders the product shell", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "neogent" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Settings|Close settings/ })).toBeVisible();
});

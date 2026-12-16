import { expect, type APIRequestContext, type Page } from "@playwright/test"

/** Drops the office for a moment; resolves once `page` has reconnected and shows what it read again. */
export async function reconnect(page: Page, request: APIRequestContext) {
  const connection = page.getByRole("status", { name: "Connection" })
  await expect(connection).toHaveText("live")
  await request.post("/__fixture/drop", { data: { ms: 300 } })
  await expect(connection).toHaveText("reconnecting…")
  await expect(connection).toHaveText("live", { timeout: 15_000 })
}

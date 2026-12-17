import { expect, test, type Page, type Route } from "@playwright/test";

// Form idempotency on the client (security-doctrine G1). The test answers /api/lead itself:
// no real lead is sent; each answer is [status, body] in order.
type Answer = [number, Record<string, unknown>];
type Sent = { idempotencyKey?: string; eventId?: string; name?: string };

async function openForm(page: Page, answers: Answer[], banner: "btn-decline" | "btn-allow" = "btn-decline") {
  const sent: Sent[] = [];
  await page.route("**/api/lead", async (route: Route) => {
    sent.push(route.request().postDataJSON());
    const [status, json] = answers.shift() ?? [200, { ok: true }];
    await new Promise((r) => setTimeout(r, 500)); // a request in flight, long enough to click again
    await route.fulfill({ status, json });
  });
  await page.goto("/");
  await page.locator(`.${banner}`).click();
  const form = page.locator("#apply form");
  await form.locator('[name="name"]').fill("E2E Test");
  await form.locator('[name="contact"]').fill("+4700000000");
  await form.locator('[name="consent"]').check();
  return { form, sent, button: form.locator('button[type="submit"]'), status: form.locator("#form-status") };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("double click: one request with a key, the button locked while sending", async ({ page }) => {
  const { sent, button } = await openForm(page, []);
  await button.dblclick();
  await expect(button).toBeDisabled();
  await page.waitForURL("**/success");
  expect(sent).toHaveLength(1);
  expect(sent[0].idempotencyKey).toMatch(UUID);
});

test("a retry of the same request keeps its key and eventId; a changed request gets new ones", async ({ page }) => {
  const fail: Answer = [502, { ok: false }];
  const { form, sent, button, status } = await openForm(page, [fail, fail, fail], "btn-allow");
  await button.click();
  await expect(status).toHaveText("Ошибка отправки. Попробуй позже.");
  await button.click();
  await expect(status).toHaveText("Ошибка отправки. Попробуй позже.");
  await form.locator('[name="name"]').fill("E2E Test 2");
  await button.click();
  await expect(status).toHaveText("Ошибка отправки. Попробуй позже.");
  expect(sent).toHaveLength(3);
  expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
  expect(sent[1].eventId).toBe(sent[0].eventId);
  expect(sent[0].eventId).toMatch(UUID);
  expect(sent[2].idempotencyKey).not.toBe(sent[0].idempotencyKey);
  expect(sent[2].eventId).not.toBe(sent[0].eventId);
});

test("a rejected key asks to reload; a request still in progress asks to wait", async ({ page }) => {
  const { button, status } = await openForm(page, [
    [400, { ok: false, error: "key" }],
    [409, { ok: false }],
  ]);
  await button.click();
  await expect(status).toHaveText("Форма устарела. Обнови страницу и отправь заявку ещё раз.");
  await button.click();
  await expect(status).toHaveText("Заявка уже отправляется. Подожди минуту и попробуй ещё раз.");
});

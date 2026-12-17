import { expect, test, type Page, type Route } from "@playwright/test";

// Form idempotency on the client (security-doctrine G1). The test answers /api/lead itself:
// no real lead is sent; each answer is [status, body] in order.
type Answer = [number, Record<string, unknown>] | "network down";
type Sent = { idempotencyKey?: string; eventId?: string; fbp?: string };

async function openForm(page: Page, answers: Answer[], banner: "btn-decline" | "btn-allow" = "btn-decline") {
  const sent: Sent[] = [];
  await page.route("**/api/lead", async (route: Route) => {
    sent.push(route.request().postDataJSON());
    const answer = answers.shift() ?? [200, { ok: true }];
    await new Promise((r) => setTimeout(r, 500)); // a request in flight, long enough to click again
    if (answer === "network down") await route.abort("internetdisconnected");
    else await route.fulfill({ status: answer[0], json: answer[1] });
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
  await expect(status).toHaveText("Заявка ещё отправляется. Попробуй ещё раз через несколько минут.");
});

test("a retry the server refuses as rate-limited says so; a retry of a sent lead shows success", async ({ page }) => {
  const { sent, button, status } = await openForm(page, ["network down", [429, { ok: false }], "network down"]);
  await button.click();
  await expect(status).toHaveText("Сеть недоступна. Попробуй позже.");
  await button.click();
  await expect(status).toHaveText("Слишком много попыток. Попробуй ещё раз позже.");
  await button.click();
  await expect(status).toHaveText("Сеть недоступна. Попробуй позже.");
  await button.click();
  await page.waitForURL("**/success");
  expect(new Set(sent.map((s) => s.idempotencyKey)).size).toBe(1);
});

test("lost answer (network down), then a retry: the same key, so the server answers instead of sending again", async ({ page }) => {
  const { sent, button, status } = await openForm(page, ["network down"]);
  await button.click();
  await expect(status).toHaveText("Сеть недоступна. Попробуй позже.");
  await button.click();
  await page.waitForURL("**/success");
  expect(sent).toHaveLength(2);
  expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
});

test("tracking data changing between a lost answer and the retry keeps the key", async ({ page }) => {
  const { sent, button, status } = await openForm(page, ["network down"], "btn-allow");
  await button.click();
  await expect(status).toHaveText("Сеть недоступна. Попробуй позже.");
  await page.evaluate(() => (document.cookie = "_fbp=fb.1.1.changed; path=/"));
  await button.click();
  await page.waitForURL("**/success");
  expect(sent[1].fbp).toBe("fb.1.1.changed");
  expect(sent[1].fbp).not.toBe(sent[0].fbp);
  expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
  expect(sent[1].eventId).toBe(sent[0].eventId);
});

test("a browser without crypto.randomUUID gets a clear message and sends nothing", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined });
  });
  const { sent, button, status } = await openForm(page, []);
  await button.click();
  await expect(status).toHaveText("Браузер устарел: обнови его или напиши на roman.derkach.business@gmail.com.");
  expect(sent).toHaveLength(0);
});

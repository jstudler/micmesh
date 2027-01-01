import { expect, test, type Page } from "@playwright/test";
import { collected, hostSession, joinGuest, openTab, record, turnOnFirstChannel, closeDevices } from "./helpers";

test.afterEach(closeDevices);

// Runs against the production build (`vite build` + `vite preview`), where the
// security headers from public/_headers apply. The dev server leaves them off.

function watchViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Permissions policy/i.test(message.text())) violations.push(message.text());
  });
  void page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.error(`Content Security Policy violation: ${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return violations;
}

test("pages are served with security headers", async ({ request }) => {
  for (const path of ["/", "/host", "/join/ABCDEF"]) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    const headers = response.headers();
    const csp = headers["content-security-policy"] ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("unsafe-eval");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["permissions-policy"]).toContain("microphone=(self)");
    expect(headers["x-frame-options"]).toBe("DENY");
  }
  const api = await request.get("/api/session/ZZZZZZ");
  expect(api.headers()["cache-control"]).toBe("no-store");
  expect(api.headers()["x-content-type-options"]).toBe("nosniff");
});

test("a full session works under the content security policy", async ({ browser }) => {
  test.setTimeout(240_000);
  const { host } = await hostSession(browser);
  const hostViolations = watchViolations(host);
  await host.reload();
  await expect(host.locator("#session-title")).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);

  const guest = await joinGuest(browser, host);
  const guestViolations = watchViolations(guest);
  await guest.reload();
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });

  await turnOnFirstChannel(host, "device-host");
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 3, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });

  // Mix preview loads an audio worklet; the meter only moves if it runs.
  await host.bringToFront();
  await openTab(host, "Mix");
  const panel = host.getByTestId("mix-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Play" }).click();
  await expect
    .poll(async () => Number(await panel.getByTestId("master-meter").getAttribute("data-peak")), { timeout: 15_000 })
    .toBeGreaterThan(0.001);
  await panel.getByRole("button", { name: "Pause" }).click();

  // Align runs its analysis in a module worker.
  await openTab(host, "Align");
  await expect(host.getByTestId("single-take-align")).toBeVisible();

  expect(hostViolations).toEqual([]);
  expect(guestViolations).toEqual([]);
});

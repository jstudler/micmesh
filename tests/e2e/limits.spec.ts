import { expect, test } from "@playwright/test";
import { LIMITED_ORIGIN as ORIGIN } from "./fixture";
import { connect, createSession, newKey, open } from "./ws";

// Runs against a server allowing 3 join attempts per address, then one per 10 minutes.

test("join attempts are limited, without telling an over-limit 'host' which codes exist", async () => {
  const hostKey = await newKey();
  const code = await createSession(ORIGIN, hostKey);
  const missing = code === "ZZZZZZ" ? "YYYYYY" : "ZZZZZZ";

  // Unknown codes use up the attempts.
  for (let attempt = 0; attempt < 3; attempt++) {
    const probe = await open(ORIGIN, missing, { role: "guest", key: (await newKey()).publicKey });
    await probe.closed;
    expect(probe.messages[0]).toMatchObject({ type: "error", code: "session-not-found" });
  }
  const guest = await open(ORIGIN, code, { role: "guest", key: (await newKey()).publicKey });
  await guest.closed;
  expect(guest.messages[0]).toMatchObject({ type: "error", code: "rate-limited" });

  // Claiming to be the host gets the same challenge for a real and a missing code…
  for (const target of [code, missing]) {
    const fake = await connect(ORIGIN, target, "host", await newKey());
    await fake.closed;
    expect(fake.messages.map((message) => message.type)).toEqual(["challenge", "error"]);
    expect(fake.messages[1]).toMatchObject({ code: "rate-limited" });
  }

  // …while the real host is never locked out of its session.
  const host = await connect(ORIGIN, code, "host", hostKey);
  await expect.poll(() => host.messages.map((message) => message.type)).toContain("welcome");
  host.ws.close();
});

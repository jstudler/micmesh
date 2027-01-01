import type { StatusReply } from "./routes";
import { getOfflineStatus, setOfflineStatus } from "./state";

const STATUS_TIMEOUT_MS = 10_000;
// This module is bundled into the app's entry chunk, so this is a file the
// service worker must have cached for the page to work offline.
const OWN_SCRIPT = new URL(import.meta.url).pathname;

function askWorker(worker: ServiceWorker): Promise<StatusReply | undefined> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(undefined), STATUS_TIMEOUT_MS);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      const reply = event.data as Partial<StatusReply> | null;
      resolve(
        reply && typeof reply.ready === "boolean" && Array.isArray(reply.urls)
          ? { version: String(reply.version), ready: reply.ready, urls: reply.urls.filter((url) => typeof url === "string") }
          : undefined,
      );
    };
    worker.postMessage({ type: "status" }, [channel.port2]);
  });
}

// Ready only when the worker controlling this page has every file of this build cached.
async function check() {
  const container = navigator.serviceWorker;
  const controller = container.controller;
  if (!controller) return;
  const reply = await askWorker(controller);
  if (!reply) return;
  if (!reply.urls.includes(OWN_SCRIPT)) setOfflineStatus("outdated");
  else if (reply.ready) setOfflineStatus("ready");
}

async function register() {
  const container = navigator.serviceWorker;
  if (getOfflineStatus() === "off") setOfflineStatus("preparing");
  let registration: ServiceWorkerRegistration;
  try {
    registration = await container.register("/sw.js", { scope: "/", updateViaCache: "none" });
  } catch (error) {
    // Offline, the update check fails but an installed worker keeps working.
    if (getOfflineStatus() !== "ready") {
      console.warn("Offline editing unavailable", error);
      setOfflineStatus("failed");
    }
    return;
  }
  const installing = registration.installing ?? registration.waiting;
  installing?.addEventListener("statechange", () => {
    if (installing.state === "activated") void check();
    if (installing.state !== "redundant" || getOfflineStatus() === "ready") return;
    if (registration.active) void check();
    else setOfflineStatus("failed");
  });
  if (registration.active && !installing) await check();
}

// Registers the service worker a few seconds after startup (production builds only).
export function startOffline(delayMs = 3000) {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => void check());
  // A page loaded through the worker (e.g. an offline reload) can be ready right away.
  if (navigator.serviceWorker.controller) void check();
  setTimeout(() => void register(), delayMs);
}

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  __resetFrontendSentryForTests,
  captureFrontendException,
  initFrontendSentry,
} from "./sentry";

type FakeSentryModule = {
  init: ReturnType<typeof vi.fn>;
  captureException: ReturnType<typeof vi.fn>;
  captureReactException: ReturnType<typeof vi.fn>;
};

function makeFakeSentry(): FakeSentryModule {
  return {
    init: vi.fn(),
    captureException: vi.fn(() => "evt-id"),
    captureReactException: vi.fn(() => "react-evt-id"),
  };
}

function dispatchErrorEvent(err: Error) {
  const suppressJsdom = (ev: Event) => ev.preventDefault();
  window.addEventListener("error", suppressJsdom);
  try {
    window.dispatchEvent(new ErrorEvent("error", { error: err, message: err.message, cancelable: true }));
  } finally {
    window.removeEventListener("error", suppressJsdom);
  }
}

describe("Lazy Frontend Sentry (buffer/flush + unconfigured no-op)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    __resetFrontendSentryForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetFrontendSentryForTests();
  });

  it("loads nothing and sends nothing when VITE_SENTRY_DSN is not configured", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "");
    const fakeSdk = makeFakeSentry();
    const loader = vi.fn(async () => fakeSdk as unknown as typeof import("@sentry/react"));
    __resetFrontendSentryForTests(loader);

    const initialized = await initFrontendSentry();
    expect(initialized).toBe(false);
    expect(loader).not.toHaveBeenCalled();

    // Dispatch runtime errors and call captureFrontendException -> still nothing loaded or sent
    dispatchErrorEvent(new Error("Boot crash without DSN"));
    const eventId = await captureFrontendException(new Error("Manual crash without DSN"));
    expect(eventId).toBeUndefined();
    expect(loader).not.toHaveBeenCalled();
    expect(fakeSdk.init).not.toHaveBeenCalled();
    expect(fakeSdk.captureException).not.toHaveBeenCalled();
    expect(fakeSdk.captureReactException).not.toHaveBeenCalled();
  });

  it("buffers window errors, unhandled rejections, and React errors thrown BEFORE Sentry loads and flushes all of them once loaded", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://public@sentry.example.com/42");
    vi.stubEnv("VITE_SENTRY_ENVIRONMENT", "staging");

    const fakeSdk = makeFakeSentry();
    let resolveLoader!: (mod: typeof import("@sentry/react")) => void;
    const loader = vi.fn(
      () =>
        new Promise<typeof import("@sentry/react")>((resolve) => {
          resolveLoader = resolve;
        })
    );
    __resetFrontendSentryForTests(loader);

    // Kick off lazy load (SDK chunk still downloading)
    const initPromise = initFrontendSentry();
    expect(loader).toHaveBeenCalledTimes(1);
    expect(fakeSdk.init).not.toHaveBeenCalled();

    // 1. Synchronous window error thrown while Sentry chunk is still in-flight
    const err1 = new Error("Pre-load window error");
    dispatchErrorEvent(err1);

    // 2. Unhandled promise rejection while Sentry chunk is still in-flight
    const err2 = new Error("Pre-load unhandled rejection");
    const rejEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
    Object.defineProperty(rejEvent, "reason", { value: err2 });
    window.dispatchEvent(rejEvent);

    // 3. React ErrorBoundary captureFrontendException while Sentry chunk is still in-flight
    const err3 = new Error("Pre-load React boundary error");
    const capturePromise = captureFrontendException(err3, { componentStack: "\n  at Invoices" });

    // Nothing sent yet while SDK is still loading
    expect(fakeSdk.captureException).not.toHaveBeenCalled();
    expect(fakeSdk.captureReactException).not.toHaveBeenCalled();

    // Finish loading the lazy Sentry chunk
    resolveLoader(fakeSdk as unknown as typeof import("@sentry/react"));
    const ready = await initPromise;
    await capturePromise;

    expect(ready).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(fakeSdk.init).toHaveBeenCalledTimes(1);
    expect(fakeSdk.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn: "https://public@sentry.example.com/42",
        environment: "staging",
        sendDefaultPii: false,
      })
    );

    // All 3 pre-load errors were flushed in exact FIFO order!
    expect(fakeSdk.captureException).toHaveBeenCalledTimes(2);
    expect(fakeSdk.captureException).toHaveBeenNthCalledWith(1, err1);
    expect(fakeSdk.captureException).toHaveBeenNthCalledWith(2, err2);
    expect(fakeSdk.captureReactException).toHaveBeenCalledTimes(1);
    expect(fakeSdk.captureReactException).toHaveBeenCalledWith(err3, {
      componentStack: "\n  at Invoices",
    });

    // Post-load: early listeners were detached (no duplicate capture), and direct capture works immediately
    dispatchErrorEvent(new Error("After-load window event"));
    expect(fakeSdk.captureException).toHaveBeenCalledTimes(2);

    const err4 = new Error("Post-load manual error");
    const id = await captureFrontendException(err4);
    expect(id).toBe("evt-id");
    expect(fakeSdk.captureException).toHaveBeenCalledTimes(3);
    expect(fakeSdk.captureException).toHaveBeenNthCalledWith(3, err4);
  });
});

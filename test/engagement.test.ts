import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { trackEngagement } from "../src/client";
import { engagementBand } from "../src/events";

// A stand-in browser: a document and a window that are event targets, a
// visibility state the test flips, and a clock the test moves.
class FakeDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  prerendering = false;
  referrer = "";
}

const globals = globalThis as unknown as Record<string, unknown>;
const KEYS = [
  "document",
  "location",
  "navigator",
  "addEventListener",
  "performance",
] as const;

describe("trackEngagement", () => {
  let saved: Record<string, PropertyDescriptor | undefined>;
  let doc: FakeDocument;
  let win: EventTarget;
  let now: number;
  let sent: unknown[];
  let stop: () => void;

  const set = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { configurable: true, value });

  const hide = () => {
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const pageEvent = (type: string, persisted: boolean) => {
    const event = new Event(type) as Event & { persisted: boolean };
    Object.defineProperty(event, "persisted", { value: persisted });
    win.dispatchEvent(event);
  };
  const bands = () =>
    sent.map((body) => (body as { props: { seconds: string } }).props.seconds);

  beforeEach(() => {
    saved = Object.fromEntries(
      KEYS.map((key) => [
        key,
        Object.getOwnPropertyDescriptor(globalThis, key),
      ]),
    );
    doc = new FakeDocument();
    win = new EventTarget();
    now = 0;
    sent = [];
    set("document", doc);
    set("location", { pathname: "/projects/42", search: "" });
    set("navigator", {
      sendBeacon: (_url: string, data: Blob) => {
        void data.text().then((text) => sent.push(JSON.parse(text)));
        return true;
      },
    });
    set("addEventListener", win.addEventListener.bind(win));
    set("performance", { now: () => now });
  });

  afterEach(() => {
    stop?.();
    for (const key of KEYS) {
      const descriptor = saved[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globals, key);
    }
  });

  test("sends the visible time's band once, when the page is hidden", async () => {
    stop = trackEngagement();
    now = 42_000;
    hide();
    pageEvent("pagehide", false);
    await Bun.sleep(5);
    expect(sent).toEqual([
      {
        name: "page_engaged",
        props: { seconds: "30-120" },
        path: "/projects/42",
      },
    ]);
  });

  test("sends on pagehide when no visibilitychange came first", async () => {
    stop = trackEngagement();
    now = 3_000;
    pageEvent("pagehide", false);
    await Bun.sleep(5);
    expect(bands()).toEqual(["0-5"]);
  });

  test("a page opened in a background tab counts only its visible time", async () => {
    doc.visibilityState = "hidden";
    stop = trackEngagement();
    now = 60_000;
    show();
    now = 70_000;
    hide();
    await Bun.sleep(5);
    expect(bands()).toEqual(["5-30"]);
  });

  test("a prerendered page starts timing when it is shown", async () => {
    doc.prerendering = true;
    stop = trackEngagement();
    now = 100_000;
    doc.prerendering = false;
    doc.dispatchEvent(new Event("prerenderingchange"));
    now = 101_000;
    hide();
    await Bun.sleep(5);
    expect(bands()).toEqual(["0-5"]);
  });

  test("a page restored from the back/forward cache is timed afresh", async () => {
    stop = trackEngagement();
    now = 10_000;
    hide();
    pageEvent("pagehide", true);
    now = 20_000;
    doc.visibilityState = "visible";
    pageEvent("pageshow", true);
    now = 1_000_000;
    hide();
    await Bun.sleep(5);
    expect(bands()).toEqual(["5-30", "600+"]);
  });

  test("a second call while armed doesn't time the page twice", async () => {
    stop = trackEngagement();
    expect(trackEngagement()).toBe(stop);
    now = 8_000;
    hide();
    await Bun.sleep(5);
    expect(bands()).toEqual(["5-30"]);
  });

  test("stop removes every listener", async () => {
    stop = trackEngagement();
    stop();
    now = 8_000;
    hide();
    pageEvent("pagehide", false);
    await Bun.sleep(5);
    expect(sent).toEqual([]);
  });

  test("never throws without a document", () => {
    Reflect.deleteProperty(globals, "document");
    expect(() => {
      stop = trackEngagement();
    }).not.toThrow();
  });
});

describe("engagementBand", () => {
  test("puts each edge in the band above it", () => {
    expect(engagementBand(0)).toBe("0-5");
    expect(engagementBand(4_999)).toBe("0-5");
    expect(engagementBand(5_000)).toBe("5-30");
    expect(engagementBand(29_999)).toBe("5-30");
    expect(engagementBand(30_000)).toBe("30-120");
    expect(engagementBand(120_000)).toBe("120-600");
    expect(engagementBand(600_000)).toBe("600+");
  });
});

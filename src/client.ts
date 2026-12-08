// Browser half: one beacon per call, for interactions that never reach the
// server. Stores nothing in the browser; the server attributes and anonymises
// each beacon, and drops any event name or prop it hasn't allow-listed.

import {
  type ClientEventName,
  type EventRegistry,
  engagementBand,
  type PropsOf,
} from "./events";

export type { ClientEventName } from "./events";

export type ClientProps = Record<string, string | number | boolean>;

export interface SendOptions {
  /** Where the site mounted the events handler. Default "/api/events". */
  endpoint?: string;
}

const CONTENT_TYPE = "text/plain;charset=UTF-8";

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign"] as const;

interface Attribution {
  utm?: Record<string, string>;
  referrer?: string;
}

// A beacon's own URL carries no campaign and its Referer is the page itself,
// so the page's UTM parameters and referrer travel in the body instead. Both
// are re-sanitised server-side; nothing here is trusted.
const attribution = (): Attribution => {
  const out: Attribution = {};
  try {
    const params = new URLSearchParams(location.search ?? "");
    const utm: Record<string, string> = {};
    for (const key of UTM_KEYS) {
      const value = params.get(key);
      if (value) utm[key] = value;
    }
    if (Object.keys(utm).length > 0) out.utm = utm;
  } catch {
    // No location, or an unparseable query string: send no campaign.
  }
  try {
    if (document.referrer) out.referrer = document.referrer;
  } catch {
    // No document: send no referrer.
  }
  return out;
};

export function send(
  name: string,
  props: ClientProps = {},
  options: SendOptions = {},
): void {
  try {
    const endpoint = options.endpoint ?? "/api/events";
    const body = JSON.stringify({
      name,
      props,
      path: location.pathname,
      ...attribution(),
    });
    // text/plain keeps both requests CORS-simple; the endpoint ignores Content-Type.
    const blob = new Blob([body], { type: CONTENT_TYPE });
    try {
      if (navigator.sendBeacon?.(endpoint, blob)) return;
    } catch {
      // A throwing or missing sendBeacon falls through to fetch.
    }
    void fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": CONTENT_TYPE },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Analytics must never break the page.
  }
}

export interface Client<E extends EventRegistry> {
  send<N extends ClientEventName<E>>(name: N, props?: PropsOf<E[N]>): void;
}

/**
 * `send`, checked against the site's registry. An unknown name, a
 * `source: "server"` event or a prop outside its allow-list fails typecheck
 * instead of being dropped silently by the endpoint.
 *
 *   // analytics.events.ts — safe to import in the browser
 *   import { defineEvents } from "@alexpricedev/billet-analytics/events";
 *   export const EVENTS = defineEvents({
 *     cta_click: { source: "client", props: { id: ["hero", "pricing"] } },
 *   });
 *
 *   // in the browser
 *   import { createClient } from "@alexpricedev/billet-analytics/client";
 *   const analytics = createClient<typeof EVENTS>();
 *   analytics.send("cta_click", { id: "hero" });
 */
export const createClient = <E extends EventRegistry>(
  options: SendOptions = {},
): Client<E> => ({
  send: (name, props) => send(name, (props ?? {}) as ClientProps, options),
});

let stopEngagement: (() => void) | null = null;

/**
 * Report how long this page was visible, once, as a `page_engaged` beacon
 * carrying a band (`"0-5"` … `"600+"` seconds). Call it once per page load;
 * a second call while it is armed returns the same stop function rather than
 * timing the page twice.
 *
 * Only visible time counts: a background tab isn't reading. The beacon goes
 * when the page is first hidden — a tab switch, a navigation, a close — which
 * is the last moment a mobile browser reliably runs script, so time spent
 * after a reader returns to the tab is not counted. A page restored from the
 * back/forward cache is a new view and is timed afresh.
 *
 * A crawler that doesn't run JavaScript never sends one, and one that does
 * mostly leaves inside five seconds, which is what the report's `engagedFrom`
 * option leans on.
 */
export const trackEngagement = (options: SendOptions = {}): (() => void) => {
  if (stopEngagement) return stopEngagement;
  try {
    let visibleMs = 0;
    let since: number | null = null;
    let sent = false;

    const showing = () =>
      document.visibilityState === "visible" &&
      !(document as { prerendering?: boolean }).prerendering;
    const resume = () => {
      if (!sent && since === null && showing()) since = performance.now();
    };
    const pause = () => {
      if (since !== null) visibleMs += performance.now() - since;
      since = null;
    };
    const flush = () => {
      if (sent) return;
      pause();
      sent = true;
      send("page_engaged", { seconds: engagementBand(visibleMs) }, options);
    };

    const onVisibility = () =>
      document.visibilityState === "hidden" ? flush() : resume();
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      visibleMs = 0;
      since = null;
      sent = false;
      resume();
    };

    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("visibilitychange", onVisibility, { signal });
    document.addEventListener("prerenderingchange", resume, { signal });
    addEventListener("pagehide", flush, { signal });
    addEventListener("pageshow", onShow, { signal });
    resume();

    stopEngagement = () => {
      controller.abort();
      stopEngagement = null;
    };
    return stopEngagement;
  } catch {
    // Analytics must never break the page.
    return () => {};
  }
};

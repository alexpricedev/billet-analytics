# Changelog

All notable changes to this project are documented here. This project adheres to [Semantic Versioning](https://semver.org/).

## [0.4.0]

Added

- Time on page. `trackEngagement()` from `./client` times how long a page is visible and, when it is first hidden, sends one `page_engaged` beacon carrying a band of seconds: `"0-5"`, `"5-30"`, `"30-120"`, `"120-600"` or `"600+"`. A band, so no duration or timestamp leaves the browser; nothing is stored there.
- `page_engaged` is a built-in client event (label "Time on page"), accepted by the endpoint whatever a site registers.
- `report.engagement(period)`: every band in order, with zeros.
- `engagedFrom` on `kpis`, `timeSeries` (third argument) and `breakdown`: from that instant, count only visitors with a page of five seconds or more that day. Catches the crawlers the user-agent check can't — they don't run JavaScript, or they leave at once. `kpis`' named `counts` are never filtered.
- `report.firstSeen(name)`: the hour an event was first stored, so `engagedFrom` can start when the beacon did.
- `ENGAGEMENT_BANDS`, `ENGAGEMENT_BAND_LABELS`, `BOUNCE_BAND` and `engagementBand(ms)`.

Breaking changes

- A site registry that defines its own `page_engaged` now throws at `createAnalytics`, as any built-in name does. Rename it.

## [0.3.0]

Added

- Event labels: an `EventSpec` takes an optional `label`, the human-readable name a report shows — `{ source: "server", label: "Signup requested" }`. Presentation only: the name is still the key a beacon sends and the column stores, so a label can change without a migration or touching stored rows. Leave it out and the name is humanised (`cta_click` → "Cta click").
- `createLexicon(registry)` and `humanizeEventName(name)` from `./events`, and `analytics.lexicon`: the whole name → display-name mapping, built-ins included (`page_view` → "Page view"). A name that has left the registry still resolves, humanised, so reports of older rows don't show raw identifiers.
- The four built-in events carry labels.

Changed

- `report.eventTallies()` returns `{ name, label, sources, count, visitors }`: `name` is the stored identifier and `label` its display name. Code that read `.label` as the raw name should read `.name`.

## [0.2.0]

Added

- `createClient<typeof EVENTS>()` in `./client`: a `send` checked against the registry, so an unknown name, a `source: "server"` event or a prop outside its allow-list fails typecheck instead of being dropped in silence.
- `./events` entry point, exporting `defineEvents` and the registry types with nothing imported from Bun, so the registry can be shared with a browser bundle.
- `onDrop(reason, req)` config. Every dropped client event — refused by the endpoint, or dropped later as a bot, an excluded caller or an unregistered name — reports why. Default: `console.warn`, off under `NODE_ENV` `production` and `test`.
- Client events carry attribution. Each beacon sends the page's `utm_source`, `utm_medium`, `utm_campaign` and `document.referrer`, sanitised server-side exactly as a page view's are, so a click can be tied to the campaign that brought the visitor without joining on `visitor_hash` and day.
- `report.eventSeries(period, name, unit)`: a per-event time series on the same buckets as `timeSeries`.
- `report.breakdown(period, { prop: "id" }, { event })`: group an event by one of its own props.
- `hostFromReferrer` and `utmValue` are exported alongside the other pure helpers.

Changed

- The tests refuse to run unless `DATABASE_URL` names a database ending in `-test`; they drop and recreate both tables.
- The daily salt lookup falls back to the salt it just offered if the row disappears between the insert and the select, instead of throwing the event away.

## [0.1.0]

- Initial release: `createAnalytics`
  with a typed event registry (`defineEvents`), automatic request capture, `track`,
  the `/api/events` beacon handler, the client `send()` helper, the `analytics_event`
  and `analytics_salt` migration, retention purge, and a small read side (KPIs, daily
  or weekly series, one-dimension breakdowns, event tallies).

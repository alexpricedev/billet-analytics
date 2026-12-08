import type { SQL } from "bun";
import {
  BOUNCE_BAND,
  ENGAGEMENT_BANDS,
  type EngagementBand,
  humanizeEventName,
} from "./events";

// The read side: a few plain queries a site can build its own report on. No
// rendering. Visitor hashes rotate daily, so "visitors" over a range is the
// sum of daily uniques, the same number Plausible-style tools report.

export interface Period {
  /** Inclusive. */
  from: Date;
  /** Exclusive. */
  to: Date;
}

export interface EngagedOptions {
  /**
   * From this instant, count only visitors who stayed on at least one page for
   * five seconds or more (a `page_engaged` beacon above the bounce band, sent
   * the same day). Before it, every visitor counts, so a site can pass the
   * moment it started sending beacons (`firstSeen("page_engaged")`) and keep
   * its older days. Leave it out to count everyone.
   */
  engagedFrom?: Date | null;
}

export interface EngagementRow {
  band: EngagementBand;
  /** Pages left in this band. */
  count: number;
  /** Daily-unique visitors who left a page in this band. */
  visitors: number;
}

export interface Kpis {
  visitors: number;
  pageViews: number;
  /** Every event in the period, page views included. */
  events: number;
  /** Count per event name asked for in `events`; 0 when none happened. */
  counts: Record<string, number>;
}

export interface SeriesPoint {
  /** The local date the bucket starts on, YYYY-MM-DD. */
  bucket: string;
  visitors: number;
  pageViews: number;
}

export interface Tally {
  label: string;
  count: number;
  visitors: number;
}

export interface EventTally extends Tally {
  /** The event's name as it is stored, e.g. "signup_requested". */
  name: string;
  /** The event's display name, e.g. "Signup requested". */
  label: string;
  /** Every source the event arrived from, e.g. "server" or "client, server". */
  sources: string;
}

export interface EventSeriesPoint {
  /** The local date the bucket starts on, YYYY-MM-DD. */
  bucket: string;
  count: number;
  visitors: number;
}

/** Group by one of an event's props instead of a column, e.g. `{ prop: "id" }`. */
export interface PropDimension {
  prop: string;
}

// Props are free-form keys, so the key is checked before it is used, even
// though it is bound as a parameter rather than spliced into the SQL.
const PROP_KEY = /^[a-z0-9_]{1,40}$/i;

export const DIMENSIONS = [
  "route",
  "referrer_host",
  "device",
  "browser",
  "utm_source",
  "utm_medium",
  "utm_campaign",
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

export interface BreakdownOptions extends EngagedOptions {
  /** Default "page_view". */
  event?: string;
  /** Default 10. */
  limit?: number;
}

const iso = (date: Date): string => date.toISOString();

export const createReport = (
  db: SQL,
  timeZone: string,
  /**
   * Event name → display name, from `createLexicon`. A name that has since
   * left the registry still resolves, by being humanised.
   */
  lexicon: Readonly<Record<string, string>> = {},
) => {
  const labelFor = (name: string): string =>
    lexicon[name] ?? humanizeEventName(name);

  // The clause every read that honours `engagedFrom` adds: an event before the
  // cutoff counts, and one after it counts only if its visitor (a daily hash)
  // sent a page_engaged beacon above the bounce band in the period.
  const engaged = ({ from, to }: Period, { engagedFrom }: EngagedOptions) =>
    engagedFrom
      ? db`AND (occurred_at < ${iso(engagedFrom)} OR visitor_hash IN (
          SELECT visitor_hash FROM analytics_event
          WHERE name = 'page_engaged' AND props->>'seconds' <> ${BOUNCE_BAND}
            AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        ))`
      : db``;

  const kpis = async (
    { from, to }: Period,
    options: { events?: readonly string[] } & EngagedOptions = {},
  ): Promise<Kpis> => {
    const [row] = await db`
      SELECT
        count(DISTINCT visitor_hash)::int AS visitors,
        count(*) FILTER (WHERE name = 'page_view')::int AS page_views,
        count(*)::int AS events
      FROM analytics_event
      WHERE occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        ${engaged({ from, to }, options)}
    `;
    const r = row as { visitors: number; page_views: number; events: number };

    const names = [...new Set(options.events ?? [])];
    const counts: Record<string, number> = Object.fromEntries(
      names.map((name) => [name, 0]),
    );
    if (names.length > 0) {
      const rows = await db`
        SELECT name, count(*)::int AS count
        FROM analytics_event
        WHERE name IN ${db(names)}
          AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        GROUP BY name
      `;
      for (const { name, count } of rows as { name: string; count: number }[]) {
        counts[name] = count;
      }
    }

    return {
      visitors: r.visitors,
      pageViews: r.page_views,
      events: r.events,
      counts,
    };
  };

  // Buckets are local dates in the configured zone, with empty days filled in
  // so a chart has one point per day (or ISO week).
  const timeSeries = async (
    { from, to }: Period,
    unit: "day" | "week" = "day",
    options: EngagedOptions = {},
  ): Promise<SeriesPoint[]> => {
    const rows = await db`
      WITH buckets AS (
        SELECT generate_series(
          date_trunc(${unit}, ${iso(from)}::timestamptz AT TIME ZONE ${timeZone}),
          date_trunc(${unit}, (${iso(to)}::timestamptz - interval '1 microsecond') AT TIME ZONE ${timeZone}),
          ('1 ' || ${unit})::interval
        ) AS bucket
      ),
      counts AS (
        SELECT
          date_trunc(${unit}, occurred_at AT TIME ZONE ${timeZone}) AS bucket,
          count(DISTINCT visitor_hash)::int AS visitors,
          count(*) FILTER (WHERE name = 'page_view')::int AS page_views
        FROM analytics_event
        WHERE occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
          ${engaged({ from, to }, options)}
        GROUP BY 1
      )
      SELECT to_char(b.bucket, 'YYYY-MM-DD') AS bucket,
             coalesce(c.visitors, 0)::int AS visitors,
             coalesce(c.page_views, 0)::int AS page_views
      FROM buckets b LEFT JOIN counts c USING (bucket)
      ORDER BY b.bucket
    `;
    return (
      rows as { bucket: string; visitors: number; page_views: number }[]
    ).map((r) => ({
      bucket: r.bucket,
      visitors: r.visitors,
      pageViews: r.page_views,
    }));
  };

  // Buckets as above, but one event's count and uniques rather than visits.
  const eventSeries = async (
    { from, to }: Period,
    name: string,
    unit: "day" | "week" = "day",
  ): Promise<EventSeriesPoint[]> => {
    const rows = await db`
      WITH buckets AS (
        SELECT generate_series(
          date_trunc(${unit}, ${iso(from)}::timestamptz AT TIME ZONE ${timeZone}),
          date_trunc(${unit}, (${iso(to)}::timestamptz - interval '1 microsecond') AT TIME ZONE ${timeZone}),
          ('1 ' || ${unit})::interval
        ) AS bucket
      ),
      counts AS (
        SELECT
          date_trunc(${unit}, occurred_at AT TIME ZONE ${timeZone}) AS bucket,
          count(*)::int AS count,
          count(DISTINCT visitor_hash)::int AS visitors
        FROM analytics_event
        WHERE name = ${name}
          AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        GROUP BY 1
      )
      SELECT to_char(b.bucket, 'YYYY-MM-DD') AS bucket,
             coalesce(c.count, 0)::int AS count,
             coalesce(c.visitors, 0)::int AS visitors
      FROM buckets b LEFT JOIN counts c USING (bucket)
      ORDER BY b.bucket
    `;
    return [...rows] as EventSeriesPoint[];
  };

  const propBreakdown = async (
    { from, to }: Period,
    key: string,
    options: BreakdownOptions = {},
  ): Promise<Tally[]> => {
    if (!PROP_KEY.test(key)) {
      throw new Error(`billet-analytics: unusable prop key "${key}"`);
    }
    const rows = await db`
      SELECT props->>${key} AS label, count(*)::int AS count,
             count(DISTINCT visitor_hash)::int AS visitors
      FROM analytics_event
      WHERE name = ${options.event ?? "page_view"} AND props->>${key} IS NOT NULL
        AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        ${engaged({ from, to }, options)}
      GROUP BY 1 ORDER BY visitors DESC, count DESC, label
      LIMIT ${options.limit ?? 10}
    `;
    return [...rows] as Tally[];
  };

  const breakdown = async (
    period: Period,
    dimension: Dimension | PropDimension,
    options: BreakdownOptions = {},
  ): Promise<Tally[]> => {
    if (typeof dimension === "object") {
      return propBreakdown(period, dimension.prop, options);
    }
    const { from, to } = period;
    // The column comes from a closed list, never from input.
    if (!DIMENSIONS.includes(dimension)) {
      throw new Error(`billet-analytics: unknown dimension "${dimension}"`);
    }
    const column = db(dimension);
    const rows = await db`
      SELECT ${column} AS label, count(*)::int AS count,
             count(DISTINCT visitor_hash)::int AS visitors
      FROM analytics_event
      WHERE name = ${options.event ?? "page_view"} AND ${column} IS NOT NULL
        AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
        ${engaged({ from, to }, options)}
      GROUP BY 1 ORDER BY visitors DESC, count DESC, label
      LIMIT ${options.limit ?? 10}
    `;
    return [...rows] as Tally[];
  };

  const eventTallies = async ({ from, to }: Period): Promise<EventTally[]> => {
    const rows = await db`
      SELECT name,
             string_agg(DISTINCT source, ', ' ORDER BY source) AS sources,
             count(*)::int AS count,
             count(DISTINCT visitor_hash)::int AS visitors
      FROM analytics_event
      WHERE occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
      GROUP BY name ORDER BY count DESC, name
    `;
    return (rows as Omit<EventTally, "label">[]).map((row) => ({
      ...row,
      label: labelFor(row.name),
    }));
  };

  // Every band, in order, with zeros: a histogram has no missing bars.
  const engagement = async ({ from, to }: Period): Promise<EngagementRow[]> => {
    const rows = (await db`
      SELECT props->>'seconds' AS band, count(*)::int AS count,
             count(DISTINCT visitor_hash)::int AS visitors
      FROM analytics_event
      WHERE name = 'page_engaged'
        AND occurred_at >= ${iso(from)} AND occurred_at < ${iso(to)}
      GROUP BY 1
    `) as { band: string; count: number; visitors: number }[];
    return ENGAGEMENT_BANDS.map((band) => {
      const row = rows.find((r) => r.band === band);
      return { band, count: row?.count ?? 0, visitors: row?.visitors ?? 0 };
    });
  };

  // The hour an event was first stored, or null if it never was. Hours, not
  // instants: that is all `occurred_at` holds.
  const firstSeen = async (name: string): Promise<Date | null> => {
    const [row] = await db`
      SELECT min(occurred_at) AS first FROM analytics_event WHERE name = ${name}
    `;
    const first = (row as { first: Date | string | null } | undefined)?.first;
    return first ? new Date(first) : null;
  };

  return {
    kpis,
    timeSeries,
    eventSeries,
    breakdown,
    eventTallies,
    engagement,
    firstSeen,
  };
};

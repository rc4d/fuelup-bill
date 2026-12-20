/**
 * Extract petrol/diesel price JSON from Shriram Finance city pages.
 *
 * Server-only module (.server.ts prevents Vite from bundling it into the client).
 * Uses only Web-standard APIs (fetch, AbortController, URL) so it runs cleanly
 * on both Node.js and Cloudflare Workers.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OtherCityPrice {
  city: string;
  petrol_today: number;
  petrol_yesterday: number;
  change: number;
}

export interface HistoryEntry {
  date: string; // ISO yyyy-mm-dd
  date_raw: string; // dd/mm/yyyy as shown on the page
  petrol_price: number;
  change: number;
}

export interface PetrolPriceData {
  city: string;
  city_slug: string;
  source_url: string;
  currency: "INR";
  unit: "per litre";
  updated_on: string | null; // ISO yyyy-mm-dd
  updated_on_raw: string | null;
  petrol: {
    today: number;
    yesterday: number | null;
    change: number | null;
  };
  diesel: {
    today: number | null;
    petrol_minus_diesel: number | null;
  };
  other_cities: OtherCityPrice[];
  last_10_days: HistoryEntry[];
  fetched_at: string; // ISO timestamp, UTC
}

const BASE_URL = "https://www.shriramfinance.in/petrol-price-in-{slug}";
const NUM = String.raw`-?\d+(?:\.\d+)?`;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// ---------------------------------------------------------------------------
// Slug / URL helpers
// ---------------------------------------------------------------------------

/** Accept 'Navi Mumbai', 'navi-mumbai', or a full page URL -> slug. */
export function slugify(value: string): string {
  let v = value.trim();
  if (/^https?:\/\//i.test(v)) {
    const path = new URL(v).pathname.replace(/\/+$/, "");
    v = path.split("/").pop() ?? "";
  }
  v = v.toLowerCase();
  v = v.replace(/^petrol-price-in-/, "");
  v = v.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!v) throw new Error(`Could not derive a city slug from ${value}`);
  return v;
}

export function cityUrl(slug: string): string {
  return BASE_URL.replace("{slug}", slug);
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export async function fetchHtml(
  url: string,
  timeoutSeconds = 20,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  let resp: Response;
  try {
    resp = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-IN,en;q=0.9",
      },
      signal: controller.signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`Timed out fetching ${url}`);
    }
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`Network error fetching ${url}: ${message}`);
  } finally {
    clearTimeout(timer);
  }
  if (resp.status === 404) {
    throw new Error(
      `404 for ${url} — the city slug probably does not exist ` +
        "on the site (check the spelling used in their URL).",
    );
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return resp.text();
}

// ---------------------------------------------------------------------------
// HTML -> text lines
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rupee: "₹",
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (whole: string, body: string): string => {
      if (body.startsWith("#")) {
        const code =
          body[1] === "x" || body[1] === "X"
            ? parseInt(body.slice(2), 16)
            : parseInt(body.slice(1), 10);
        return Number.isNaN(code) ? whole : String.fromCodePoint(code);
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    },
  );
}

export function htmlToLines(html: string): string[] {
  let text = html;
  // Drop non-visible blocks entirely.
  text = text.replace(
    /<(script|style|noscript|svg|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    "\n",
  );
  // Table cells become pipe-separated, block tags become newlines.
  text = text.replace(/<\/?(td|th)\b[^>]*>/gi, " | ");
  text = text.replace(
    /<\/?(p|div|section|article|header|footer|main|h[1-6]|li|tr|table|ul|ol|br|title)\b[^>]*>/gi,
    "\n",
  );
  // Strip every remaining tag, then decode entities.
  text = decodeEntities(text.replace(/<[^>]+>/g, " "));

  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/\s+/g, " ").replace(/^[\s|]+|[\s|]+$/g, "");
    line = line.replace(/(\|\s*)+/g, "| ").replace(/^[\s|]+|[\s|]+$/g, "");
    if (line) lines.push(line);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function findHeading(lines: string[], needle: string): number | null {
  const n = needle.toLowerCase();
  const idx = lines.findIndex((line) => line.toLowerCase().includes(n));
  return idx === -1 ? null : idx;
}

function rowsAfter(
  lines: string[],
  start: number | null,
  pattern: RegExp,
  maxRows: number,
  window = 40,
): RegExpMatchArray[] {
  const rows: RegExpMatchArray[] = [];
  if (start === null) return rows;
  for (const line of lines.slice(start + 1, start + 1 + window)) {
    const m = line.match(pattern);
    if (m) {
      rows.push(m);
      if (rows.length >= maxRows) break;
    }
  }
  return rows;
}

function numericValue(line: string): number | null {
  const cleaned = line.replace(/[₹*▲▼↑↓+]/g, "").trim();
  return new RegExp(`^${NUM}$`).test(cleaned) ? parseFloat(cleaned) : null;
}

function numericTripleAfter(
  lines: string[],
  start: number | null,
  window = 25,
): [number, number, number] | null {
  // Fallback for div-based tables: three numeric-only lines in a row.
  if (start === null) return null;
  const segment = lines.slice(start + 1, start + 1 + window);
  for (let i = 0; i + 2 < segment.length; i++) {
    const a = numericValue(segment[i] ?? "");
    const b = numericValue(segment[i + 1] ?? "");
    const c = numericValue(segment[i + 2] ?? "");
    if (a !== null && b !== null && c !== null) return [a, b, c];
  }
  return null;
}

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

function parseUpdatedOn(text: string): [string | null, string | null] {
  const m = text.match(/Updated on:\s*(.+?)(?:\s*\*T&C|\n|$)/);
  if (!m || m[1] === undefined) return [null, null];
  const raw = m[1].trim();
  const named = raw.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})/);
  if (named) {
    const month = MONTHS[(named[2] ?? "").toLowerCase()];
    if (month !== undefined) {
      const iso = `${named[3]}-${String(month).padStart(2, "0")}-${(named[1] ?? "").padStart(2, "0")}`;
      return [raw, iso];
    }
  }
  const numeric = raw.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (numeric) return [raw, `${numeric[3]}-${numeric[2]}-${numeric[1]}`];
  return [raw, null];
}

export function parseHtml(
  html: string,
  slug: string,
  sourceUrl: string | null = null,
): PetrolPriceData {
  const lowered = html.toLowerCase();
  if (
    lowered.includes("i'm not a robot") ||
    lowered.includes("complete the security check")
  ) {
    throw new Error(
      "Got a bot/security check page instead of the price page. " +
        "The upstream site may be challenging this server's IP.",
    );
  }

  const lines = htmlToLines(html);
  const text = lines.join("\n");

  // --- current price (the headline number) ---
  let m = text.match(
    new RegExp(
      String.raw`Current Petrol Price Per Liter[^0-9-]{0,40}₹?\s*(${NUM})`,
      "i",
    ),
  );
  if (!m) {
    m = text.match(
      new RegExp(String.raw`current petrol price in .+? is ₹\s*(${NUM})`, "i"),
    );
  }
  if (!m || m[1] === undefined) {
    throw new Error(
      "Could not find the current petrol price in the page. " +
        "The slug may be wrong, the page structure may have changed, " +
        "or an unreplaced CMS token (*#1ltPetrolRate*#) was served.",
    );
  }
  const currentPrice = parseFloat(m[1]);

  const [updatedRaw, updatedIso] = parseUpdatedOn(text);

  // --- city name ---
  const cityMatch = text.match(/Petrol Price \(Today & Yesterday\) in (.+)/);
  const cityName =
    cityMatch?.[1]?.trim() ??
    slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  const rowPat = new RegExp(
    String.raw`^₹?\s*(${NUM})\s*\|\s*₹?\s*(${NUM})\s*\|\s*[₹▲▼↑↓+]?\s*(${NUM})$`,
  );

  // --- today / yesterday ---
  let today: number | null = null;
  let yesterday: number | null = null;
  let change: number | null = null;
  let idx = findHeading(lines, "Petrol Price (Today & Yesterday)");
  let rows = rowsAfter(lines, idx, rowPat, 1, 12);
  const firstRow = rows[0];
  if (firstRow) {
    today = parseFloat(firstRow[1] ?? "");
    yesterday = parseFloat(firstRow[2] ?? "");
    change = parseFloat(firstRow[3] ?? "");
  } else {
    const triple = numericTripleAfter(lines, idx);
    if (triple) [today, yesterday, change] = triple;
  }
  if (today === null || Number.isNaN(today)) today = currentPrice;

  // --- other cities ---
  const otherCities: OtherCityPrice[] = [];
  idx = findHeading(lines, "Other Cities in India");
  const cityRow = new RegExp(
    String.raw`^([A-Za-z][A-Za-z .'-]*?)\s*\|\s*₹?\s*(${NUM})\s*\|\s*₹?\s*(${NUM})\s*\|\s*[₹▲▼↑↓+]?\s*(${NUM})$`,
  );
  for (const r of rowsAfter(lines, idx, cityRow, 25, 40)) {
    const name = (r[1] ?? "").trim();
    if (name.toLowerCase() === "city") continue;
    otherCities.push({
      city: name,
      petrol_today: parseFloat(r[2] ?? ""),
      petrol_yesterday: parseFloat(r[3] ?? ""),
      change: parseFloat(r[4] ?? ""),
    });
  }
  if (otherCities.length === 0 && idx !== null) {
    // Div-based table fallback: City / num / num / num on separate lines.
    const segment = lines.slice(idx + 1, idx + 61);
    let i = 0;
    while (i + 3 < segment.length && otherCities.length < 25) {
      const a = numericValue(segment[i + 1] ?? "");
      const b = numericValue(segment[i + 2] ?? "");
      const c = numericValue(segment[i + 3] ?? "");
      const name = segment[i] ?? "";
      if (
        a !== null &&
        b !== null &&
        c !== null &&
        /^[A-Za-z][A-Za-z .'-]*$/.test(name) &&
        !["city", "today", "yesterday"].includes(name.toLowerCase())
      ) {
        otherCities.push({
          city: name,
          petrol_today: a,
          petrol_yesterday: b,
          change: c,
        });
        i += 4;
      } else {
        i += 1;
      }
    }
  }

  // --- last 10 days ---
  const history: HistoryEntry[] = [];
  idx = findHeading(lines, "Last 10 Days Petrol Prices");
  const histRow = new RegExp(
    String.raw`^(\d{2}\/\d{2}\/\d{4})\s*\|\s*₹?\s*(${NUM})\s*\|\s*[₹▲▼↑↓+]?\s*(${NUM})$`,
  );
  const toIso = (dmy: string): string => {
    const [d, mo, y] = dmy.split("/");
    return `${y}-${mo}-${d}`;
  };
  for (const r of rowsAfter(lines, idx, histRow, 15, 40)) {
    const dateRaw = r[1] ?? "";
    history.push({
      date: toIso(dateRaw),
      date_raw: dateRaw,
      petrol_price: parseFloat(r[2] ?? ""),
      change: parseFloat(r[3] ?? ""),
    });
  }
  if (history.length === 0 && idx !== null) {
    const segment = lines.slice(idx + 1, idx + 61);
    let i = 0;
    while (i + 2 < segment.length && history.length < 15) {
      const dateRaw = segment[i] ?? "";
      const price = numericValue(segment[i + 1] ?? "");
      const chg = numericValue(segment[i + 2] ?? "");
      if (
        /^\d{2}\/\d{2}\/\d{4}$/.test(dateRaw) &&
        price !== null &&
        chg !== null
      ) {
        history.push({
          date: toIso(dateRaw),
          date_raw: dateRaw,
          petrol_price: price,
          change: chg,
        });
        i += 3;
      } else {
        i += 1;
      }
    }
  }

  // --- diesel comparison ---
  let dieselPrice: number | null = null;
  let petrolDieselDiff: number | null = null;
  idx = findHeading(lines, "Difference in Petrol and Diesel");
  rows = rowsAfter(lines, idx, rowPat, 1, 20);
  const dieselRow = rows[0];
  if (dieselRow) {
    dieselPrice = parseFloat(dieselRow[2] ?? "");
    petrolDieselDiff = parseFloat(dieselRow[3] ?? "");
  } else {
    const triple = numericTripleAfter(lines, idx);
    if (triple) {
      dieselPrice = triple[1];
      petrolDieselDiff = triple[2];
    }
  }

  return {
    city: cityName,
    city_slug: slug,
    source_url: sourceUrl ?? cityUrl(slug),
    currency: "INR",
    unit: "per litre",
    updated_on: updatedIso,
    updated_on_raw: updatedRaw,
    petrol: { today, yesterday, change },
    diesel: { today: dieselPrice, petrol_minus_diesel: petrolDieselDiff },
    other_cities: otherCities,
    last_10_days: history,
    fetched_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Cached fetcher
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour (prices update daily at 6:00 AM)
const priceCache = new Map<string, { data: PetrolPriceData; expiresAt: number }>();

export async function getCityPrice(
  city: string,
  timeoutSeconds = 20,
): Promise<PetrolPriceData> {
  const slug = slugify(city);
  const now = Date.now();
  const cached = priceCache.get(slug);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const url = cityUrl(slug);
  const data = parseHtml(await fetchHtml(url, timeoutSeconds), slug, url);
  priceCache.set(slug, { data, expiresAt: now + CACHE_TTL_MS });
  return data;
}

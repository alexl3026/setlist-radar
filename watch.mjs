import fs from "node:fs";

const JBD_KEY = process.env.JBD_API_KEY?.trim();
const SP_ID = process.env.SPOTIFY_CLIENT_ID?.trim();
const SP_SECRET = process.env.SPOTIFY_CLIENT_SECRET?.trim();
const SP_REFRESH = process.env.SPOTIFY_REFRESH_TOKEN?.trim();
const NTFY_TOPIC = process.env.NTFY_TOPIC?.trim();

if (!JBD_KEY || !SP_ID || !SP_SECRET || !SP_REFRESH || !NTFY_TOPIC) {
  throw new Error("Missing one or more required env vars / GitHub Secrets.");
}

// --- Guardrails (keeps usage safely under 1,000 calls/month) ---
const MIN_REMAINING_BUFFER = 100;   // Hard stop once <= 100 calls left (900/mo cap)
const WARN_AT_USED = 800;           // One-time iPhone heads-up per month
const INITIAL_SEED_MAX_CALLS = 120; // Cap for Day 1 initial calendar download
const DELTA_MAX_CALLS = 25;         // Cap for normal daily delta updates

// --- Locations & Filters ---
const HUBS = [
  { id: "MI", filterKey: "geoStateIso", filterValue: "US-MI" },
  { id: "NYC", filterKey: "geoMetroId", filterValue: "jambase:1" },
];
const ANN_ARBOR = { lat: 42.2808, lon: -83.743, radiusMiles: 60 };
const MI_FALLBACK_CITIES = new Set([
  "ann arbor", "detroit", "royal oak", "clarkston", "ferndale",
  "ypsilanti", "pontiac", "sterling heights", "warren", "dearborn",
  "plymouth", "livonia", "detroit lakes", "hamtramck", "novi",
  "rochester hills", "mount clemens", "wyandotte", "canton",
]);

const MAX_ARTISTS = 100;
const RELEASE_WINDOW_DAYS = 14;
const SEEN_FILE = "./seen.json";
const STATE_FILE = "./radar-state.json";
const DATA_FILE = "./public/data.json";

const JBD_BASE = "https://api.data.jambase.com/v3";
const JBD_HEADERS = {
  Authorization: `Bearer ${JBD_KEY}`,
  Accept: "application/json",
  "User-Agent": "SetlistRadar/1.0",
};

let jbdCallsThisRun = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanAscii = (s = "") => s.replace(/[^\x20-\x7E]/g, "").trim() || "Setlist Radar";
const normalizeName = (s = "") =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function loadJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
}

function milesBetween(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function sendAlert({ title, body, click, tags = "musical_note" }) {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
    method: "POST",
    headers: {
      Title: cleanAscii(title).slice(0, 120),
      Tags: tags,
      ...(click ? { Click: click } : {}),
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) console.warn(`ntfy alert failed with HTTP ${res.status}`);
}

// --- JamBase Quota Guard ---
function pickNumber(obj, keys) {
  for (const k of keys) {
    if (typeof obj?.[k] === "number" && Number.isFinite(obj[k])) return obj[k];
  }
  return null;
}

async function checkJamBaseQuota(seen) {
  const res = await fetch(`${JBD_BASE}/quota`, {
    headers: JBD_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`JamBase /v3/quota failed with HTTP ${res.status}`);
  const raw = await res.json();
  const q = raw?.data ?? (raw?.quota && typeof raw.quota === "object" ? raw.quota : raw);

  const limit = pickNumber(q, ["quota", "monthlyQuota", "limit", "includedCalls", "included"]);
  const used = pickNumber(q, ["usedCalls", "callsUsed", "calls_used", "used", "requestsUsed"]);
  const remaining =
    pickNumber(q, ["remainingCalls", "callsRemaining", "calls_remaining", "remaining", "requestsRemaining"]) ??
    (limit !== null && used !== null ? limit - used : null);

  console.log(`JamBase quota check -> used: ${used ?? "?"}, remaining: ${remaining ?? "?"}, limit: ${limit ?? "?"}`);
  console.log("JamBase quota keys:", JSON.stringify(q));

  const monthTag = new Date().toISOString().slice(0, 7);
  if (used !== null && used >= WARN_AT_USED && seen.quotaWarnedMonth !== monthTag) {
    await sendAlert({
      title: "Setlist Radar quota heads-up",
      body: `JamBase usage hit ${used}/${limit ?? 1000} calls this period. Auto-stop kicks in at ${MIN_REMAINING_BUFFER} remaining.`,
      tags: "warning",
    });
    seen.quotaWarnedMonth = monthTag;
  }

  if (remaining !== null && remaining <= MIN_REMAINING_BUFFER) {
    console.log(`Stopping safely: only ${remaining} calls left (buffer is ${MIN_REMAINING_BUFFER}).`);
    return { allowed: false, remaining, used };
  }
  return { allowed: true, remaining, used };
}

// --- JamBase Events Helpers ---
function extractList(payload) {
  if (Array.isArray(payload?.events)) return payload.events;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.items)) return payload.items;
  return [];
}

function getLocationInfo(ev) {
  const loc = ev?.location ?? {};
  const addr = loc?.address ?? {};
  const geo = loc?.geo ?? {};
  const lat = Number(geo.latitude);
  const lon = Number(geo.longitude);
  return {
    venue: loc.name ?? "Venue TBA",
    city: addr.addressLocality ?? "",
    region: addr.addressRegion ?? "",
    hasCoords: Number.isFinite(lat) && Number.isFinite(lon),
    lat,
    lon,
  };
}

function matchesHub(ev, hub) {
  if (hub.id !== "MI") return true;
  const loc = getLocationInfo(ev);
  if (loc.hasCoords) {
    return milesBetween(ANN_ARBOR.lat, ANN_ARBOR.lon, loc.lat, loc.lon) <= ANN_ARBOR.radiusMiles;
  }
  return MI_FALLBACK_CITIES.has(loc.city.trim().toLowerCase());
}

function getPerformerNames(ev) {
  const raw = ev?.performer ?? ev?.performers ?? [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr
    .map((p) => (typeof p === "string" ? p : p?.name ?? ""))
    .map((s) => s.trim())
    .filter(Boolean);
}

function pickBestTicketUrl(ev) {
  const offers = Array.isArray(ev?.offers) ? ev.offers : ev?.offers ? [ev.offers] : [];
  const primary = offers.find(
    (o) => o?.url && /primary/i.test(o?.seller?.disambiguatingDescription ?? "")
  );
  return primary?.url ?? offers.find((o) => o?.url)?.url ?? ev?.url ?? null;
}

function pickEventImage(ev) {
  if (typeof ev?.image === "string") return ev.image;
  if (Array.isArray(ev?.image)) {
    const first = ev.image[0];
    return typeof first === "string" ? first : first?.url ?? first?.contentUrl ?? null;
  }
  return ev?.image?.url ?? ev?.image?.contentUrl ?? null;
}

function toShowRecord(ev, hubId, matchedArtists, artistMap) {
  const loc = getLocationInfo(ev);
  const startRaw = ev?.startDate ?? "";
  const date = startRaw ? startRaw.slice(0, 10) : "TBA";
  const time = startRaw.includes("T") ? startRaw.split("T")[1].slice(0, 5) : null;
  const fallbackArtistImg = artistMap.get(normalizeName(matchedArtists[0]))?.image ?? null;

  return {
    id: ev.identifier,
    hub: hubId,
    artist: matchedArtists[0],
    matchedArtists,
    title: ev.name ?? matchedArtists.join(", "),
    date,
    time,
    status: ev.eventStatus ?? "scheduled",
    previousDate: ev.previousStartDate ? ev.previousStartDate.slice(0, 10) : null,
    venue: loc.venue,
    city: loc.city || hubId,
    region: loc.region || hubId,
    url: pickBestTicketUrl(ev),
    jambaseUrl: ev.url ?? null,
    image: pickEventImage(ev) ?? fallbackArtistImg,
  };
}

function isPastShow(dateStr) {
  if (!dateStr || dateStr === "TBA") return false;
  const cutoff = new Date(Date.now() - 86400 * 1000).toISOString().slice(0, 10);
  return dateStr < cutoff;
}

async function syncHub(hub, state, runStart, maxRunCalls) {
  const prevCheckpoint = state.checkpoints?.[hub.id] ?? null;
  const isInitial = !prevCheckpoint;
  const modifiedFrom = prevCheckpoint
    ? new Date(Date.parse(prevCheckpoint) - 5 * 60 * 1000).toISOString()
    : null;

  console.log(
    `[${hub.id}] ${isInitial ? "Initial seed" : `Delta since ${modifiedFrom}`}...`
  );

  let page = 1;
  let totalPages = 1;
  const upserts = [];
  const removals = [];
  let complete = true;

  while (page <= totalPages) {
    if (jbdCallsThisRun >= maxRunCalls) {
      console.warn(`[${hub.id}] Hit per-run cap (${maxRunCalls}); checkpoint NOT advanced.`);
      complete = false;
      break;
    }

    const url = new URL(`${JBD_BASE}/events`);
    url.searchParams.set(hub.filterKey, hub.filterValue);
    url.searchParams.set("perPage", "100");
    url.searchParams.set("page", String(page));
    if (modifiedFrom) url.searchParams.set("dateModifiedFrom", modifiedFrom);

    const res = await fetch(url, {
      headers: JBD_HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429) {
      console.warn(`[${hub.id}] Rate limited (429); stopping early without advancing checkpoint.`);
      complete = false;
      break;
    }
    if (!res.ok) {
      console.warn(`[${hub.id}] HTTP ${res.status} on page ${page}; checkpoint NOT advanced.`);
      complete = false;
      break;
    }

    jbdCallsThisRun += 1;
    const payload = await res.json();
    const rows = extractList(payload);

    if (page === 1 && rows.length === 0 && payload?.pagination?.totalItems > 0) {
      console.warn(`[${hub.id}] Unexpected response keys:`, Object.keys(payload));
      complete = false;
      break;
    }

    for (const row of rows) {
      if (!row?.identifier) continue;
      if (row.deletionStatus) {
        removals.push(row);
      } else {
        upserts.push(row);
      }
    }

    if (payload?.removals?.complete === false) {
      console.warn(`[${hub.id}] removals.complete is false; checkpoint NOT advanced.`);
      complete = false;
      break;
    }

    totalPages = Number(payload?.pagination?.totalPages ?? 1);
    if (page === 1) {
      console.log(`[${hub.id}] totalItems=${payload?.pagination?.totalItems ?? rows.length}, totalPages=${totalPages}`);
    }
    page += 1;
    if (page <= totalPages) await sleep(500);
  }

  if (complete) {
    state.eventsById = state.eventsById ?? {};
    for (const rem of removals) {
      delete state.eventsById[rem.identifier];
    }
    for (const ev of upserts) {
      if (!matchesHub(ev, hub)) continue;
      state.eventsById[ev.identifier] = {
        hub: hub.id,
        event: ev,
      };
    }
    state.checkpoints = state.checkpoints ?? {};
    state.checkpoints[hub.id] = runStart;
  }

  return complete;
}

// --- Spotify Helpers ---
async function callSpotify(url, token, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 && attempt < maxRetries) {
      const rawWait = Number(res.headers.get("Retry-After") || 2);
      const waitSec = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, 20) : 2;
      console.warn(`Spotify 429 on ${new URL(url).pathname}; waiting ${waitSec}s...`);
      await sleep(waitSec * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Spotify HTTP ${res.status} on ${new URL(url).pathname}`);
    return res.json();
  }
  throw new Error(`Spotify rate-limited on ${new URL(url).pathname}`);
}

async function getSpotifyToken() {
  const basic = Buffer.from(`${SP_ID}:${SP_SECRET}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: SP_REFRESH,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Spotify token refresh failed (HTTP ${res.status})`);
  }
  return data.access_token;
}

async function getSpotifyArtists(token) {
  const byId = new Map();

  for (const range of ["short_term", "medium_term"]) {
    const data = await callSpotify(
      `https://api.spotify.com/v1/me/top/artists?time_range=${range}&limit=50`,
      token
    );
    for (const a of data.items ?? []) {
      if (!byId.has(a.id)) {
        byId.set(a.id, {
          id: a.id,
          name: a.name,
          image: a.images?.[0]?.url ?? null,
          spotifyUrl: a.external_urls?.spotify ?? null,
          source: "top",
        });
      }
    }
  }

  let after = null;
  for (let page = 0; page < 10; page++) {
    const url = new URL("https://api.spotify.com/v1/me/following");
    url.searchParams.set("type", "artist");
    url.searchParams.set("limit", "50");
    if (after) url.searchParams.set("after", after);

    const data = await callSpotify(url.toString(), token);
    const items = data.artists?.items ?? [];
    for (const a of items) {
      if (!byId.has(a.id)) {
        byId.set(a.id, {
          id: a.id,
          name: a.name,
          image: a.images?.[0]?.url ?? null,
          spotifyUrl: a.external_urls?.spotify ?? null,
          source: "following",
        });
      }
    }
    after = data.artists?.cursors?.after ?? null;
    if (!after || !data.artists?.next || items.length === 0) break;
  }

  return [...byId.values()].slice(0, MAX_ARTISTS);
}

async function getRecentReleases(artists, token) {
  const cutoff = Date.now() - RELEASE_WINDOW_DAYS * 86400 * 1000;
  const deadline = Date.now() + 90_000; // Never let album checks eat the whole job
  const releases = [];
  const seenIds = new Set();

  for (const artist of artists) {
    if (Date.now() > deadline) {
      console.warn("Skipping remaining Spotify album checks to protect runtime budget.");
      break;
    }
    try {
      const url = `https://api.spotify.com/v1/artists/${artist.id}/albums?include_groups=album,single&limit=10`;
      const data = await callSpotify(url, token);
      for (const al of data.items ?? []) {
        if (seenIds.has(al.id) || al.release_date_precision !== "day") continue;
        const ts = Date.parse(`${al.release_date}T00:00:00Z`);
        if (Number.isNaN(ts) || ts < cutoff) continue;

        seenIds.add(al.id);
        releases.push({
          id: al.id,
          artist: artist.name,
          title: al.name,
          type: al.album_group || al.album_type || "release",
          releaseDate: al.release_date,
          image: al.images?.[0]?.url ?? null,
          spotifyUrl: al.external_urls?.spotify ?? null,
        });
      }
    } catch (err) {
      console.warn(`Skipping releases for ${artist.name}: ${err.message}`);
      if (err.message.includes("429") || err.message.includes("rate-limited")) break;
    }
    await sleep(150);
  }

  return releases.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate));
}

// --- Main ---
async function main() {
  const isFirstRun = !fs.existsSync(SEEN_FILE);
  const seen = loadJson(SEEN_FILE, { shows: [], releases: [], quotaWarnedMonth: null });
  const state = loadJson(STATE_FILE, { checkpoints: {}, eventsById: {} });
  const seenShows = new Set(seen.shows ?? []);
  const seenReleases = new Set(seen.releases ?? []);

  const quota = await checkJamBaseQuota(seen);
  if (!quota.allowed) {
    fs.writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 2));
    return;
  }

  const spToken = await getSpotifyToken();
  const artists = await getSpotifyArtists(spToken);
  const artistMap = new Map(artists.map((a) => [normalizeName(a.name), a]));
  console.log(`Tracking ${artists.length} Spotify artists.`);

  const releases = await getRecentReleases(artists, spToken);

  const needsSeed = HUBS.some((h) => !state.checkpoints?.[h.id]);
  const runLimit = needsSeed ? INITIAL_SEED_MAX_CALLS : DELTA_MAX_CALLS;
  const maxRunCalls = Math.min(
    runLimit,
    quota.remaining !== null ? Math.max(0, quota.remaining - MIN_REMAINING_BUFFER) : runLimit
  );
  const runStart = new Date().toISOString();

  for (const hub of HUBS) {
    await syncHub(hub, state, runStart, maxRunCalls);
  }

  for (const [id, entry] of Object.entries(state.eventsById ?? {})) {
    const dateStr = entry?.event?.startDate?.slice(0, 10) ?? "";
    if (isPastShow(dateStr)) delete state.eventsById[id];
  }

  const shows = [];
  for (const { hub, event } of Object.values(state.eventsById ?? {})) {
    const performers = getPerformerNames(event);
    const matched = performers.filter((name) => artistMap.has(normalizeName(name)));
    if (matched.length === 0) continue;
    shows.push(toShowRecord(event, hub, matched, artistMap));
  }
  shows.sort((a, b) => a.date.localeCompare(b.date));

  const activeShows = shows.filter((s) => s.status !== "cancelled");
  if (isFirstRun) {
    shows.forEach((s) => seenShows.add(s.id));
    releases.forEach((r) => seenReleases.add(r.id));
    const miCount = activeShows.filter((s) => s.hub === "MI").length;
    const nycCount = activeShows.filter((s) => s.hub === "NYC").length;
    await sendAlert({
      title: "Setlist Radar is live!",
      body: `Tracking ${artists.length} Spotify artists.\nSeeded ${miCount} MI shows, ${nycCount} NYC shows, ${releases.length} releases.\nJamBase calls this run: ${jbdCallsThisRun}`,
      tags: "rocket,musical_note",
    });
  } else {
    for (const s of activeShows) {
      if (seenShows.has(s.id)) continue;
      const statusTag = s.status && s.status !== "scheduled" ? ` [${s.status.toUpperCase()}]` : "";
      await sendAlert({
        title: `[${s.hub}]${statusTag} ${s.artist} - ${s.date}`,
        body: `${s.title}\n${s.venue} (${s.city})${s.time ? ` • ${s.time}` : ""}`,
        click: s.url ?? s.jambaseUrl ?? undefined,
        tags: "ticket,musical_note",
      });
      seenShows.add(s.id);
    }

    for (const r of releases) {
      if (seenReleases.has(r.id)) continue;
      await sendAlert({
        title: `New ${r.type}: ${r.artist}`,
        body: `${r.title} (${r.releaseDate})`,
        click: r.spotifyUrl ?? undefined,
        tags: "cd,headphones",
      });
      seenReleases.add(r.id);
    }
  }

  fs.mkdirSync("./public", { recursive: true });
  fs.writeFileSync(
    SEEN_FILE,
    JSON.stringify(
      {
        shows: [...seenShows].slice(-2000),
        releases: [...seenReleases].slice(-2000),
        quotaWarnedMonth: seen.quotaWarnedMonth ?? null,
      },
      null,
      2
    )
  );
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  fs.writeFileSync(
    DATA_FILE,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        jbdCallsLastRun: jbdCallsThisRun,
        artists,
        shows,
        releases,
      },
      null,
      2
    )
  );

  console.log(`Done! ${shows.length} matching shows, ${releases.length} releases (${jbdCallsThisRun} JamBase calls).`);
}

main();

// Tzofia: phone alerts sent from the site (Web Push).
//   GET                                  -> { key }: the site's public key, which browsers need to subscribe
//   GET ?recent=1                        -> { recent }: the alerts sent in the last 48 hours, shown on the site
//   POST { action: 'subscribe', sub, topics, lang }   -> saves the subscription and sends a confirmation alert
//   POST { action: 'unsubscribe', endpoint }          -> removes the subscription
//   POST { action: 'dispatch' }                       -> sends the alerts waiting in ingest.push_queue
//   POST { action: 'watch', sub, hex, flight, lang }  -> one phone asks for an alert when this aircraft reaches Israel's coast
//   POST { action: 'unwatch', endpoint, hex }         -> cancels that request
//   POST { action: 'watch_send' }                     -> sends the coast alerts that ingest.watch_tick() found (0024_coast_watch.sql)
// The key pair is created here on first use and kept in a private table; it never leaves the server except for
// the public half. Subscriptions are accepted only for the browsers' own push services.
import postgres from "npm:postgres@3.4.5";
import webpush from "npm:web-push@3.6.7";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const ORIGINS = ["https://elimarshak.github.io", "https://openeye.co.il", "https://www.openeye.co.il"];
const SITE = "https://openeye.co.il/";
const TOPICS = ["skies"];
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

const TEXT = {
  he: { title: "OPENEYE: ההתרעות הופעלו", body: "מעכשיו תגיע לכאן התרעה כשהשמיים מעל אחת המדינות באזור מתרוקנים." },
  en: { title: "OPENEYE: alerts are on", body: "From now on, an alert will arrive here when the skies over a country in the region empty out." },
};

// coast alerts: the aircraft's callsign goes on its own line, after the sentence
const COAST = {
  he: { onTitle: "ההתרעה על המטוס הופעלה", onBody: "תגיע לכאן התרעה כשהמטוס יגיע מהים לקו החוף של ישראל.",
        title: "המטוס הגיע לקו החוף של ישראל", body: (hm: string) => `המטוס חצה את קו החוף בשעה ${hm} ונמצא עכשיו מעל היבשה.` },
  en: { onTitle: "Aircraft alert is on", onBody: "An alert will arrive here when the aircraft reaches Israel's coastline from the sea.",
        title: "The aircraft reached Israel's coastline", body: (hm: string) => `The aircraft crossed the coastline at ${hm} and is now over land.` },
};
const hmIL = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }).format(d);
const withFlight = (text: string, flight?: string | null) => (flight ? `${text}\n${flight}` : text);

// a subscription is accepted only for the browsers' own push services
function readSub(s: any) {
  const endpoint = String(s?.endpoint ?? ""), p256dh = String(s?.keys?.p256dh ?? ""), auth = String(s?.keys?.auth ?? "");
  let host = "";
  try { const u = new URL(endpoint); if (u.protocol === "https:") host = u.hostname; } catch { /* not a URL */ }
  if (!host || !PUSH_HOSTS.some((r) => r.test(host)) || endpoint.length > 1000 || !p256dh || p256dh.length > 200 || !auth || auth.length > 100) return null;
  return { endpoint, p256dh, auth };
}

function headers(req: Request) {
  const o = req.headers.get("origin") ?? "";
  return { "Content-Type": "application/json", "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", Vary: "Origin" };
}

async function keys() {
  let [k] = await sql`select public_key, private_key from ingest.push_keys where id = 1`;
  if (!k) {
    const v = webpush.generateVAPIDKeys();
    await sql`insert into ingest.push_keys (id, public_key, private_key) values (1, ${v.publicKey}, ${v.privateKey}) on conflict (id) do nothing`;
    [k] = await sql`select public_key, private_key from ingest.push_keys where id = 1`;
  }
  return k as { public_key: string; private_key: string };
}

// a tap on an alert opens the site on the item it is about ('skies-CY' opens the emptying-skies card of Cyprus)
const linkOf = (tag?: string) => (tag && tag.startsWith("skies-") ? `${SITE}#skyc-${tag.slice(6)}` : SITE);
const acLink = (hex: string) => `${SITE}#ac-${hex}`;

type Sub = { endpoint: string; p256dh: string; auth: string };
async function send(s: Sub, payload: unknown, k: { public_key: string; private_key: string }) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload),
      { vapidDetails: { subject: SITE, publicKey: k.public_key, privateKey: k.private_key }, TTL: 3 * 3600, urgency: "high" });
    await sql`update ingest.push_subs set last_ok = now(), fails = 0 where endpoint = ${s.endpoint}`;
    return true;
  } catch (e: any) {
    // 404 / 410: the browser dropped this subscription, so it is removed; anything else is counted and retried next time
    if (e?.statusCode === 404 || e?.statusCode === 410) await sql`delete from ingest.push_subs where endpoint = ${s.endpoint}`;
    else await sql`update ingest.push_subs set fails = fails + 1 where endpoint = ${s.endpoint}`;
    console.log("push failed", e?.statusCode, String(e?.body ?? e).slice(0, 200));
    return false;
  }
}

Deno.serve(async (req) => {
  const h = headers(req);
  const reply = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  try {
    const k = await keys();
    if (req.method === "GET") {
      if (new URL(req.url).searchParams.get("recent")) {
        const rows = await sql`select created_at, topic, payload from ingest.push_queue
                               where created_at > now() - interval '48 hours' and sent_at is not null order by created_at desc limit 30`;
        return reply({ recent: rows.map((r) => ({ at: r.created_at, topic: r.topic, tag: r.payload.tag ?? null, he: r.payload.he, en: r.payload.en })) });
      }
      return reply({ key: k.public_key });
    }
    const b = await req.json().catch(() => ({}));
    if (b.action === "subscribe") {
      const sb = readSub(b.sub);
      if (!sb) return reply({ error: "bad subscription" }, 400);
      const { endpoint, p256dh, auth } = sb;
      const topics = (Array.isArray(b.topics) ? b.topics : []).filter((x: unknown) => TOPICS.includes(String(x)));
      const lang = b.lang === "en" ? "en" : "he";
      await sql`insert into ingest.push_subs (endpoint, p256dh, auth, topics, lang) values (${endpoint}, ${p256dh}, ${auth}, ${topics}, ${lang})
                on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, topics = excluded.topics, lang = excluded.lang`;
      const ok = await send({ endpoint, p256dh, auth }, { ...TEXT[lang], url: SITE, tag: "welcome" }, k);
      return reply({ ok: true, confirmed: ok });
    }
    if (b.action === "watch") {
      const sb = readSub(b.sub), hex = String(b.hex ?? "").toLowerCase();
      if (!sb || !/^~?[0-9a-f]{6}$/.test(hex)) return reply({ error: "bad request" }, 400);
      const lang = b.lang === "en" ? "en" : "he";
      const [a] = await sql`select flight, lat, lon, on_ground from public.aircraft_live where hex = ${hex}`;
      if (!a || a.lat == null || a.lon == null) return reply({ state: "unknown" });
      const [{ place }] = await sql`select ingest.coast_place(${a.lon}::float8, ${a.lat}::float8) as place`;
      if (a.on_ground || place === "israel") return reply({ state: "over_land" });
      const flight = (String(b.flight ?? a.flight ?? "").trim().slice(0, 12)) || null;
      // a phone that asks only for aircraft alerts is kept without any general alert topic
      await sql`insert into ingest.push_subs (endpoint, p256dh, auth, lang) values (${sb.endpoint}, ${sb.p256dh}, ${sb.auth}, ${lang})
                on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang`;
      await sql`insert into ingest.push_watch (endpoint, hex, flight, lang, at_sea) values (${sb.endpoint}, ${hex}, ${flight}, ${lang}, ${place === "sea"})
                on conflict (endpoint, hex) do update set flight = excluded.flight, lang = excluded.lang, at_sea = excluded.at_sea,
                  created_at = now(), fired_at = null, sent_at = null`;
      const T = COAST[lang];
      const ok = await send(sb, { title: T.onTitle, body: withFlight(T.onBody, flight), url: acLink(hex), tag: `coast-on-${hex}` }, k);
      return reply({ state: "watching", confirmed: ok });
    }
    if (b.action === "unwatch") {
      await sql`delete from ingest.push_watch where endpoint = ${String(b.endpoint ?? "")} and hex = ${String(b.hex ?? "").toLowerCase()}`;
      return reply({ ok: true });
    }
    if (b.action === "watch_send") {
      const due = await sql`select w.endpoint, w.hex, w.flight, w.lang, w.fired_at, s.p256dh, s.auth from ingest.push_watch w
                            join ingest.push_subs s using (endpoint) where w.fired_at is not null and w.sent_at is null`;
      let n = 0;
      for (const w of due) {
        const T = COAST[w.lang === "en" ? "en" : "he"];
        if (await send(w as unknown as Sub, { title: T.title, body: withFlight(T.body(hmIL(new Date(w.fired_at))), w.flight), url: acLink(w.hex), tag: `coast-${w.hex}` }, k)) n++;
        await sql`update ingest.push_watch set sent_at = now() where endpoint = ${w.endpoint} and hex = ${w.hex}`;
      }
      return reply({ alerts: due.length, delivered: n });
    }
    if (b.action === "unsubscribe") {
      await sql`delete from ingest.push_subs where endpoint = ${String(b.endpoint ?? "")}`;
      return reply({ ok: true });
    }
    if (b.action === "dispatch") {
      const queue = await sql`select id, topic, payload from ingest.push_queue where sent_at is null and created_at > now() - interval '2 hours' order by id`;
      let total = 0;
      for (const q of queue) {
        const subs = await sql`select endpoint, p256dh, auth, lang from ingest.push_subs where ${q.topic} = any(topics) and fails < 20`;
        let n = 0;
        for (const s of subs) if (await send(s as unknown as Sub, { ...(q.payload[s.lang] ?? q.payload.he), url: q.payload.url ?? linkOf(q.payload.tag), tag: q.payload.tag }, k)) n++;
        await sql`update ingest.push_queue set sent_at = now(), sent_count = ${n} where id = ${q.id}`;
        total += n;
      }
      return reply({ alerts: queue.length, delivered: total });
    }
    return reply({ error: "unknown action" }, 400);
  } catch (e) {
    return reply({ error: String(e).slice(0, 200) }, 500);
  }
});

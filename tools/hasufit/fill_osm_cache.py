# 'חשופית': fill each point's saved OpenStreetMap answers (POINT.osm.json) with every question fetch_point.py asks,
# so the weekly run never has to reach Overpass (a refusing Overpass made ramiya fail on 22.11.2026).
#   python fill_osm_cache.py tools/hasufit/points   (runs on GitHub: .github/workflows/hasufit-osm-cache.yml)
# The questions are built exactly as in fetch_point.py; answers already saved are kept as they are.
import json, sys, os, math, time, urllib.request, urllib.parse

MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
           "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
KEEP = ("name", "name:he", "name:en", "name:ar", "place", "population", "wikidata")

def ask(q):
    for attempt, wait in enumerate((0, 20, 40, 60, 90, 120)):
        time.sleep(wait)
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            req = urllib.request.Request(url, urllib.parse.urlencode({"data": "[out:json][timeout:90];" + q}).encode(),
                                         {"User-Agent": "openeye.co.il hasufit (non-commercial)"})
            return json.loads(urllib.request.urlopen(req, timeout=180).read())["elements"]
        except Exception as e:
            print("  overpass did not answer, trying again", url, str(e)[:80], flush=True)
    raise SystemExit("overpass kept refusing")

def anchor_query(a):
    s, w, n, e = a["bbox"]
    parts = [f'nwr["place"]["name:en"~"{a["name_en"]}",i]({s},{w},{n},{e});', f'nwr["place"]["name"~"{a["name_en"]}",i]({s},{w},{n},{e});']
    if a.get("name_ar"):
        parts += [f'nwr["place"]["name:ar"~"{a["name_ar"]}"]({s},{w},{n},{e});', f'nwr["place"]["name"~"{a["name_ar"]}"]({s},{w},{n},{e});']
    return "(" + "".join(parts) + ");out center;"

def anchor_place(els):
    els = [x for x in els if x["tags"].get("place") in ("city", "town", "village", "hamlet", "suburb", "neighbourhood", "locality")]
    els = list({(x["type"], x["id"]): x for x in els}.values())
    by = {}
    for x in sorted(els, key=lambda x: x["type"] != "node"):
        by.setdefault(x["tags"].get("wikidata") or f'{x["type"]}{x["id"]}', x)
    els = list(by.values())
    if len(els) != 1:
        raise SystemExit(f"anchor has {len(els)} matches, need exactly one")
    x = els[0]
    return x.get("lat") or x["center"]["lat"], x.get("lon") or x["center"]["lon"]

folder = sys.argv[1]
for f in sorted(os.listdir(folder)):
    if not f.endswith(".json") or f.endswith(".osm.json"):
        continue
    P = json.load(open(os.path.join(folder, f)))
    if P.get("scout"):
        continue
    cache_path = os.path.join(folder, f[:-5] + ".osm.json")
    cache = json.load(open(cache_path)) if os.path.exists(cache_path) else {}
    added = 0
    def get(q):
        global added
        if q not in cache:
            cache[q] = ask(q); added += 1
        return cache[q]
    pts = [anchor_place(get(anchor_query(a))) for a in P["anchors"].values()]
    lat0 = sum(p[0] for p in pts) / len(pts)
    lon0 = sum(p[1] for p in pts) / len(pts)
    de, dn = P.get("offset_m", [0, 0])
    qlat = lat0 + dn / 110574
    qlon = lon0 + de / (111320 * math.cos(math.radians(lat0)))
    OV_HALF = P.get("wide_half_m", 20000)
    dlat, dlon = OV_HALF / 110574, OV_HALF / (111320 * math.cos(math.radians(qlat)))
    q = f'node["place"~"^(city|town|village)$"]({qlat-dlat},{qlon-dlon},{qlat+dlat},{qlon+dlon});out;'
    if q not in cache:   # the corner-square places: keep only what fetch_point.py and render.py use, ids kept
        cache[q] = [{"type": e["type"], "id": e["id"], "lat": e["lat"], "lon": e["lon"],
                     "tags": {k: e["tags"][k] for k in KEEP if k in e["tags"]}} for e in ask(q)]
        added += 1
    pl = cache[q]
    json.dump(cache, open(cache_path, "w"), ensure_ascii=False)
    print(f[:-5], "questions saved", len(cache), "new", added, "places in the corner square", len(pl), flush=True)

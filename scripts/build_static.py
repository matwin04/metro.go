#!/usr/bin/env python3
"""Build compact static data for the map, one folder per agency.

Like metromap's build_stops.py: download each agency's static GTFS once,
boil it down to small JSON files and commit them, so the app never has to
download or import a GTFS zip at runtime.

    data/<agency>/routes.json    every route: names, colours, headsign per direction
    data/<agency>/stops.json     served stops as [id, name, lat, lon, [route_ids],
                                 is_station, code], platform -> station, and
                                 aliases (folded duplicates, stop codes -> ids)
    data/<agency>/lines.geojson  the most-used shape per route and direction
                                 (or, for feeds without shapes, a line through
                                 the stops of the longest trip)

Usage:
    python3 scripts/build_static.py                    # every agency
    python3 scripts/build_static.py foothill octa      # some agencies
    python3 scripts/build_static.py --zip foothill=/tmp/foothill.zip
    python3 scripts/build_static.py --out /tmp/data    # write somewhere else

Only the standard library is used. A weekly GitHub Action
(.github/workflows/build-static.yml) runs it and commits the result.
"""
import argparse
import csv
import io
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.request
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone

MDB = "https://files.mobilitydatabase.org/{}/latest.zip"

# Agency folder -> where its static GTFS lives. The first URL that works wins;
# Mobility Database mirrors are the fallback when an agency's site is down.
AGENCIES = {
    "lametro-rail": {
        "name": "LA Metro Rail",
        "color": "#0072BC",
        "urls": ["https://gitlab.com/LACMTA/gtfs_rail/-/raw/master/gtfs_rail.zip"],
    },
    "lametro-bus": {
        "name": "LA Metro Bus",
        "color": "#E16710",
        "urls": ["https://gitlab.com/LACMTA/gtfs_bus/-/raw/master/gtfs_bus.zip"],
    },
    "metrolink": {
        "name": "Metrolink",
        "color": "#0F4C81",
        "urls": ["https://metrolinktrains.com/globalassets/about/gtfs/gtfs.zip", MDB.format("mdb-96")],
    },
    "foothill": {
        "name": "Foothill Transit",
        "color": "#00843D",
        "urls": ["https://foothilltransit.rideralerts.com/myStop/GTFS-Zip.ashx", MDB.format("mdb-101")],
    },
    "pasadena": {
        "name": "Pasadena Transit",
        "color": "#6D2077",
        "urls": ["https://rt.pasadenatransit.net/rtt/public/resource/gtfs.zip", MDB.format("mdb-41")],
    },
    "octa": {
        "name": "OCTA",
        "color": "#0067B1",
        "urls": ["https://www.octa.net/current/google_transit.zip", MDB.format("mdb-15")],
    },
}

ALIAS_METRES = 30  # stops sharing a stop_code this close together are one stop

# ---------- text ----------

KEEP_UPPER = {"LA", "LAX", "UCLA", "USC", "CSULA", "CSUN", "CSULB", "VA", "DTLA", "II", "III", "LACMA",
              "OC", "UCI", "JWA", "ARTIC", "SR", "PCH", "CA", "US", "MLK", "CHP", "HS", "JC", "PCC", "ELAC"}
SMALL = {"via", "to", "and", "of", "the", "at", "on", "in", "de", "del", "la"}


def tidy(text):
    """Title-case ALL CAPS text ("WESTWOOD - EXPOSITION PARK VIA SUNSET" ->
    "Westwood - Exposition Park via Sunset"), keeping known acronyms."""
    text = (text or "").strip()
    if not text or text != text.upper() or not re.search("[A-Z]", text):
        return text
    words = []
    for i, word in enumerate(re.split(r"(\s+|[-/&(),])", text)):
        if not word or not word.strip() or not re.search("[A-Z]", word):
            words.append(word)
        elif word in KEEP_UPPER:
            words.append(word)
        elif word.lower() in SMALL and i > 0:
            words.append(word.lower())
        elif re.fullmatch(r"\d+(ST|ND|RD|TH)", word):
            words.append(word.lower())
        else:
            words.append(word[0] + word[1:].lower())
    text = re.sub(r"\s+", " ", "".join(words)).strip()
    # "LA" is Los Angeles, except in Spanish place names (La Cienega, La Brea, ...).
    return re.sub(r"\bLA (?=(Cienega|Brea|Mirada|Puente|Habra|Palma|Verne|Canada|Crescenta|Tijera|Sierra|Jolla)\b)", "La ", text)


def hex_color(value, fallback):
    value = (value or "").strip().lstrip("#")
    return "#" + value.upper() if re.fullmatch(r"[0-9a-fA-F]{6}", value) else fallback


def rnd(value):
    return round(float(value), 5)


def simplify(coords, tolerance=0.00002):
    """Douglas-Peucker in degrees (~2 m): drops points the eye can't see."""
    if len(coords) < 3:
        return coords
    keep = [False] * len(coords)
    keep[0] = keep[-1] = True
    stack = [(0, len(coords) - 1)]
    while stack:
        first, last = stack.pop()
        (x1, y1), (x2, y2) = coords[first], coords[last]
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        worst, index = 0.0, None
        for i in range(first + 1, last):
            x, y = coords[i]
            d = abs(dy * x - dx * y + x2 * y1 - y2 * x1) / length if length else math.hypot(x - x1, y - y1)
            if d > worst:
                worst, index = d, i
        if index is not None and worst > tolerance:
            keep[index] = True
            stack += [(first, index), (index, last)]
    return [c for c, k in zip(coords, keep) if k]


def metres(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    dx = math.radians(b[1] - a[1]) * math.cos(lat)
    dy = math.radians(b[0] - a[0])
    return 6371000 * math.hypot(dx, dy)


# ---------- GTFS reading ----------


def rows(zf, name):
    """Yield a GTFS file's rows as dicts, streaming (stop_times can be 300 MB)."""
    member = next((n for n in zf.namelist() if os.path.basename(n) == name), None)
    if member is None:
        return
    with zf.open(member) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        reader = csv.reader(text)
        header = [h.strip() for h in next(reader, [])]
        for row in reader:
            if row:
                yield dict(zip(header, (c.strip() for c in row)))


def download(urls, dest):
    last = None
    for url in urls:
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "metro.go static data builder"})
                with urllib.request.urlopen(req, timeout=120) as res, open(dest, "wb") as out:
                    while chunk := res.read(1 << 20):
                        out.write(chunk)
                if zipfile.is_zipfile(dest):
                    return url
                last = f"{url}: not a zip file"
                break
            except Exception as err:  # noqa: BLE001 - try the next attempt / mirror
                last = f"{url}: {err}"
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(last or "no URLs")


# ---------- build ----------


def build(zip_path, agency_id, conf):
    zf = zipfile.ZipFile(zip_path)

    routes = {}
    for r in rows(zf, "routes.txt"):
        rtype = int(r.get("route_type") or 3)
        routes[r["route_id"]] = {
            "short": r.get("route_short_name", ""),
            "long": tidy(r.get("route_long_name", "")),
            "desc": tidy(r.get("route_desc", "")),
            "type": rtype,
            "color": hex_color(r.get("route_color"), conf["color"]),
            "text": hex_color(r.get("route_text_color"), "#FFFFFF"),
            "to": {},
        }

    trips = {}  # trip_id -> (route_id, direction, headsign)
    shape_use = defaultdict(Counter)  # (route, dir) -> shape counts
    for t in rows(zf, "trips.txt"):
        if t["route_id"] not in routes:
            continue
        direction = t.get("direction_id") or "0"
        trips[t["trip_id"]] = (t["route_id"], direction, t.get("trip_headsign", ""))
        if t.get("shape_id"):
            shape_use[(t["route_id"], direction)][t["shape_id"]] += 1

    stops = {}
    for s in rows(zf, "stops.txt"):
        try:
            lat, lon = float(s["stop_lat"]), float(s["stop_lon"])
        except (KeyError, ValueError):
            lat = lon = None
        stops[s["stop_id"]] = {
            "name": tidy(s.get("stop_name", "")),
            "code": s.get("stop_code", ""),
            "lat": lat,
            "lon": lon,
            "type": int(s.get("location_type") or 0),
            "parent": s.get("parent_station", ""),
        }

    # ---- lines: most-used shape per route + direction ----
    wanted = {}
    for (route_id, _direction), counts in shape_use.items():
        wanted.setdefault(counts.most_common(1)[0][0], route_id)
    points = defaultdict(list)
    for p in rows(zf, "shapes.txt"):
        if p["shape_id"] in wanted:
            points[p["shape_id"]].append((float(p.get("shape_pt_sequence") or 0), rnd(p["shape_pt_lon"]), rnd(p["shape_pt_lat"])))

    # One pass over stop_times: routes per stop, and each trip's destination
    # (Metro puts it in destination_code; elsewhere the last stop is the fallback).
    # Routes + directions with no shapes (Metrolink publishes none) get a line
    # drawn through the stops of their longest trip instead.
    drawn = {(rid, d) for (rid, d), counts in shape_use.items() for sid in [counts.most_common(1)[0][0]] if len(points.get(sid, ())) >= 2}
    no_shape = {(rid, d) for (rid, d, _h) in trips.values()} - drawn
    stop_paths = defaultdict(list)  # trip_id -> [(sequence, stop_id)], only for those
    stop_routes = defaultdict(set)
    trip_dest = {}
    trip_last = {}  # trip_id -> (sequence, stop_id)
    for st in rows(zf, "stop_times.txt"):
        trip = trips.get(st["trip_id"])
        if not trip:
            continue
        stop_routes[st["stop_id"]].add(trip[0])
        tid = st["trip_id"]
        if tid not in trip_dest:
            trip_dest[tid] = st.get("destination_code") or st.get("stop_headsign") or ""
        seq = int(st.get("stop_sequence") or 0)
        if (trip[0], trip[1]) in no_shape:
            stop_paths[tid].append((seq, st["stop_id"]))
        if tid not in trip_last or seq > trip_last[tid][0]:
            trip_last[tid] = (seq, st["stop_id"])

    headsigns = defaultdict(Counter)
    for tid, (route_id, direction, headsign) in trips.items():
        name = headsign or trip_dest.get(tid) or ""
        if not name and tid in trip_last:
            name = stops.get(trip_last[tid][1], {}).get("name", "")
        if name:
            headsigns[(route_id, direction)][tidy(name)] += 1
    for (route_id, direction), counts in headsigns.items():
        routes[route_id]["to"][direction] = counts.most_common(1)[0][0]

    # ---- stops: served stops, platforms folded into their stations ----
    platforms = {}
    for sid, s in stops.items():
        if s["type"] == 0 and s["parent"] and s["parent"] in stops:
            platforms[sid] = s["parent"]
            stop_routes[s["parent"]] |= stop_routes.get(sid, set())

    out_stops = {}
    for sid, s in stops.items():
        if s["lat"] is None or s["type"] > 1 or sid in platforms:
            continue
        served = stop_routes.get(sid)
        if not served:
            continue
        code = s["code"] if s["code"] != sid else ""
        out_stops[sid] = [sid, s["name"], rnd(s["lat"]), rnd(s["lon"]), sorted(served), 1 if s["type"] == 1 else 0, code]

    # Fold stops that share a stop_code within ALIAS_METRES, and map codes to ids,
    # so realtime feeds that use either one find the stop.
    aliases = {}
    by_code = defaultdict(list)
    for sid, row in out_stops.items():
        code = stops[sid]["code"]
        if code:
            by_code[code].append(sid)
    for code, ids in by_code.items():
        keep = ids[0]
        for other in ids[1:]:
            a, b = out_stops[keep], out_stops[other]
            if metres((a[2], a[3]), (b[2], b[3])) <= ALIAS_METRES:
                a[4] = sorted(set(a[4]) | set(b[4]))
                aliases[other] = keep
                del out_stops[other]
        if code not in out_stops and code not in stops:
            aliases[code] = keep


    features = []
    for shape_id, pts in points.items():
        coords = []
        for _seq, lon, lat in sorted(pts):
            if not coords or coords[-1] != [lon, lat]:
                coords.append([lon, lat])
        if len(coords) < 2:
            continue
        coords = simplify(coords)
        route_id = wanted[shape_id]
        features.append({
            "type": "Feature",
            "properties": {"route_id": route_id},
            "geometry": {"type": "LineString", "coordinates": coords},
        })
    longest = {}
    for tid, path in stop_paths.items():
        key = (trips[tid][0], trips[tid][1])
        if key not in longest or len(path) > len(longest[key]):
            longest[key] = path
    for (route_id, _direction), path in sorted(longest.items()):
        coords = []
        for _seq, sid in sorted(path):
            stop = stops.get(sid)
            stop = stops.get(stop["parent"], stop) if stop and stop["parent"] else stop
            if stop and stop["lat"] is not None and (not coords or coords[-1] != [rnd(stop["lon"]), rnd(stop["lat"])]):
                coords.append([rnd(stop["lon"]), rnd(stop["lat"])])
        if len(coords) >= 2:
            features.append({"type": "Feature", "properties": {"route_id": route_id}, "geometry": {"type": "LineString", "coordinates": coords}})
    # Bus lines first, so rail draws on top.
    features.sort(key=lambda f: (routes[f["properties"]["route_id"]]["type"] != 3, f["properties"]["route_id"]))

    used = set(r for row in out_stops.values() for r in row[4]) | {f["properties"]["route_id"] for f in features}
    routes = {rid: r for rid, r in routes.items() if rid in used}
    return routes, sorted(out_stops.values(), key=lambda row: row[0]), platforms, aliases, features


def write_json(path, data):
    """Write compact JSON, leaving the file alone when only `generated` would change."""
    try:
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        if {k: v for k, v in old.items() if k != "generated"} == {k: v for k, v in data.items() if k != "generated"}:
            return
    except (OSError, ValueError):
        pass
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("agencies", nargs="*", help=f"agencies to build (default: all of {', '.join(AGENCIES)})")
    parser.add_argument("--zip", action="append", default=[], metavar="AGENCY=PATH", help="use a local GTFS zip")
    parser.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data"), help="output folder")
    args = parser.parse_args()

    local = dict(z.split("=", 1) for z in args.zip)
    chosen = args.agencies or (list(local) if local else list(AGENCIES))
    unknown = [a for a in chosen if a not in AGENCIES]
    if unknown:
        parser.error(f"unknown agency: {', '.join(unknown)}")

    failed = []
    for agency_id in chosen:
        conf = AGENCIES[agency_id]
        tmp = None
        try:
            if agency_id in local:
                zip_path, source = local[agency_id], conf["urls"][0]
            else:
                fd, tmp = tempfile.mkstemp(suffix=".zip")
                os.close(fd)
                source = download(conf["urls"], tmp)
                zip_path = tmp
            routes, stops, platforms, aliases, features = build(zip_path, agency_id, conf)
        except Exception as err:  # noqa: BLE001 - keep the last good data for this agency
            print(f"{agency_id}: FAILED ({err}); keeping existing data", file=sys.stderr)
            failed.append(agency_id)
            continue
        finally:
            if tmp:
                os.remove(tmp)

        folder = os.path.join(args.out, agency_id)
        os.makedirs(folder, exist_ok=True)
        generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        meta = {"agency": agency_id, "name": conf["name"], "color": conf["color"], "source": source, "generated": generated}
        write_json(os.path.join(folder, "routes.json"), {**meta, "routes": routes})
        write_json(os.path.join(folder, "stops.json"), {**meta, "stops": stops, "platforms": platforms, "aliases": aliases})
        write_json(os.path.join(folder, "lines.geojson"), {"type": "FeatureCollection", "features": features})
        print(f"{agency_id}: {len(routes)} routes, {len(stops)} stops, {len(features)} lines")

    if failed and len(failed) == len(chosen):
        sys.exit(1)


if __name__ == "__main__":
    main()

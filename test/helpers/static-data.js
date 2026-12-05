// Builds data/<agency>/ files from the fixture GTFS zip with the real build
// script (scripts/build_static.py), in a temp dir, and points the app at it.
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIXTURE_ZIP = path.join(root, "test", "fixtures", "mini-gtfs.zip");

const python = process.env.PYTHON || "python3";

// Copies the fixture zip without shapes.txt, like Metrolink's feed.
async function shapelessFixture(dir) {
    const out = path.join(dir, "no-shapes.zip");
    const code = `import sys, zipfile
src, dst = zipfile.ZipFile(sys.argv[1]), zipfile.ZipFile(sys.argv[2], "w")
for name in src.namelist():
    if name != "shapes.txt":
        dst.writestr(name, src.read(name))
dst.close()`;
    await promisify(execFile)(python, ["-c", code, FIXTURE_ZIP, out]);
    return out;
}

// Every agency gets the fixture except those in `skip`, which stay unbuilt.
// Metrolink gets it without shapes.txt.
export async function buildStaticData(skip = []) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "metrogo-data-"));
    const noShapes = await shapelessFixture(dir);
    const agencies = ["lametro-rail", "lametro-bus", "metrolink", "foothill", "pasadena", "octa"].filter((a) => !skip.includes(a));
    const zipFor = (a) => (a === "metrolink" ? noShapes : FIXTURE_ZIP);
    const args = [path.join(root, "scripts", "build_static.py"), "--out", dir, ...agencies.flatMap((a) => ["--zip", `${a}=${zipFor(a)}`])];
    await promisify(execFile)(python, args);
    process.env.GTFS_DATA_DIR = dir;
    return dir;
}

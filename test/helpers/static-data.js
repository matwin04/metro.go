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

// Every agency gets the fixture except those in `skip`, which stay unbuilt.
export async function buildStaticData(skip = []) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "metrogo-data-"));
    const agencies = ["lametro-rail", "lametro-bus", "metrolink", "foothill", "pasadena", "octa"].filter((a) => !skip.includes(a));
    const args = [path.join(root, "scripts", "build_static.py"), "--out", dir, ...agencies.flatMap((a) => ["--zip", `${a}=${FIXTURE_ZIP}`])];
    await promisify(execFile)(process.env.PYTHON || "python3", args);
    process.env.GTFS_DATA_DIR = dir;
    return dir;
}

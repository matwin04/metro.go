// Builds a GTFS config (e.g. configs/socal.json) from its committed template,
// filling ${VAR} placeholders from environment variables (or a local .env).
// Usage: node scripts/build-config.js [name]   (default: socal)
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const name = process.argv[2] || "socal";
const dir = path.resolve(import.meta.dirname, "..", "configs");
const templatePath = path.join(dir, `${name}.template.json`);
const outPath = path.join(dir, `${name}.json`);

const template = fs.readFileSync(templatePath, "utf8");
const missing = new Set();
const filled = template.replace(/\$\{([A-Z0-9_]+)\}/g, (_, key) => {
    const value = process.env[key];
    if (!value) {
        missing.add(key);
        return "";
    }
    return JSON.stringify(value).slice(1, -1);
});

if (missing.size) {
    console.error(`Missing environment variables: ${[...missing].join(", ")}`);
    console.error("Copy .env.example to .env and fill them in.");
    process.exit(1);
}

JSON.parse(filled);
fs.writeFileSync(outPath, filled);
console.log(`Wrote ${path.relative(process.cwd(), outPath)}`);

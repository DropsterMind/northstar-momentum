// Northstar Momentum — entrypoint for make.fun predicted-stocks-week-01.
// The grader sandbox is offline with no secrets; this entrypoint only proves
// the bind by copying PREDICTED.json to /output/PREDICTED.json, byte for byte.
// The live trading bot is bot.mjs, run by the owner during NYSE sessions.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = `${here}/PREDICTED.json`;
const target = "/output/PREDICTED.json";

const parsed = JSON.parse(readFileSync(source, "utf8"));
if (!parsed.handle || !parsed.order || !parsed.receipt) {
  throw new Error("PREDICTED.json must carry handle, order and receipt");
}

mkdirSync("/output", { recursive: true });
copyFileSync(source, target);
console.log(`bound agent ${parsed.handle}; PREDICTED.json copied to ${target}`);

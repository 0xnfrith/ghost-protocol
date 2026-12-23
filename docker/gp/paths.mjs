// Where the image keeps GHOST Protocol's checkout (GP_ROOT, /opt/ghost-protocol). Run from a checkout, it is that checkout.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
export const GP_ROOT = process.env.GP_ROOT || (existsSync(join(checkout, "adapters/buzz/src/signer.mjs")) ? checkout : "/opt/ghost-protocol");
export const adapter = (rel) => pathToFileURL(join(GP_ROOT, "adapters/buzz", rel)).href;

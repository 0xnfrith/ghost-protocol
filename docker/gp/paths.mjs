// Where the image keeps GHOST Protocol's checkout (GP_ROOT, /opt/ghost-protocol). Run from a checkout, it is that checkout.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
export const GP_ROOT = process.env.GP_ROOT || (existsSync(join(checkout, "adapters/buzz/src/signer.mjs")) ? checkout : "/opt/ghost-protocol");
/** A module the plugin's hooks and the image's commands share (hooks/lib): docker/gp is a folder of its own in the image, so it is found by GP_ROOT. */
export const shared = (rel) => pathToFileURL(join(GP_ROOT, "hooks/lib", rel)).href;
export const adapter = (rel) => pathToFileURL(join(GP_ROOT, "adapters/buzz", rel)).href;

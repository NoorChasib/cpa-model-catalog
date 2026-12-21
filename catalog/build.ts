import { chmod, copyFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

const directory = Bun.env.BUILD_DIR || join(import.meta.dir, "dist");
await mkdir(directory, { recursive: true });
const destination = join(directory, "catalog");
const temporary = destination + ".new";
await $`bun build ${join(import.meta.dir, "server.ts")} --compile --aot --trim --trim-locales=en --no-compile-function-source --production --minify --outfile=${temporary}`;
await chmod(temporary, 0o755);

// The distroless runtime has its own UID. Set permissions on the volume copy
// without changing the checkout or relying on the host's umask.
const overrides = join(directory, "overrides.json");
await copyFile(join(import.meta.dir, "overrides.json"), overrides + ".new");
await chmod(overrides + ".new", 0o644);
await rename(overrides + ".new", overrides);
await rename(temporary, destination);

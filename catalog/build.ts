import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

const directory = Bun.env.BUILD_DIR || join(import.meta.dir, "dist");
await mkdir(directory, { recursive: true });
const destination = join(directory, "catalog");
const temporary = destination + ".new";
await $`bun build ${join(import.meta.dir, "server.ts")} --compile --aot --trim --trim-locales=en --no-compile-function-source --production --minify --outfile=${temporary}`;
await rename(temporary, destination);

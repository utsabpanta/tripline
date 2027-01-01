// Ship the demo project inside the CLI package so `tripline demo` works without the repo.
import { chmod, cp, rm } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../../../examples/checkout/", import.meta.url));
const to = fileURLToPath(new URL("../dist/demo/checkout/", import.meta.url));
await rm(to, { recursive: true, force: true });
await cp(from, to, { recursive: true, filter: (src) => !/node_modules|\.tripline|tripline\.test\./.test(relative(from, src)) });

// `npm link` makes the command executable only the first time, so a rebuild would leave it unusable.
await chmod(fileURLToPath(new URL("../dist/bin.js", import.meta.url)), 0o755);

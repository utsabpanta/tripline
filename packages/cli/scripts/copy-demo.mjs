// Ship the demo project inside the CLI package so `npx tripline demo` works without the repo.
import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../../../examples/checkout/", import.meta.url));
const to = fileURLToPath(new URL("../dist/demo/checkout/", import.meta.url));
await rm(to, { recursive: true, force: true });
await cp(from, to, { recursive: true, filter: (src) => !/node_modules|\.tripline|tripline\.test\./.test(src) });

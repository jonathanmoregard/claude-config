// tsc smoke input: needs ESM and the node types.
import { basename } from "node:path";

const dir: string = basename(import.meta.dirname);
console.log(dir);

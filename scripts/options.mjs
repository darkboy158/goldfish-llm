import { readFileSync } from "node:fs";
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const options = {
  bundle: true, platform: "node", target: "node20", format: "esm", charset: "utf8", legalComments: "none",
  define: { __VERSION__: JSON.stringify(version) },
};

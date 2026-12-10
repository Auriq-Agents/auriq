import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(HERE, "..", "site", "assets", "fonts");
mkdirSync(out, { recursive: true });
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const fams = [
  ["Geist", "Geist:wght@400..600"],
  ["Geist Mono", "Geist+Mono:wght@400..500"],
];
let css = "";
for (const [name, q] of fams) {
  const t = await fetch(`https://fonts.googleapis.com/css2?family=${q}&display=swap`, { headers: { "user-agent": UA } }).then((r) => r.text());
  const blocks = t.split("/*").filter((b) => b.includes("@font-face"));
  for (const b of blocks) {
    const subset = b.slice(0, b.indexOf("*/")).trim();
    if (subset !== "latin") continue;
    const w = b.match(/font-weight:\s*([\d ]+);/)[1].trim();
    const url = b.match(/url\((https:[^)]+)\)/)[1];
    const file = `${name.replace(/ /g, "")}-${w.replace(/ /g, "_")}.woff2`;
    writeFileSync(path.join(out, file), Buffer.from(await fetch(url).then((r) => r.arrayBuffer())));
    const ur = b.match(/unicode-range:\s*([^;]+);/)[1];
    css += `@font-face{font-family:"${name}";font-style:normal;font-weight:${w};font-display:swap;src:url(/assets/fonts/${file}) format("woff2");unicode-range:${ur}}\n`;
    console.log(file);
  }
}
writeFileSync(path.join(HERE, "fonts.css"), css);

const fs = require("node:fs");
const path = require("node:path");

const files = ["README.md", "AGENTS.md", "SECURITY.md",
  ...fs.readdirSync("docs").filter(name => name.endsWith(".md")).map(name => "docs/" + name)];
const errors = [];
for (const file of files) {
  const markdown = fs.readFileSync(file, "utf8");
  for (const [, href] of markdown.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^(https?:|mailto:)/i.test(href)) continue;
    const [name, anchor] = href.split("#");
    const target = name ? path.resolve(path.dirname(file), decodeURIComponent(name)) : file;
    if (!fs.existsSync(target)) errors.push(file + " -> " + href);
    else if (anchor && target.endsWith(".md")) {
      const headings = [...fs.readFileSync(target, "utf8").matchAll(/^#+ (.+)$/gm)];
      const slug = text => text.trim().toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-");
      if (!headings.some(([, title]) => slug(title) === anchor)) errors.push(file + " -> " + href);
    }
  }
}

const api = fs.readFileSync("docs/API.md", "utf8");
const worker = fs.readFileSync("backend/src/index.ts", "utf8");
const routes = [...worker.matchAll(/app\.(get|post)\("([^"]+)"/g)];
if (!routes.length) throw new Error("No Worker routes found");
for (const [, method, route] of routes) {
  const label = route.startsWith("/ws/") ? route : method.toUpperCase() + " " + route;
  if (!api.includes(label)) errors.push("Missing API entry for " + label);
}
if (errors.length) throw new Error(errors.join("\n"));
console.log("Checked local links in %d documents and %d Worker routes.", files.length, routes.length);

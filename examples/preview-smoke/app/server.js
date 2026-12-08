const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

/**
 * The preview-smoke app: one page with the order list. It follows the factory's preview
 * convention: it listens on PORT, only on 127.0.0.1, and shows a banner with APP_PREVIEW_LABEL
 * when APP_PREVIEW is 1.
 */

function read(name, fallback) {
  try {
    return fs.readFileSync(path.join(__dirname, name), "utf8");
  } catch {
    return fallback;
  }
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
}

function page() {
  const banner =
    process.env.APP_PREVIEW === "1"
      ? `<div style="background:#fde68a;padding:8px;font-weight:bold">${escapeHtml(process.env.APP_PREVIEW_LABEL || "Preview")}</div>`
      : "";
  const steps = read("content.txt", "")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join("");
  const data = JSON.parse(read("data.json", '{"orders":[]}'));
  const orders = data.orders
    .map((o) => `<li>Order ${escapeHtml(o.id)}: ${escapeHtml(o.customer)}</li>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title></head><body>${banner}<h1>Orders</h1><h2>Built so far</h2><ul>${steps}</ul><h2>Sample orders</h2><ul>${orders || "<li>No orders yet</li>"}</ul></body></html>\n`;
}

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page());
});
server.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
const port = Number(process.env.PORT || 3000);
server.listen(port, "127.0.0.1", () => console.log(`listening on http://127.0.0.1:${port}`));

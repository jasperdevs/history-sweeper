// Reads comments.csv / posts.csv from Reddit's "request your data" download.
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0]);
}

export function readExport(name, text) {
  const match = /^(comment|post)(s|_headers)\b/i.exec(name);
  if (!match) throw new Error(`${name} isn't comments.csv or posts.csv`);
  const comment = match[1].toLowerCase() === "comment";
  const [head = [], ...rows] = parseCsv(text);
  const col = Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), i]));
  if (col.id === undefined && col.permalink === undefined) throw new Error(`${name} has no id or permalink column`);
  const items = [];
  for (const r of rows) {
    const get = (k) => (col[k] === undefined ? "" : (r[col[k]] ?? "").trim());
    const link = get("permalink");
    const fromLink = /\/comments\/([a-z0-9]+)(?:\/[^/]*\/([a-z0-9]+))?/i.exec(link);
    const id = (get("id") || (comment ? fromLink?.[2] : fromLink?.[1]) || "").toLowerCase().replace(/^t[13]_/, "");
    if (!/^[a-z0-9]+$/.test(id)) continue;
    items.push({
      id: (comment ? "t1_" : "t3_") + id, type: comment ? "comment" : "post",
      sub: get("subreddit").replace(/^\/?r\//, "") || /\/r\/([^/]+)/.exec(link)?.[1] || "unknown",
      title: get("title"), text: get("body"), score: null,
      time: Date.parse(get("date").replace(" UTC", "Z").replace(" ", "T")) || 0,
      url: /^https:\/\/www\.reddit\.com\//.test(link) ? link : "", editable: comment,
    });
  }
  return items;
}

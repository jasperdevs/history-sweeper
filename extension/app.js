import { Stopped, breakLeft, connect, estimate, expectUser, hooks, icons, lookup, newJob, overwrite, remove, scanNewest, scanOlder, sleep, spread } from "./reddit.js";
import { readExport } from "./csv.js";

const $ = (id) => document.getElementById(id);
const PAGE = 60;
const num = (n) => n.toLocaleString();
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const badge = (text) => { chrome.action.setBadgeBackgroundColor({ color: "#d93900" }); chrome.action.setBadgeText({ text }); };

const items = new Map(); // id -> item
const ticked = new Set(); // ids chosen for deleting
const subs = new Set(); // communities to show; empty means all
let user = null, type = "all", shown = PAGE, rows = [], drawn = "";
let search = null; // the running scan, if any
let older = []; // lists still to search for older ones
const deleted = new Set(); // confirmed gone; Reddit's lists can lag behind
let busy = false; // deleting or adding files

// ---------- filtering ----------
const SORTS = {
  new: (a, b) => b.time - a.time, old: (a, b) => a.time - b.time,
  high: (a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity), low: (a, b) => (a.score ?? Infinity) - (b.score ?? Infinity),
};
function filtered() {
  const word = $("word").value.trim().toLowerCase();
  const before = $("before").value ? new Date(`${$("before").value}T00:00`).getTime() : 0;
  const below = $("below").value === "" ? null : Number($("below").value);
  // Unknown dates and scores never match a date or score filter.
  return [...items.values()].filter((i) =>
    (!before || (i.time && i.time < before)) && (below === null || (i.score !== null && i.score < below)) &&
    (!word || (i.find ??= `${i.title}\n${i.text}`.toLowerCase()).includes(word)));
}
const chosen = () => rows.filter((i) => ticked.has(i.id));

// ---------- drawing ----------
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}
function icon(d) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), path = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("viewBox", "0 0 20 20"); path.setAttribute("d", d); svg.append(path);
  return svg;
}
const COLORS = ["#0079d3", "#7a5af8", "#0a8a6a", "#c2410c", "#b4308c", "#46707f", "#8a6d00", "#3f6ad8"];
const subName = (s) => (s.startsWith("u_") ? `u/${s.slice(2)}` : `r/${s}`);
function avatar(s) {
  const e = el("i", { textContent: s.replace(/^u_/, "")[0]?.toUpperCase() ?? "?", ariaHidden: "true" });
  e.style.background = COLORS[[...s].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
  e.dataset.sub = s;
  showLogo(e);
  return e;
}
// The letter stays until the logo has loaded, and for communities without one.
const logos = new Map(); // community -> picture address, "" if none
function showLogo(e) {
  const src = logos.get(e.dataset.sub);
  if (!src || e.querySelector("img")) return;
  const img = el("img", { alt: "", decoding: "async", referrerPolicy: "no-referrer", hidden: true });
  img.onload = () => { img.hidden = false; };
  img.onerror = () => { img.remove(); logos.set(e.dataset.sub, ""); };
  img.src = src;
  e.append(img);
}
async function loadLogos(job) {
  const need = new Map();
  for (const i of items.values()) if (i.subId && !logos.has(i.sub)) need.set(i.sub, i.subId);
  await icons([...need], (found) => {
    for (const [s, src] of found) logos.set(s, src);
    document.querySelectorAll("i[data-sub]").forEach(showLogo);
  }, job).catch(() => {}); // only decoration, so never worth an error
}
function ago(time) {
  const days = (Date.now() - time) / 864e5;
  if (days < 1) return "today";
  if (days < 30) return `${Math.floor(days)}d ago`;
  return days < 365 ? `${Math.floor(days / 30)}mo ago` : `${Math.floor(days / 365)}y ago`;
}
function row(i) {
  const box = el("input", { type: "checkbox", checked: ticked.has(i.id) });
  box.onchange = () => { box.checked ? ticked.add(i.id) : ticked.delete(i.id); drawChoice(); };
  const top = el("div", { className: "top" }, avatar(i.sub), el("b", { textContent: subName(i.sub) }));
  if (i.time) top.append(el("span", { textContent: `• ${ago(i.time)}`, title: new Date(i.time).toLocaleString() }));
  if (i.type === "comment" && i.title) top.append(el("span", { className: "thread", textContent: `• ${i.title}` }));
  const main = el("div", {}, top);
  if (i.type === "post") main.append(el("div", { className: "title", textContent: i.title || "(no title)" }));
  if (i.text || i.type === "comment") main.append(el("div", { className: "body", textContent: i.text || "(no text)" }));
  const foot = el("div", { className: "foot" });
  if (i.score !== null) foot.append(el("span", { title: "Score" }, icon("M10 3l6 7h-3.500v6h-5v-6H4z"), num(i.score)));
  if (i.url) foot.append(el("a", { href: i.url, target: "_blank", rel: "noreferrer", textContent: "View" }));
  main.append(foot);
  return el("li", {}, el("label", {}, box, main));
}
function drawChoice() {
  const n = chosen().length;
  $("count").textContent = n && n < rows.length ? `${num(n)} of ${num(rows.length)}` : rows.length ? `Select all ${num(rows.length)}` : "0 items";
  $("allRows").checked = n > 0 && n === rows.length;
  $("allRows").indeterminate = n > 0 && n < rows.length;
  $("allRows").disabled = !rows.length;
  $("bar").hidden = !n;
  $("barText").textContent = `${num(n)} selected`;
  $("delete").textContent = `Delete ${num(n)}`;
}
function drawList() {
  const now = rows.slice(0, shown), key = now.map((i) => i.id).join();
  if (key !== drawn || !now.length) { // leave the list alone when nothing in view changed
    drawn = key;
    $("list").replaceChildren(...now.map(row));
    if (!now.length) $("list").append(el("li", { className: "empty", textContent: items.size ? "Nothing matches. Try clearing your search or filters." : search ? "Still looking…" : "Nothing left that Reddit shows. Older ones can turn up later, so scan again in a few days or add your data files." }));
  } else {
    $("list").querySelectorAll("input").forEach((box, n) => { box.checked = ticked.has(now[n].id); });
  }
  drawChoice();
}
function drawSubs(list) {
  const counts = new Map([...subs].map((s) => [s, 0]));
  for (const i of list) counts.set(i.sub, (counts.get(i.sub) ?? 0) + 1);
  const find = $("subFind").value.trim().toLowerCase().replace(/^r\//, "");
  const names = [...counts].filter(([s]) => s.toLowerCase().includes(find)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = $("subs").scrollTop, focused = document.activeElement?.closest?.(".sub")?.value;
  $("subs").replaceChildren(...names.map(([s, n]) => {
    const b = el("button", { className: "sub", ariaPressed: String(subs.has(s)), title: subName(s), value: s }, avatar(s), el("span", { textContent: subName(s) }), el("b", { textContent: num(n) }));
    b.onclick = () => { subs.has(s) ? subs.delete(s) : subs.add(s); refilter(); };
    return b;
  }));
  if (!names.length) $("subs").append(el("p", { textContent: "No community by that name." }));
  $("subs").scrollTop = top;
  if (focused) [...$("subs").children].find((b) => b.value === focused)?.focus({ preventScroll: true });
  $("subClear").hidden = !subs.size;
}
function draw() {
  const match = filtered();
  const inSubs = subs.size ? match.filter((i) => subs.has(i.sub)) : match;
  const ofType = (list, t) => (t === "all" ? list : list.filter((i) => i.type === t));
  for (const b of $("tabs").querySelectorAll("[data-type]")) {
    b.ariaPressed = String(b.dataset.type === type);
    b.querySelector("b").textContent = num(ofType(inSubs, b.dataset.type).length);
  }
  rows = ofType(inSubs, type).sort(SORTS[$("sort").value]);
  $("reset").hidden = !($("before").value || $("below").value);
  drawSubs(ofType(match, type));
  drawList();
}
const refilter = () => { shown = PAGE; draw(); };
new IntersectionObserver(([e]) => {
  if (!e.isIntersecting || shown >= rows.length) return;
  const from = shown;
  shown += PAGE;
  $("list").append(...rows.slice(from, shown).map(row));
  drawn = rows.slice(0, shown).map((i) => i.id).join();
}, { rootMargin: "900px" }).observe($("end"));

// ---------- finding ----------
function add(found) {
  let fresh = 0;
  for (const i of found) if (!items.has(i.id) && !deleted.has(i.id)) { items.set(i.id, i); fresh++; }
  return fresh;
}
const held = (secs, offline) => (secs ? `Reddit needs a short break. ${secs}s` : offline ? "Can't reach Reddit. Trying again…" : "");
function begin(say) {
  const job = search = newJob();
  hooks.onWait = (s, off) => { if (search === job && held(s, off)) say(held(s, off)); };
  $("scan").disabled = $("again").disabled = true;
  return job;
}
function finish(job) {
  if (search !== job) return; // something newer took over
  search = null;
  $("scan").disabled = $("again").disabled = false;
}
async function find() {
  if (search || busy) return;
  const open = !$("work").hidden;
  const say = (t) => { $(open ? "note" : "startMsg").textContent = t; };
  const job = begin(say);
  $("help").hidden = true;
  say("Connecting…");
  try {
    const name = await connect(job);
    if (!name) { say("You're not logged in to Reddit on this page."); $("help").hidden = false; return; }
    user = name; items.clear(); ticked.clear(); older = [];
    older = await scanNewest(user, (found) => { const n = add(found); say(`Found ${num(items.size)}…`); return n; }, job);
    $("who").textContent = `u/${user}`; $("who").hidden = false;
    $("start").hidden = true; $("work").hidden = false;
  } catch (e) {
    job.stop(); // the other list may still be reading
    if (!(e instanceof Stopped)) say(`That didn't work. ${e.message}. Try again in a minute.`);
    return;
  } finally { finish(job); if (open) draw(); }
  dig();
}
// The list is usable already. This looks for older ones and loads logos behind it.
async function dig() {
  const say = (t) => { $("note").textContent = t; };
  const job = begin(say);
  say("");
  draw();
  try {
    const logos = loadLogos(job);
    if (older.length) {
      let last = Date.now();
      await scanOlder(user, older, (found) => {
        if (job.stopped) return 0;
        const n = add(found);
        say("Looking for older ones…");
        if (n && Date.now() - last > 1500) { last = Date.now(); draw(); }
        return n;
      }, job);
      older = [];
    }
    await logos;
    await loadLogos(job); // communities that only turned up in the older ones
    if (search === job) say("");
  } catch {
    job.stop();
    if (search === job) say("Couldn't finish looking for older ones.");
  } finally { finish(job); if (!busy) draw(); }
}
$("scan").onclick = $("again").onclick = find;

$("csv").onchange = async () => {
  if (busy) return;
  search?.stop();
  busy = true;
  const job = newJob(), say = (t) => { $("csvMsg").textContent = t; };
  hooks.onWait = (s, off) => { if (held(s, off)) say(held(s, off)); };
  try {
    const fresh = new Map();
    for (const f of $("csv").files) for (const i of readExport(f.name, await f.text())) if (!items.has(i.id)) fresh.set(i.id, i);
    await expectUser(user, job);
    const live = await lookup([...fresh.keys()], job, (n) => say(`Checking ${num(n)} of ${num(fresh.size)}…`));
    let added = 0;
    for (const [id, i] of fresh) {
      const now = live.get(id);
      if (now && now.author !== user) continue; // already deleted, or not yours
      items.set(id, now ?? i);
      added++;
    }
    say(`Added ${plural(added, "older one")}. Skipped ${num(fresh.size - added)} already deleted or not yours.`);
  } catch (e) { say(`Couldn't add those. ${e.message}.`); }
  finally { busy = false; $("csv").value = ""; dig(); }
};

// ---------- deleting ----------
function summary(list) {
  const c = list.filter((i) => i.type === "comment").length, p = list.length - c;
  return [c && plural(c, "comment"), p && plural(p, "post")].filter(Boolean).join(" and ");
}
function duration(secs) {
  const m = Math.round(secs / 60);
  return m < 1 ? "Less than a minute" : m < 60 ? `About ${plural(m, "minute")}` : `About ${plural(Math.round(m / 6) / 10, "hour")}`;
}
$("delete").onclick = () => {
  const list = chosen();
  if (busy || !list.length) return;
  const from = new Set(list.map((i) => i.sub));
  $("cTitle").textContent = `Delete ${summary(list)}?`;
  $("cText").textContent = `From ${from.size === 1 ? subName([...from][0]) : plural(from.size, "community", "communities")}. You can't undo this.`;
  $("typed").value = ""; $("go").disabled = true; $("over").checked = false;
  $("confirm").returnValue = "";
  $("confirm").onclose = () => { if ($("confirm").returnValue === "yes" && $("typed").value.trim().toUpperCase() === "DELETE") run(list, $("over").checked); };
  $("confirm").showModal();
  $("typed").focus();
};
$("typed").oninput = () => { $("go").disabled = $("typed").value.trim().toUpperCase() !== "DELETE"; };

// The running delete. Stop ends job at once; finish covers what's already begun
// (deleting blanked items, the last check) and ends on a second press.
let current = null;
async function run(list, over) {
  search?.stop();
  busy = true;
  const job = newJob(), last = newJob(), me = current = { job, last, paused: false };
  const gone = new Set(), unsure = new Set(), failed = new Set();
  const blanked = new Set(), unblanked = new Set(); // overwritten and not yet deleted; refused the overwrite
  let sent = 0, unchecked = [], checks = Promise.resolve(), problem = null, wait = "";
  const began = Date.now();

  $("rBar").hidden = false; $("rBar").max = list.length;
  $("pause").textContent = "Pause"; $("stop").textContent = "Stop"; $("pause").hidden = $("stop").hidden = false; $("done").hidden = true;
  const show = () => {
    const over10 = sent >= 10 && sent < list.length;
    $("rTitle").textContent = job.stopped ? "Stopping…" : me.paused ? "Paused" : sent === list.length ? "Checking they're gone…" : "Deleting…";
    $("rBar").value = sent;
    $("rText").textContent = `${num(sent)} of ${num(list.length)}`;
    const calls = (list.length - sent) * (over ? 2 : 1), each = (Date.now() - began) / 1000 / (sent * (over ? 2 : 1));
    $("rLeft").textContent = wait || (job.stopped ? "Finishing what was already sent." : me.paused ? "" : `${over10 ? `${duration(estimate(calls, each))} left. ` : ""}Stay on this page. Other tabs are fine.`);
    badge(`${Math.floor(sent / list.length * 100)}%`);
  };
  me.show = show;
  hooks.onWait = (s, off) => { const t = held(s, off); if (t !== wait) { wait = t; show(); } };
  show(); $("run").showModal();

  const ready = async () => {
    while (me.paused && !job.stopped) await sleep(200);
    if (job.stopped || problem) throw new Stopped();
  };
  const erase = async (i) => {
    await ready();
    if (over && i.editable && !blanked.has(i.id)) {
      if (await overwrite(i, ".", job)) blanked.add(i.id); else unblanked.add(i.id);
    }
    await remove(i, blanked.has(i.id) ? last : job); // never leave one blanked but not deleted
    blanked.delete(i.id);
  };
  const refused = (e) => e.status === 403 || e.status === 404;
  // Reddit answers "OK" even when a delete didn't happen, so look each one up afterwards.
  const verify = async (batch, j) => {
    await sleep(1500);
    const now = await lookup(batch.map((i) => i.id), j);
    return batch.filter((i) => {
      const t = now.get(i.id);
      if (t && t.author !== "[deleted]") return true;
      (t ? gone : unsure).add(i.id);
      deleted.add(i.id); items.delete(i.id); ticked.delete(i.id);
      return false;
    });
  };
  const check = async (batch, j, again) => {
    let still = await verify(batch, j);
    if (still.length && again) {
      await spread(still, (i) => erase(i).catch((e) => { if (!refused(e)) throw e; }))
        .catch((e) => { if (!(e instanceof Stopped)) throw e; }); // stopped: still look at how they ended up
      still = await verify(still, j);
    }
    for (const i of still) failed.add(i.id);
  };
  const unsettled = (batch) => batch.filter((i) => !gone.has(i.id) && !unsure.has(i.id) && !failed.has(i.id));
  const queueCheck = () => {
    const batch = unchecked; unchecked = [];
    checks = checks.then(() => check(batch, job, true)).catch(() => { unchecked.push(...unsettled(batch)); });
  };

  try {
    await expectUser(user, job);
    await spread(list, async (i) => {
      try { await erase(i); unchecked.push(i); }
      catch (e) {
        if (!refused(e)) { if (!(e instanceof Stopped)) problem ??= e; throw e; }
        failed.add(i.id);
      }
      sent++; show();
      if (unchecked.length >= 100) queueCheck();
    });
  } catch (e) { if (!(e instanceof Stopped)) problem ??= e; }
  await checks;
  // After Stop, don't sit through one of Reddit's breaks just to check.
  if (unchecked.length && !(job.stopped && breakLeft() > 5)) {
    await check(unchecked, last, !job.stopped && !problem).catch(() => {});
  }
  unchecked = unsettled(unchecked);

  current = null; busy = false; hooks.onWait = () => {};
  const stopped = job.stopped, left = list.length - gone.size - unsure.size - failed.size - unchecked.length;
  const out = [`${num(gone.size)} deleted.`];
  if (unchecked.length) out.push(`${num(unchecked.length)} sent, but not checked. Scan again to see if they're gone.`);
  if (unsure.size) out.push(`${num(unsure.size)} sent, but Reddit won't show if they're gone.`);
  if (failed.size) out.push(`${num(failed.size)} didn't delete. You can try again.`);
  if (left) out.push(`${num(left)} not done.`);
  if (unblanked.size) out.push(`Reddit didn't let ${num(unblanked.size)} be erased first.`);
  if (blanked.size) out.push(`${num(blanked.size)} erased but not deleted. Delete those again.`);
  $("rTitle").textContent = problem ? "Stopped early" : stopped ? "Stopped" : gone.size === list.length ? "All done" : "Finished";
  $("rBar").hidden = true; $("rText").textContent = out.join(" "); $("rLeft").textContent = problem ? `${problem.message}.` : "";
  $("pause").hidden = $("stop").hidden = true; $("done").hidden = false; $("done").focus();
  badge("✓");
  dig(); // pick the search for older ones back up
}
$("pause").onclick = () => { current.paused = !current.paused; $("pause").textContent = current.paused ? "Resume" : "Pause"; current.show(); };
$("stop").onclick = () => {
  if (current.job.stopped) { current.last.stop(); return; }
  current.job.stop(); current.paused = false;
  $("stop").textContent = "Stop now"; $("pause").hidden = true;
  current.show();
};
$("done").onclick = () => { $("run").close(); badge(""); };
$("run").oncancel = (e) => { if (busy) e.preventDefault(); else badge(""); };
$("run").onclose = () => { if (busy && current) $("run").showModal(); }; // Chrome closes it anyway after several Escs
addEventListener("beforeunload", (e) => { if (busy) e.preventDefault(); });
badge("");

// ---------- the rest of the controls ----------
chrome.runtime.onMessage.addListener((msg, _, reply) => {
  if (!msg?.ping) return;
  chrome.tabs.getCurrent().then((t) => { if (t.id === msg.ping) reply(true); });
  return true;
});
$("cancel").onclick = () => $("confirm").close("no");
$("backup").onclick = () => {
  const data = chosen().map(({ type, sub, title, text, score, time, url, id }) => ({ type, community: sub, title, text, score, date: time ? new Date(time).toISOString() : null, url, id }));
  const href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  el("a", { href, download: `reddit-${user}-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
};
for (const id of ["hide", "old", "login"]) $(id).onclick = () => chrome.runtime.sendMessage(id);
for (const b of $("tabs").querySelectorAll("[data-type]")) b.onclick = () => { type = b.dataset.type; refilter(); };
let typing;
for (const id of ["word", "before", "below", "subFind"]) $(id).oninput = () => { clearTimeout(typing); typing = setTimeout(refilter, 120); };
$("sort").onchange = refilter;
$("subClear").onclick = () => { subs.clear(); refilter(); };
$("reset").onclick = () => { $("before").value = $("below").value = ""; refilter(); };
$("allRows").onchange = () => { for (const i of rows) $("allRows").checked ? ticked.add(i.id) : ticked.delete(i.id); drawList(); };

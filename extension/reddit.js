// Talks to Reddit from the page this panel sits on, with the login that page has.

const worker = new Worker("timer.js"); // timers in a worker keep time in hidden tabs
const waiting = new Map();
let timerId = 0;
worker.onmessage = ({ data }) => { waiting.get(data)?.(); waiting.delete(data); };
export const sleep = (ms) => new Promise((done) => {
  const id = ++timerId;
  waiting.set(id, done);
  worker.postMessage({ id, ms });
});

export class Stopped extends Error {}
// Anything cancellable gets one of these. Call stop() to end it.
export const newJob = () => ({ stopped: false, stop() { this.stopped = true; } });

// ---------- going as fast as Reddit allows ----------
// Every request takes a turn here. We start quick, slow down when Reddit
// complains, and wait out the clock when its allowance is used up.
export const LANES = 4;
const fastest = Number(new URLSearchParams(location.search).get("pace")) || 250;
const speed = { gap: fastest, next: 0, until: 0, left: NaN, total: NaN, reset: 0 };
// onWait(seconds, offline): called while held up, and with 0 once things move again.
export const hooks = { onWait: () => {} };
export const breakLeft = () => Math.max(0, speed.until - Date.now()) / 1000;
// Seconds that n more requests should take, counting Reddit's breaks when it told us its allowance.
export function estimate(n, each) {
  const extra = n - speed.left;
  if (!(extra > 0 && speed.total > 0)) return n * each;
  return Math.max(n * each, speed.reset + (Math.ceil(extra / speed.total) - 1) * 600 + ((extra - 1) % speed.total + 1) * each);
}
// Waits, but gives up as soon as the job is stopped.
async function hold(ms, job) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (job.stopped) throw new Stopped();
    await sleep(Math.min(300, end - Date.now()));
  }
}

async function turn(job) {
  for (;;) {
    if (job.stopped) throw new Stopped();
    const now = Date.now();
    if (now >= speed.until && now >= speed.next) {
      speed.next = now + speed.gap;
      return;
    }
    if (speed.until > now) hooks.onWait(Math.ceil((speed.until - now) / 1000));
    await sleep(Math.min(500, Math.max(speed.until, speed.next) - now));
  }
}
function learn(r) {
  if (r.left >= 0) Object.assign(speed, { left: r.left, total: r.left + r.used, reset: r.reset || 0 });
  if (r.status === 429) {
    const secs = r.retry || r.reset || 20;
    speed.until = Math.max(speed.until, Date.now() + secs * 1000 + 500);
    speed.gap = Math.min(3000, speed.gap * 1.3);
  } else if (r.status === 200) {
    hooks.onWait(0);
    speed.gap = Math.max(fastest, speed.gap * 0.99);
    if (r.left <= LANES && r.reset > 0) speed.until = Math.max(speed.until, Date.now() + r.reset * 1000 + 500);
  }
}

// ---------- requests ----------
let modhash = "";
let expected = null;

// Runs inside the Reddit page.
async function inPage(path, form, hash) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30000);
  try {
    const res = await fetch(path, {
      method: form ? "POST" : "GET",
      credentials: "include",
      cache: "no-store",
      signal: stop.signal,
      headers: form ? { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "X-Modhash": hash } : { Accept: "application/json" },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const h = (n) => parseFloat(res.headers.get(n));
    return {
      status: res.status, text: await res.text(),
      left: h("x-ratelimit-remaining"), used: h("x-ratelimit-used"), reset: h("x-ratelimit-reset"), retry: h("retry-after"),
    };
  } catch (e) {
    return { status: 0, text: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

let tab = null;
async function send(path, form) {
  try {
    tab ??= await chrome.tabs.getCurrent();
    const [out] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inPage, args: [path, form ?? null, modhash] }),
      sleep(45000).then(() => { throw new Error("timed out"); }),
    ]);
    return out.result ?? { status: 0, text: "no result" };
  } catch (e) {
    return { status: 0, text: String(e) };
  }
}

export async function call(path, form, job, tries = 6) {
  let failures = 0, refusals = 0, renewed = false;
  for (;;) {
    await turn(job);
    const r = await send(path, form && { ...form, uh: modhash, api_type: "json" });
    learn(r);
    if (r.status === 429) {
      if (!form && ++refusals >= 6) throw new Error("Reddit is limiting your account right now");
      continue;
    }
    if (r.status === 200) {
      try { return JSON.parse(r.text); } catch { /* not the answer we wanted: counts as a failure */ }
    }
    if (r.status === 403 && form && !renewed) { // the key for writing went stale
      renewed = true;
      await renew(job);
      continue;
    }
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      throw Object.assign(new Error(`Reddit refused (${r.status})`), { status: r.status });
    }
    if (++failures >= tries) throw Object.assign(new Error(r.status ? `Reddit had an error (${r.status})` : "Reddit can't be reached"), { status: r.status });
    if (failures > 2) hooks.onWait(0, true);
    await hold(Math.min(30000, 500 * 2 ** failures), job);
  }
}

// Returns the username, or null when this page isn't logged in.
export async function connect(job, only) {
  let me;
  try { me = await call("/api/me.json", null, job, 3); }
  catch (e) {
    if (e.status === 401 || e.status === 403) return null; // how Reddit answers when logged out
    throw e;
  }
  const d = me?.name ? me : me?.data; // Reddit uses both shapes
  if (!d?.name) return null;
  if (!d.modhash) throw new Error("Reddit didn't send the key needed for deleting");
  if (!only || d.name === only) modhash = d.modhash; // never pick up another account's key
  return d.name;
}
// Makes sure we're still on the account that was scanned.
export async function expectUser(name, job) {
  expected = name;
  const now = await connect(job, name);
  if (now !== name) throw new Error(now ? "You switched to a different Reddit account" : "You've been logged out of Reddit");
}
// Several requests can go stale together, so they share one renewal. It has its
// own job: one caller being stopped must not take the others down with it.
let renewing = null;
async function renew(job) {
  renewing ??= expectUser(expected, newJob()).finally(() => { renewing = null; });
  const done = renewing.then(() => true);
  done.catch(() => {});
  while (!(await Promise.race([done, sleep(300)]))) if (job.stopped) throw new Stopped();
}

export function toItem(thing) {
  const d = thing.data;
  const comment = thing.kind === "t1";
  return {
    id: d.name, type: comment ? "comment" : "post", sub: d.subreddit, subId: d.subreddit_id,
    title: (comment ? d.link_title : d.title) ?? "",
    text: (comment ? d.body : d.selftext) ?? "",
    score: d.score ?? null, time: (d.created_utc ?? 0) * 1000,
    url: d.permalink ? `https://www.reddit.com${d.permalink}` : "",
    editable: comment || !!d.is_self, author: d.author,
  };
}

// Runs fn over list, several at a time. On an error, waits for the rest to settle, then throws it.
export async function spread(list, fn) {
  let i = 0;
  const lane = async () => { while (i < list.length) await fn(list[i++]); };
  const ends = await Promise.allSettled(Array.from({ length: Math.min(LANES, list.length) }, lane));
  const bad = ends.find((e) => e.status === "rejected");
  if (bad) throw bad.reason;
}

// Reads one list to its end. onPage returns how many items were new.
async function readList(user, kind, sort, t, onPage, job, skipRepeats) {
  let after = "", count = 0, stale = 0, oldest = Infinity;
  do {
    const q = new URLSearchParams({ sort, limit: "100", raw_json: "1", ...(t && { t }), ...(after && { after }) });
    const page = await call(`/user/${encodeURIComponent(user)}/${kind}.json?${q}`, null, job);
    const things = page?.data?.children ?? [];
    count += things.length;
    for (const x of things) oldest = Math.min(oldest, x.data.created_utc * 1000);
    const fresh = onPage(things.map(toItem).filter((x) => x.author === user));
    stale = fresh ? 0 : stale + 1;
    after = page?.data?.after ?? "";
  } while (after && !(skipRepeats && stale >= 2));
  return { kind, count, oldest };
}

// First the newest of both kinds. Returns the lists Reddit cut short.
export async function scanNewest(user, onPage, job) {
  const lists = await Promise.all(["comments", "submitted"].map((k) => readList(user, k, "new", "", onPage, job)));
  return lists.filter((l) => l.count >= 900);
}
// Each Reddit list stops near 1,000, but other sort orders hold different items.
export async function scanOlder(user, lists, onPage, job) {
  const views = lists.flatMap(({ kind, oldest }) => {
    // No point asking for the past month when the newest 1,000 already cover it.
    const spans = [["all", Infinity], ["year", 366], ["month", 31]].filter(([, days]) => Date.now() - days * 864e5 < oldest);
    return [[kind, "hot", ""], ...["top", "controversial"].flatMap((s) => spans.map(([t]) => [kind, s, t]))];
  });
  await spread(views, ([k, s, t]) => readList(user, k, s, t, onPage, job, true));
}

// Looks items up by id. Returns Map(id -> item).
export async function lookup(ids, job, onProgress = () => {}) {
  const found = new Map(), groups = [];
  for (let i = 0; i < ids.length; i += 100) groups.push(ids.slice(i, i + 100));
  let done = 0;
  await spread(groups, async (g) => {
    const page = await call(`/api/info.json?raw_json=1&id=${g.join(",")}`, null, job);
    for (const t of page?.data?.children ?? []) found.set(t.data.name, toItem(t));
    onProgress(done += g.length);
  });
  return found;
}

// Community logos. subs: [[name, id]]. Calls onIcons with Map(name -> picture address, "" if it has none).
export async function icons(subs, onIcons, job) {
  for (let i = 0; i < subs.length; i += 100) {
    const names = new Map(subs.slice(i, i + 100).map(([name, id]) => [id, name]));
    const page = await call(`/api/info.json?raw_json=1&id=${[...names.keys()].join(",")}`, null, job, 2);
    const out = new Map([...names.values()].map((name) => [name, ""]));
    for (const { data: d } of page?.data?.children ?? []) {
      const url = (d.community_icon || d.icon_img || "").replaceAll("&amp;", "&");
      if (names.has(d.name) && /^https:\/\/[\w.-]+\.(redditmedia\.com|redd\.it|redditstatic\.com)\//.test(url)) out.set(names.get(d.name), url);
    }
    onIcons(out);
  }
}

// Returns false when Reddit won't allow the edit.
export async function overwrite(item, text, job) {
  for (let n = 0; n < 4; n++) {
    let r;
    try { r = await call("/api/editusertext", { thing_id: item.id, text }, job, 3); }
    catch (e) { if (e.status) return false; throw e; }
    const error = r?.json?.errors?.[0];
    if (!error) return true;
    if (error[0] !== "RATELIMIT") return false;
    speed.until = Math.max(speed.until, Date.now() + (r.json.ratelimit || 10) * 1000 + 500);
  }
  return false;
}
// No trailing slash: Reddit answers 404 to /api/del/.
export const remove = (item, job) => call("/api/del", { id: item.id }, job, 14); // rides out a few minutes offline

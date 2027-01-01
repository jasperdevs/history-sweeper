// The toolbar icon opens the sweeper as a panel on top of the Reddit page you're on.
const ON_REDDIT = /^https:\/\/(www|old)\.reddit\.com\//;

// Runs in the Reddit page. Opens the panel, or hides/shows it if it's already there.
function togglePanel(src, alive) {
  const id = "history-sweeper-panel";
  const old = document.getElementById(id);
  if (old && !alive) old.remove(); // left over from before the extension was updated
  else if (old) { old.style.display = old.style.display === "none" ? "block" : "none"; return; }
  const frame = document.createElement("iframe");
  frame.id = id;
  frame.src = src;
  frame.title = "History Sweeper";
  frame.style.cssText = "all:initial;display:block;position:fixed;top:0;right:0;width:min(1040px,100vw);height:100vh;border:0;z-index:2147483647;box-shadow:0 0 0 100vmax rgb(8 18 32 / .5)";
  document.documentElement.append(frame);
}
const last = new Map(); // tab -> when its panel was last toggled
async function toggle(tabId) {
  if (Date.now() - (last.get(tabId) ?? 0) < 500) return; // a double click counts once
  last.set(tabId, Date.now());
  const alive = await chrome.runtime.sendMessage({ ping: tabId }).catch(() => false);
  await chrome.scripting.executeScript({ target: { tabId }, func: togglePanel, args: [chrome.runtime.getURL("app.html"), !!alive] })
    .catch(() => {}); // Reddit's page failed to load; nothing to put a panel on
}

// Waits for a Reddit page to finish loading, then opens the panel on it.
function toggleWhenLoaded(tabId) {
  const listen = (id, change, tab) => {
    if (id !== tabId || change.status !== "complete" || !ON_REDDIT.test(tab.url ?? "")) return;
    chrome.tabs.onUpdated.removeListener(listen);
    toggle(tabId);
  };
  chrome.tabs.onUpdated.addListener(listen);
}

async function open(tab) {
  if (ON_REDDIT.test(tab?.url ?? "")) return toggle(tab.id);
  const made = await chrome.tabs.create({ url: "about:blank" });
  toggleWhenLoaded(made.id);
  await chrome.tabs.update(made.id, { url: "https://www.reddit.com/" });
}
chrome.action.onClicked.addListener(open);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!sender.tab) return;
  if (msg === "hide") toggle(sender.tab.id);
  if (msg === "old") { toggleWhenLoaded(sender.tab.id); chrome.tabs.update(sender.tab.id, { url: "https://old.reddit.com/" }); }
  if (msg === "login") chrome.tabs.update(sender.tab.id, { url: "https://www.reddit.com/login/" });
});

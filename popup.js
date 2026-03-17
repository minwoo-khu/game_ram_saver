let enabled = false;
let whitelist = [];

const toggleBtn = document.getElementById("toggleBtn");
const domainInput = document.getElementById("domainInput");
const addBtn = document.getElementById("addBtn");
const listEl = document.getElementById("list");

function normalizeDomain(input) {
  const s = (input || "").trim();
  if (!s) return "";

  // If user pasted a URL, extract hostname
  try {
    if (s.includes("://")) {
      const u = new URL(s);
      return (u.hostname || "").toLowerCase();
    }
  } catch {}

  // Otherwise treat as domain-ish string
  // Remove leading dots/spaces, and strip path if user typed "example.com/some"
  const noProto = s.replace(/^\.+/, "");
  const domainOnly = noProto.split("/")[0].split("?")[0].split("#")[0];
  return domainOnly.toLowerCase();
}

function render() {
  toggleBtn.textContent = enabled ? "ON" : "OFF";
  toggleBtn.style.borderColor = enabled ? "#aaa" : "#ddd";

  listEl.innerHTML = "";
  const sorted = [...whitelist].sort();

  for (const d of sorted) {
    const li = document.createElement("li");
    li.className = "item";

    const span = document.createElement("div");
    span.className = "domain";
    span.textContent = d;

    const del = document.createElement("button");
    del.className = "delBtn";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      whitelist = whitelist.filter(x => x !== d);
      await saveWhitelist();
      render();
    });

    li.appendChild(span);
    li.appendChild(del);
    listEl.appendChild(li);
  }
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => resolve(resp));
  });
}

async function loadState() {
  const resp = await send({ type: "GET_STATE" });
  if (!resp?.ok) return;

  enabled = Boolean(resp.enabled);
  whitelist = Array.isArray(resp.whitelist) ? resp.whitelist : [];
  whitelist = Array.from(new Set(whitelist.map(x => String(x).toLowerCase()))).filter(Boolean);

  render();
}

async function saveWhitelist() {
  // De-duplicate + sanitize
  whitelist = Array.from(new Set(whitelist.map(x => String(x).toLowerCase()))).filter(Boolean);
  await send({ type: "SET_WHITELIST", whitelist });
}

toggleBtn.addEventListener("click", async () => {
  const resp = await send({ type: "SET_ENABLED", enabled: !enabled });
  if (!resp?.ok) return;
  enabled = Boolean(resp.enabled);
  whitelist = Array.isArray(resp.whitelist) ? resp.whitelist : whitelist;
  render();
});

addBtn.addEventListener("click", async () => {
  const d = normalizeDomain(domainInput.value);
  domainInput.value = "";
  if (!d) return;

  // Basic validation: must contain at least one dot
  if (!d.includes(".")) return;

  whitelist.push(d);
  await saveWhitelist();
  render();
});

domainInput.addEventListener("keydown", async (e) => {
  if (e.key === "Enter") {
    addBtn.click();
  }
});

loadState();

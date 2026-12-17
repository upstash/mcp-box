"use strict";
const $ = (id) => document.getElementById(id);
const number = (n) => n.toLocaleString();
const labels = {
  ok: "Successful",
  limited: "Rate limited",
  disabled: "Disabled",
  error: "Error",
};
const time = (ts) =>
  new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const duration = (ms) =>
  ms == null
    ? "—"
    : ms < 1000
      ? Math.round(ms) + " ms"
      : (ms / 1000).toFixed(2) + " s";
let data,
  activity = false,
  list = "tools",
  editing = null,
  pending = false,
  noticeTimer;
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function icon(id) {
  const ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg"),
    use = document.createElementNS(ns, "use");
  svg.setAttribute("class", "i");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#" + id);
  svg.append(use);
  return svg;
}
function notify(text) {
  $("notice").textContent = text;
  $("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($("notice").hidden = true), 3200);
}
function counts(rows) {
  const total = { ok: 0, error: 0, blocked: 0, ms: 0 };
  for (const row of rows) {
    total[
      row.outcome === "disabled" || row.outcome === "limited"
        ? "blocked"
        : row.outcome
    ] += row.calls;
    total.ms += row.elapsed;
  }
  total.calls = total.ok + total.error + total.blocked;
  total.avg = duration(
    total.calls > total.blocked
      ? total.ms / (total.calls - total.blocked)
      : null,
  );
  return total;
}
function drawChart() {
  if (!data) return;
  plot($("spark"), true);
  if (activity) plot($("chart"), false);
}
function plot(host, compact) {
  const width = host.clientWidth,
    height = host.clientHeight;
  if (!width || !height) return;
  const first = Math.floor(data.now / 3600) - 23;
  const hours = Array.from({ length: 24 }, (_, i) =>
    counts(data.usage.filter((r) => r.hour === first + i)),
  );
  const peak = Math.max(1, ...hours.map((h) => h.calls));
  const step = Math.ceil(peak / 3);
  const left = compact ? 0 : width < 500 ? 30 : 45,
    span = (width - left - (compact ? 0 : 5)) / 24,
    baseline = compact ? height : height - 24,
    scale = compact ? height / peak : (baseline - 10) / (3 * step);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  function add(tag, attrs, text, parent = svg) {
    const el = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs))
      el.setAttribute(key, value);
    if (text !== undefined) el.textContent = text;
    parent.append(el);
    return el;
  }
  for (let i = 0; !compact && i <= 3; i++) {
    const y = baseline - i * step * scale;
    add("line", {
      x1: left,
      x2: width - 5,
      y1: y,
      y2: y,
      stroke: "#e4e4e7",
      "stroke-dasharray": i ? "3 4" : "none",
    });
    add(
      "text",
      { x: left - 10, y: y + 4, fill: "#71717a", "text-anchor": "end" },
      Intl.NumberFormat("en", { notation: "compact" }).format(step * i),
    );
  }
  hours.forEach((h, i) => {
    const g = add("g", {}),
      x = left + span * i,
      at = time((first + i) * 3600);
    add(
      "title",
      {},
      at +
        " · " +
        h.ok +
        " successful, " +
        h.blocked +
        " blocked, " +
        h.error +
        " errors",
      g,
    );
    add(
      "rect",
      {
        x,
        y: 0,
        width: span,
        height: baseline,
        fill: "transparent",
        class: "hit",
      },
      undefined,
      g,
    );
    if (compact) {
      const size = Math.max(2, h.calls * scale);
      add(
        "rect",
        {
          x: x + span * 0.14,
          y: height - size,
          width: span * 0.72,
          height: size,
          rx: 1.5,
          fill: h.calls ? "var(--green)" : "var(--line)",
        },
        undefined,
        g,
      );
      return;
    }
    let y = baseline;
    for (const [key, color] of [
      ["ok", "var(--green)"],
      ["blocked", "var(--amber)"],
      ["error", "var(--red)"],
    ]) {
      if (!h[key]) continue;
      const size = h[key] * scale;
      y -= size;
      add(
        "rect",
        {
          x: x + span * 0.15,
          y,
          width: span * 0.7,
          height: size,
          rx: Math.min(3, size / 2),
          fill: color,
        },
        undefined,
        g,
      );
    }
    if (i % (width < 500 ? 6 : 3) === 0 || i === 23)
      add(
        "text",
        {
          x: i === 23 ? width - 4 : x + span / 2,
          y: height - 3,
          fill: "#71717a",
          "text-anchor": i === 23 ? "end" : "middle",
        },
        i === 23 ? "Now" : at,
      );
  });
  if (!compact && !data.usage.length)
    add(
      "text",
      {
        x: width / 2,
        y: baseline / 2 + 6,
        class: "blank",
        "text-anchor": "middle",
      },
      "No tool calls yet",
    );
  host.replaceChildren(svg);
}
const timestamp = (ts) =>
  new Date(ts * 1000).toLocaleString([], {
    hour12: false,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
function toolLabel(name, description, seen) {
  const wrap = node("div", undefined, "tool"),
    text = node("div");
  text.append(node("b", name || "Unknown tool"));
  if (description) text.append(node("small", description));
  if (seen !== undefined)
    text.append(
      node(
        "small",
        seen ? "Last seen " + timestamp(seen) : "Last seen unknown",
        "seen",
      ),
    );
  wrap.title = [name, description].filter(Boolean).join("\n");
  wrap.append(text);
  return wrap;
}
function renderTable() {
  const table = $("table"),
    body = table.tBodies[0],
    header = table.tHead;
  table.classList.toggle("activity", activity);
  $("tools-tab").setAttribute("aria-pressed", String(!activity));
  $("activity-tab").setAttribute("aria-pressed", String(activity));
  $("history").hidden = !activity;

  $("catalog").hidden =
    activity ||
    (list === "tools" && !data.otherTools.length && !data.inactiveTools.length);
  $("discovery").hidden = activity;
  table.setAttribute("aria-label", activity ? "Recent calls" : "Tools");
  for (const button of $("lists").children) {
    const key = button.dataset.list;
    button.setAttribute("aria-pressed", String(list === key));
    button.dataset.count = number(data[key].length);
  }
  const source =
    data.discoverySource === "dashboard" ? "dashboard" : "MCP client";
  $("discovery").textContent = {
    tools: data.lastDiscovery
      ? "Last scan by " + source + " · " + timestamp(data.lastDiscovery)
      : "Awaiting first tool list",
    otherTools: "Only in other clients’ last complete lists",
    inactiveTools: "Absent from all saved lists · Settings retained",
  }[list];
  header.replaceChildren();
  body.replaceChildren();
  const row = header.insertRow();
  for (const title of activity
    ? ["Tool", "Outcome", "Latency", "Time"]
    : ["Tool", "Calls", "Avg. latency", "Rate limit", "Enabled"])
    row.append(node("th", title));
  const filter = $("filter").value.toLowerCase().trim();
  const rows = (activity ? data.events : data[list]).filter((t) =>
    t.name.toLowerCase().includes(filter),
  );
  for (const item of rows) {
    const tr = body.insertRow();
    tr.insertCell().append(
      toolLabel(
        item.name,
        item.description,
        list === "tools" || activity ? undefined : item.lastSeen,
      ),
    );
    if (activity) {
      tr.insertCell().append(
        node("span", labels[item.outcome], "badge " + item.outcome),
      );
      tr.insertCell().textContent = ["limited", "disabled"].includes(
        item.outcome,
      )
        ? "—"
        : duration(item.elapsed);
      const timestamp = tr.insertCell();
      timestamp.textContent = time(item.ts);
      timestamp.title = new Date(item.ts * 1000).toLocaleString();
      continue;
    }
    tr.classList.toggle("off", !item.enabled);
    const stats = counts(data.usage.filter((r) => r.name === item.name));
    tr.insertCell().textContent = number(stats.calls);
    tr.insertCell().textContent = stats.avg;
    const edit = node(
      "button",
      item.rpm
        ? number(item.rpm) + "/min"
        : data.limit
          ? "Server default"
          : "Unlimited",
      "edit",
    );
    edit.title = "Edit rate limit for " + item.name;
    edit.append(icon("edit"));
    edit.setAttribute("aria-label", "Rate limit for " + item.name);
    edit.onclick = () => editLimit(item);
    tr.insertCell().append(edit);
    const toggle = node("button", undefined, "switch");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", item.name);
    toggle.setAttribute("aria-checked", String(Boolean(item.enabled)));
    toggle.onclick = () =>
      update(
        { tool: item.name, enabled: !item.enabled },
        item.name + (item.enabled ? " disabled" : " enabled"),
      );
    tr.insertCell().append(toggle);
  }
  $("empty").hidden = rows.length > 0;
  $("empty").textContent = filter
    ? "No matching tools"
    : activity
      ? "No recent calls"
      : {
          tools: data.lastDiscovery
            ? "The latest list contains no tools."
            : data.serverAuth
              ? "Sign in through your MCP client and list tools there. Then refresh this page."
              : "Refresh or connect an MCP client to discover tools.",
          otherTools: "No additional tools from other clients.",
          inactiveTools: "No inactive tools.",
        }[list];
  $("summary").textContent = activity
    ? "Latest 100 tool calls · Local time"
    : list !== "tools"
      ? "Settings apply to all clients by tool name"
      : data.tools.filter((t) => t.enabled).length +
        " of " +
        data.tools.length +
        " tools enabled";
}
function render() {
  $("content").hidden = false;
  const refreshLabel = data.serverAuth
    ? "Refresh saved activity and tool lists"
    : "Refresh data and discover tools";
  $("reload").title = refreshLabel;
  $("reload").setAttribute("aria-label", refreshLabel);
  $("problem").hidden = !data.discoveryFailure;
  if (data.discoveryFailure) {
    $("problem").textContent =
      data.discoveryFailure.reason === "authentication"
        ? "This server requires a login. List tools in your authenticated MCP client, then reload the page."
        : "Tool discovery failed at " +
          timestamp(data.discoveryFailure.seen) +
          ". " +
          (data.lastDiscovery
            ? "Showing the last complete list."
            : "No complete list is available yet.");
  }
  document.title = data.name + " · MCP Box";
  $("name").textContent = data.name;
  $("updated").textContent = "Updated " + time(data.now);
  $("meta").textContent = [
    {
      node: "Node.js",
      python: "Python",
      golang: "Go",
      rust: "Rust",
      ruby: "Ruby",
    }[data.runtime],
    data.transport === "stdio" ? "stdio gateway" : "Streamable HTTP",
    new URL(data.url).pathname,
  ].join("  ·  ");
  $("limit-label").textContent = data.limit
    ? "Server limit " + number(data.limit) + "/min"
    : "Set server limit";
  $("count").textContent = data.tools.length;
  $("storage").textContent =
    (data.redis ? "Upstash Redis" : "Box disk") + " rate counters";
  const stats = counts(data.usage);
  for (const key of ["calls", "blocked", "errors"])
    $(key).textContent = number(stats[key === "errors" ? "error" : key]);
  $("latency").textContent = stats.avg;
  renderTable();
  drawChart();
}
async function rescan() {
  const response = await fetch("/api/refresh", {
    method: "POST",
    headers: { "X-MCP-Box": "dashboard", "Content-Type": "application/json" },
    body: "{}",
  });
  if (response.ok) return "";
  if (response.status === 409)
    return "Discovery is already running. Try again shortly.";
  return "Tool discovery failed. The last complete list is unchanged.";
}
async function update(change, confirmation, refresh = false) {
  if (pending) return;
  pending = true;
  $("reload").disabled = true;
  $("form-error").textContent = "";
  try {
    let warning;
    if (refresh && !data?.serverAuth) {
      $("updated").textContent = "Discovering tools…";
      warning = await rescan();
      list = "tools";
    }
    const response = await fetch(change ? "/api/policy" : "/api/overview", {
      method: change ? "POST" : "GET",
      cache: "no-store",
      headers: change
        ? { "X-MCP-Box": "dashboard", "Content-Type": "application/json" }
        : {},
      body: change ? JSON.stringify(change) : undefined,
    });
    if (!response.ok) throw Error("Request failed");
    data = await response.json();
    // Replacing table rows removes focus from the switch or dialog trigger.
    const trigger =
      change && change.tool != null
        ? "enabled" in change
          ? change.tool
          : "Rate limit for " + change.tool
        : null;
    render();
    if (warning && !data.discoveryFailure) {
      $("problem").textContent = warning;
      $("problem").hidden = false;
    }
    if (change) {
      $("limits").close();
      if (trigger) {
        const controls = $("table").querySelectorAll(
          "enabled" in change ? ".switch" : ".edit",
        );
        Array.from(controls)
          .find((el) => el.getAttribute("aria-label") === trigger)
          ?.focus({ preventScroll: true });
      }
      notify(confirmation);
    }
  } catch {
    if (refresh) $("updated").textContent = "Refresh failed";
    const target = $("limits").open ? $("form-error") : $("problem");
    target.textContent = change
      ? "Could not save this change. Refresh and try again."
      : "Could not load server data. Check the connection and refresh.";
    target.hidden = false;
  } finally {
    $("loading").hidden = true;
    pending = false;
    $("reload").disabled = false;
  }
}
function editLimit(item) {
  editing = item?.name ?? null;
  const limit = item?.rpm ?? data.limit;
  $("dialog-title").textContent = item
    ? "Tool rate limit"
    : "Server rate limit";
  $("target").textContent = editing ?? data.name;
  $("rate").value = limit || "";
  $("hint").textContent =
    (item
      ? data.limit
        ? "The shared server limit of " +
          number(data.limit) +
          " calls per minute also applies. "
        : "Shared by all clients using this tool. "
      : "Shared across all tools and clients. ") +
    "Counts reset at the start of each minute.";
  $("clear").hidden = !limit;
  $("form-error").textContent = "";
  $("limits").showModal();
  $("rate").focus();
}
$("server-limit").onclick = () => editLimit();
$("close-modal").onclick = () => $("limits").close();
$("clear").onclick = () =>
  update({ tool: editing, limit: 0 }, "Rate limit removed");
$("form").onsubmit = (ev) => {
  ev.preventDefault();
  update(
    { tool: editing, limit: Number($("rate").value) },
    "Rate limit updated",
  );
};
$("reload").onclick = () => update(null, null, true);
for (const button of $("lists").children) {
  button.onclick = () => {
    list = button.dataset.list;
    renderTable();
  };
}
$("copy-url").onclick = async () => {
  try {
    await navigator.clipboard.writeText(data.url);
    notify("MCP URL copied");
  } catch {
    window.prompt("Copy the MCP URL", data.url);
  }
};
$("tools-tab").onclick = () => {
  activity = false;
  renderTable();
};
$("activity-tab").onclick = () => {
  activity = true;
  renderTable();
  drawChart();
};
$("filter").oninput = renderTable;
window.addEventListener("resize", drawChart);
update();

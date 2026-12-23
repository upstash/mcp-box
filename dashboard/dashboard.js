import { agentPrompt, renderDocs } from "./docs.js";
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
let view = location.pathname;
const overview = () => view === "/" || view === "/activity";
let data,
  header,
  docsRequest,
  activity = view === "/activity",
  settingsOpen = view === "/settings",
  firstLoad = true,
  list = "tools",
  sortBy = "",
  ascending = true,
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
  total.latency =
    total.calls > total.blocked
      ? total.ms / (total.calls - total.blocked)
      : null;
  total.avg = duration(total.latency);
  return total;
}
const hoursShown = () => Number($("hours").value);
const startHour = () => Math.floor(data.now / 3600) - hoursShown() + 1;
const recentUsage = () => data.usage.filter((row) => row.hour >= startHour());
function drawChart() {
  if (!data) return;
  if (!overview() || !data.features.activity) return;
  const first = startHour();
  const hours = Array.from({ length: hoursShown() }, (_, i) =>
    counts(data.usage.filter((r) => r.hour === first + i)),
  );
  for (const key of ["calls", "blocked", "errors", "latency"]) {
    const values = hours.map((h) => h[key === "errors" ? "error" : key]);
    const text = $(key),
      host = $("spark-" + key);
    // Restore the element before measuring it after a compact viewport or
    // a no-data refresh. Hidden elements report zero for offsetLeft.
    host.hidden = false;
    host.hidden =
      !hours.some((h) => h.calls) ||
      values.every((v) => v === null) ||
      text.offsetWidth + 10 > host.offsetLeft - text.offsetLeft;
    if (!host.hidden) sparkline(host, values);
  }
  if (activity) plot($("chart"), first, hours);
}
function sparkline(host, values) {
  const ns = "http://www.w3.org/2000/svg";
  const element = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs))
      el.setAttribute(key, value);
    return el;
  };
  const svg = element("svg", {
    viewBox: "0 0 138 44",
    preserveAspectRatio: "none",
  });
  const gradient = element("linearGradient", {
    id: host.id + "-fill",
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 1,
  });
  gradient.append(
    element("stop", {
      offset: 0,
      "stop-color": "currentColor",
      "stop-opacity": 0.24,
    }),
    element("stop", {
      offset: 1,
      "stop-color": "currentColor",
      "stop-opacity": 0,
    }),
  );
  svg.append(gradient);
  const peak = Math.max(1, ...values);
  const dx = 138 / (values.length - 1);
  // Leave gaps in latency when no calls completed during that hour.
  const line = values.map((v, i) => [i * dx, 38 - (33 * v) / peak]);
  let path = "";
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (values[i] === null) continue;
    const [x, y] = line[i];
    if (!path) {
      start = x;
      path = "M" + x + " " + y;
    } else {
      const middle = x - dx / 2;
      path +=
        " C" +
        middle +
        " " +
        line[i - 1][1] +
        " " +
        middle +
        " " +
        y +
        " " +
        x +
        " " +
        y;
    }
    if (values[i + 1] != null) continue;
    if (x === start)
      svg.append(
        element("circle", { cx: x, cy: y, r: 1.8, fill: "currentColor" }),
      );
    else
      svg.append(
        element("path", {
          d: path + " V44 H" + start + " Z",
          fill: "url(#" + gradient.id + ")",
        }),
        element("path", {
          d: path,
          fill: "none",
          stroke: "currentColor",
          "stroke-width": 1.8,
          "vector-effect": "non-scaling-stroke",
        }),
      );
    path = "";
  }
  host.replaceChildren(svg);
}
function plot(host, first, hours) {
  const width = host.clientWidth,
    height = host.clientHeight;
  if (!width || !height) return;
  const peak = Math.max(1, ...hours.map((h) => h.calls));
  const step = Math.ceil(peak / 3);
  const left = width < 500 ? 30 : 45,
    span = (width - left - 5) / hours.length,
    baseline = height - 24,
    scale = (baseline - 10) / (3 * step);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  function add(tag, attrs, text, parent = svg) {
    const el = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs))
      el.setAttribute(key, value);
    if (text !== undefined) el.textContent = text;
    parent.append(el);
    return el;
  }
  for (let i = 0; i <= 3; i++) {
    const y = baseline - i * step * scale;
    add("line", {
      x1: left,
      x2: width - 5,
      y1: y,
      y2: y,
      stroke: "var(--line)",
      "stroke-dasharray": i ? "3 4" : "none",
    });
    add(
      "text",
      { x: left - 10, y: y + 4, fill: "var(--muted)", "text-anchor": "end" },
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
    const last = i === hours.length - 1;
    const stepSize = Math.ceil(hours.length / (width < 500 ? 4 : 8));
    if ((i % stepSize === 0 && hours.length - 1 - i >= stepSize - 1) || last)
      add(
        "text",
        {
          x: last ? width - 4 : x + span / 2,
          y: height - 3,
          fill: "var(--muted)",
          "text-anchor": last ? "end" : "middle",
        },
        last ? "Now" : at,
      );
  });
  if (!hours.some((h) => h.calls))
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
function toolLabel(name, description, seen, canOpenDocs) {
  const wrap = node("div", undefined, "tool"),
    text = node("div");
  const label = node("b", name || "Unknown tool");
  if (canOpenDocs) {
    const link = node("a", name);
    link.href = "/docs#" + new URLSearchParams({ tool: name });
    link.title = "View tool documentation";
    label.replaceChildren(link);
  }
  text.append(label);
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
  if (!data || !overview()) return;
  $("list-title").textContent = activity ? "Recent calls" : "Tools";
  $("scope").parentElement.hidden = activity;
  $("filter").placeholder = activity ? "Search calls" : "Search tools";
  $("filter").setAttribute("aria-label", $("filter").placeholder);

  const table = $("table"),
    body = table.tBodies[0],
    header = table.tHead;
  table.classList.toggle("activity", activity);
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
    data.discoverySource === "snapshot"
      ? "Saved scan"
      : data.discoverySource === "dashboard"
        ? "Last scan by dashboard"
        : "Last scan by MCP client";
  $("discovery").textContent = {
    tools: data.lastDiscovery
      ? source + " · " + timestamp(data.lastDiscovery)
      : "Awaiting first tool list",
    otherTools: "Only in other clients’ last complete lists",
    inactiveTools: "Absent from all saved lists · Settings retained",
  }[list];
  header.replaceChildren();
  body.replaceChildren();
  const row = header.insertRow();
  const features = data.features;
  const show = [
    true,
    features.activity,
    features.activity,
    features.rateLimits,
    features.toolControls,
  ];
  table.classList.toggle("compact-columns", !activity && show.some((x) => !x));
  const titles = activity
    ? ["Tool", "Outcome", "Latency", "Time"]
    : ["Tool", "Calls", "Avg. latency", "Rate limit", "Enabled"];
  const columns = ["name", "calls", "latency", "rpm", "enabled"];
  $("mobile-order").hidden = activity;
  const order = $("order");
  if (!activity) {
    order.replaceChildren();
    columns.forEach((key, i) => {
      if (!show[i]) return;
      for (const dir of ["asc", "desc"]) {
        const label =
          (i === 0 ? "Name" : titles[i]) + " " + (dir === "asc" ? "↑" : "↓");
        const option = node("option", label);
        option.value = key + "-" + dir;
        order.append(option);
      }
    });
    if (!show[columns.indexOf(sortBy)]) {
      sortBy = "name";
      ascending = true;
    }
    order.value = sortBy + (ascending ? "-asc" : "-desc");
  }
  titles.forEach((title, i) => {
    const th = node("th", title);
    th.scope = "col";
    row.append(th);
    if (activity) return;
    th.hidden = !show[i];
    const field = columns[i];
    const button = node("button", title, "column");
    if (field === sortBy)
      th.setAttribute("aria-sort", ascending ? "ascending" : "descending");
    button.append(
      icon(field === sortBy ? (ascending ? "up" : "down") : "sort"),
    );
    button.onclick = () => {
      ascending = sortBy === field ? !ascending : field === "name";
      sortBy = field;
      renderTable();
      table.tHead.rows[0].cells[i].firstChild.focus({ preventScroll: true });
    };
    th.replaceChildren(button);
  });
  const filter = $("filter").value.toLowerCase().trim();
  const scope = activity ? "" : $("scope").value;
  const sourceRows = activity
    ? data.events.filter((event) => event.ts >= startHour() * 3600)
    : data[list];
  const rows = sourceRows.filter(
    (t) =>
      (t.name.toLowerCase().includes(filter) ||
        (!activity && t.description?.toLowerCase().includes(filter))) &&
      (!scope || Boolean(t.enabled) === (scope === "enabled")),
  );
  $("list-size").textContent = number(rows.length);
  const usage = new Map();
  for (const row of recentUsage()) {
    if (!usage.has(row.name)) usage.set(row.name, []);
    usage.get(row.name).push(row);
  }
  const statsByName = new Map(
    Array.from(usage, ([name, items]) => [name, counts(items)]),
  );
  const empty = counts([]);
  if (!activity && sortBy && show[columns.indexOf(sortBy)]) {
    const value = (item) => {
      if (sortBy === "rpm") return item.rpm || data.limit || Infinity;
      if (sortBy === "latency" || sortBy === "calls")
        return (statsByName.get(item.name) || empty)[sortBy];
      return item[sortBy];
    };
    rows.sort((a, b) => {
      const x = value(a),
        y = value(b);
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return (
        (ascending ? 1 : -1) * (sortBy === "name" ? x.localeCompare(y) : x - y)
      );
    });
  }
  for (const item of rows) {
    const tr = body.insertRow();
    tr.insertCell().append(
      toolLabel(
        item.name,
        item.description,
        list === "tools" || activity ? undefined : item.lastSeen,
        !activity && list === "tools" && item.enabled,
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
    const stats = statsByName.get(item.name) || empty;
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
    Array.from(tr.cells).forEach((cell, i) => {
      cell.hidden = !show[i];
    });
  }
  $("empty").hidden = rows.length > 0;
  $("empty").textContent =
    filter || scope
      ? activity
        ? "No matching calls"
        : "No matching tools"
      : activity
        ? "No recent calls"
        : {
            tools: data.lastDiscovery
              ? "The latest list contains no tools."
              : data.serverAuth
                ? ""
                : "Refresh or connect an MCP client to discover tools.",
            otherTools: "No additional tools from other clients.",
            inactiveTools: "No inactive tools.",
          }[list];
  if (
    !rows.length &&
    !activity &&
    !filter &&
    !scope &&
    list === "tools" &&
    !data.lastDiscovery &&
    data.serverAuth
  ) {
    const code = node(
      "code",
      "npx @upstash/mcp-box tools " + data.name + " --login",
    );
    $("empty").replaceChildren(
      node("strong", "Waiting for the first tool list"),
      node(
        "p",
        "List tools from an authorized MCP client, or run this command locally and refresh.",
      ),
      code,
    );
  }
  $("summary").textContent = activity
    ? "Latest 100 calls since startup · Local time"
    : list !== "tools"
      ? "Settings apply to all clients by tool name"
      : data.tools.filter((t) => t.enabled).length +
        " of " +
        data.tools.length +
        " tools enabled";
}
const hasActivity = (info) => info.features?.activity ?? info.activityEnabled;
function renderRoute() {
  document.body.dataset.route = view;
  for (const link of document.querySelectorAll(".views a")) {
    if (link.pathname === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const title = {
    "/": "Overview",
    "/activity": "Activity",
    "/settings": "Settings",
    "/team": "Team",
    "/docs": "Documentation",
  }[view];
  document.title = [title, header?.name, "MCP Box"].filter(Boolean).join(" · ");
  $("current-view").textContent = title;
  $("loading").setAttribute("aria-label", "Loading " + title.toLowerCase());
}
const canManage = (info) => info.isOwner || info.teamRole === "dev";
function allowedView(info, path) {
  if (!canManage(info) && ["/team", "/settings"].includes(path)) return "/";
  if (path === "/team" && info.teamRole) return "/settings";
  if (path === "/activity" && !hasActivity(info)) return "/";
  return path;
}
function renderHeader(info) {
  header = info;
  // The docs endpoint only returns a catalog after Redis has responded.
  const ready = info.policyReady ?? true;
  $("store-panel").hidden = false;
  $("storage").textContent = ready ? "Redis connected" : "Redis unavailable";
  $("storage").classList.toggle("offline", !ready);
  $("content").hidden = false;
  $("content").inert = false;
  document.body.toggleAttribute("data-member", !canManage(info));
  if (info.teamRole) document.body.dataset.teamRole = info.teamRole;
  else delete document.body.dataset.teamRole;
  document.body.toggleAttribute("data-no-activity", !hasActivity(info));
  renderRoute();
  $("name").textContent = info.name;
  const state = info.status || "running";
  $("health").textContent = statuses[state] || state;
  $("health").dataset.state = state;
  $("meta").textContent = [
    {
      node: "Node.js",
      python: "Python",
      golang: "Go",
      rust: "Rust",
      ruby: "Ruby",
    }[info.runtime],
    info.transport === "stdio" ? "stdio gateway" : "Streamable HTTP",
    info.oauth
      ? info.oauth.provider === "clerk"
        ? "Clerk OAuth"
        : "WorkOS OAuth"
      : info.serverAuth || info.auth === "server"
        ? "Server OAuth"
        : info.auth === "public"
          ? "Public access"
          : "Private token",
    new URL(info.url).pathname,
  ]
    .filter(Boolean)
    .join("  ·  ");
  $("updated").textContent =
    overview() && info.now ? "Updated " + time(info.now) : "";
  $("reload").title =
    overview() && !info.serverAuth && state === "running"
      ? "Refresh data and discover tools"
      : "Refresh " + $("current-view").textContent.toLowerCase();
  $("reload").setAttribute("aria-label", $("reload").title);
  $("hours").parentElement.hidden = !data || !overview() || !hasActivity(info);
}
// Keep populated pages on screen during a refresh. A request finishing on
// another tab must never clear the current page's loading state.
function syncLoading() {
  const docs = view === "/docs";
  const team = view === "/team" && loadingMembers;
  const config = settingsOpen && loadingSettings;
  const busy = docs ? !!docsRequest : pending || team || config;
  const empty = docs
    ? $("documentation").hidden
    : !data ||
      (team && !$("member-count").textContent) ||
      (config && !settings);
  $("reload").disabled = busy;
  $("reload").setAttribute("aria-busy", String(busy));
  $("loading").hidden = !busy || !empty;
  $("content").hidden = !header && !busy;
  $("workspace").hidden = docs || !data || (busy && empty);
}
function render() {
  if (view === "/docs") return;
  syncLoading();
  renderHeader(data);
  syncView();
  $("range").textContent = "Last " + hoursShown() + " hours";
  document
    .querySelector(".traffic")
    .setAttribute("aria-label", $("range").textContent);

  $("problem").hidden =
    data.policyReady && !data.discoveryFailure && !data.catalogWarning;
  if (!data.policyReady) {
    $("problem").textContent =
      "Redis policy unavailable. Tool calls are blocked until access is restored.";
  } else if (data.discoveryFailure) {
    $("problem").textContent =
      data.discoveryFailure.reason === "authentication"
        ? `Run npx @upstash/mcp-box tools ${data.name} --login, then refresh this page.`
        : "Tool discovery failed at " +
          timestamp(data.discoveryFailure.seen) +
          ". " +
          (data.lastDiscovery
            ? "Showing the last complete list."
            : "No complete list is available yet.");
  } else if (data.catalogWarning) {
    const retry = data.serverAuth
      ? `Run npx @upstash/mcp-box tools ${data.name} --login and reload this page.`
      : "Refresh the dashboard to scan again.";
    const reason = {
      unavailable: "The saved tool list could not be loaded.",
      unsaved: "The current tool list could not be saved to Redis.",
    }[data.catalogWarning];
    $("problem").textContent = reason + " " + retry;
  }
  $("limit-label").textContent = data.limit
    ? "Server limit " + number(data.limit) + "/min"
    : "Set server limit";
  if (!overview()) return;
  const stats = counts(recentUsage());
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
// Docs has a smaller response than the overview. Keep the table, filters and
// settings in memory, and discard requests for tabs the user has left.
async function loadDocs() {
  docsRequest?.abort();
  const request = new AbortController();
  docsRequest = request;
  $("problem").hidden = true;
  syncLoading();
  try {
    const response = await fetch("/api/docs", {
      cache: "no-store",
      signal: request.signal,
    });
    if (!response.ok) throw Error("Request failed");
    const docs = await response.json();
    if (request.signal.aborted) return;
    // The public catalog doesn't carry dashboard roles or feature flags.
    docs.teamRole = document.body.dataset.teamRole;
    docs.isOwner =
      !document.body.hasAttribute("data-member") && docs.teamRole !== "dev";
    docs.activityEnabled = !document.body.hasAttribute("data-no-activity");
    renderHeader(docs);
    renderDocs(docs, copy);
  } catch {
    if (request.signal.aborted) return;
    $("problem").textContent =
      "Could not load documentation. Check the connection and refresh.";
    $("problem").hidden = false;
  } finally {
    if (docsRequest === request) {
      docsRequest = undefined;
      syncLoading();
    }
  }
}
async function update(change, confirmation, refresh = false) {
  if (pending) return;
  pending = true;
  syncLoading();
  $("form-error").textContent = "";
  try {
    let warning;
    if (
      refresh &&
      overview() &&
      !data?.serverAuth &&
      ["running", "discovery-failed"].includes(data?.status)
    ) {
      $("updated").textContent = "Discovering tools…";
      warning = await rescan();
    }
    const response = await fetch(change ? "/api/policy" : "/api/overview", {
      method: change ? "POST" : "GET",
      cache: "no-store",
      headers: change
        ? { "X-MCP-Box": "dashboard", "Content-Type": "application/json" }
        : {},
      body: change ? JSON.stringify(change) : undefined,
    });
    if (response.status === 401) return location.reload();
    if (!response.ok) throw Error("Request failed");
    const initial = !data;
    data = await response.json();
    if (view === "/docs") return;
    const target = allowedView(data, view);
    if (target !== view) {
      history.replaceState(null, "", target);
      setView(target);
    }
    // Replacing table rows removes focus from the switch or dialog trigger.
    const trigger =
      change && change.tool != null
        ? "enabled" in change
          ? change.tool
          : "Rate limit for " + change.tool
        : null;
    render();
    if (
      firstLoad &&
      view === "/" &&
      canManage(data) &&
      ["needs-configuration", "failed", "discovery-failed"].includes(
        data.status,
      )
    ) {
      navigate("/settings", true);
    } else if (initial && view !== "/") {
      loadView();
    }
    if (view !== "/" || data.status !== "starting") firstLoad = false;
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
    if (view === "/docs") return;
    if (refresh) $("updated").textContent = "Refresh failed";
    const target = $("limits").open ? $("form-error") : $("problem");
    target.textContent = change
      ? "Could not save this change. Refresh and try again."
      : "Could not load server data. Check the connection and refresh.";
    target.hidden = false;
  } finally {
    pending = false;
    syncLoading();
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
$("reload").onclick = async () => {
  if (view === "/docs") return loadDocs();
  if (view === "/team" && data) {
    await showMembers();
    return;
  }
  if (settingsOpen && data && saving) return;
  if (settingsOpen && data) {
    if (
      Array.from($("variables").querySelectorAll("input")).some(
        (input) => input.value,
      ) &&
      !window.confirm("Discard unsaved environment changes and reload?")
    )
      return;
    await update();
    await openSettings(true);
  } else await update(null, null, true);
};
for (const button of $("lists").children) {
  button.onclick = () => {
    list = button.dataset.list;
    renderTable();
  };
}
async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    notify(message);
  } catch {
    $("copy-text").value = text;
    $("copy-fallback").showModal();
    $("copy-text").select();
  }
}
$("close-copy").onclick = () => $("copy-fallback").close();
$("copy-fallback").onclose = () => {
  $("copy-text").value = "";
};
$("copy-url").onclick = () => copy(header.url, "MCP URL copied");
$("copy-agent").onclick = $("client-prompt").onclick = () =>
  copy(agentPrompt(header), "Agent prompt copied");
function setView(path) {
  if (view === "/team" && path !== view) {
    teamVersion++;
    loadingMembers = false;
    clearInvite();
    $("invite").reset();
    $("members").replaceChildren();
    $("member-count").textContent = "";
    members = [];
    $("member-scope").value = "";
    $("member-filter").value = "";
    $("team-status").textContent = "";
  }
  view = path;
  activity = view === "/activity";
  settingsOpen = view === "/settings";
  if (settingsOpen) restoreSection();
  renderRoute();
}
function loadView() {
  if (view === "/team") showMembers();
  if (settingsOpen) openSettings();
}
function navigate(path, replace = false, hash = "") {
  if (header) path = allowedView(header, path);
  const target = path + hash;
  if (location.pathname + location.hash !== target)
    history[replace ? "replaceState" : "pushState"](null, "", target);
  if (activity !== (path === "/activity")) $("filter").value = "";
  $("notice").hidden = true;
  $("problem").hidden = true;
  setView(path);
  firstLoad = false;
  window.scrollTo(0, 0);
  if (view === "/docs") {
    clearTimeout(statusTimer);
    if (hash) $("doc-filter").value = "";
    if (header) renderHeader(header);
    loadDocs();
    return;
  }
  docsRequest?.abort();
  docsRequest = undefined;
  $("documentation").hidden = true;
  syncLoading();
  if (!data) {
    // A direct link to Docs only fetched the enabled tool catalog.
    if (header) renderHeader(header);
    update();
    return;
  }
  render();
  loadView();
}
document.addEventListener("click", (event) => {
  const link = event.target.closest(".views a, .brand, #table .tool a");
  if (
    !link ||
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.button !== 0
  )
    return;
  event.preventDefault();
  if (link.classList.contains("brand")) {
    $("filter").value = "";
    $("scope").value = "";
    list = "tools";
  }
  navigate(link.pathname, false, link.hash);
});
window.addEventListener("popstate", () =>
  navigate(location.pathname, true, location.hash),
);
$("filter").oninput = renderTable;
$("scope").onchange = renderTable;
$("order").onchange = () => {
  const [key, direction] = $("order").value.split("-");
  sortBy = key;
  ascending = direction === "asc";
  renderTable();
};
$("hours").onchange = render;
window.addEventListener("resize", drawChart);

async function teamRequest(path, body) {
  const response = await fetch(
    "/api/" + path,
    body
      ? {
          method: "POST",
          headers: {
            "X-MCP-Box": "dashboard",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }
      : { cache: "no-store" },
  );
  if (response.status === 401) location.reload();
  if (!response.ok) {
    const code = (await response.json().catch(() => ({}))).error;
    const message = {
      duplicate:
        "That name is in use. Choose New link next to the member to renew access.",
      full: "This team is full.",
      limited: "Invitation limit reached. Try again later.",
    }[code];
    if (path === "settings" || path === "features")
      throw Error(
        {
          400: "Check the values. Reserved names, invalid variables and unsupported issuers cannot be saved.",
          403: "Your dashboard role does not allow this change.",
          409:
            path === "features"
              ? "Clear server and tool limits before hiding rate limits."
              : "Settings changed or a restart is in progress. Refresh before trying again.",
          413: "This file is too large.",
          502: "Could not verify this issuer and its signing keys. Check the provider and URL.",
        }[response.status] ||
          "Could not save settings. Check the connection and try again.",
      );
    throw Error(message || "Request failed. Check the name and try again.");
  }
  return response.json();
}
let members = [],
  loadingMembers = false,
  teamVersion = 0;
function memberList() {
  const term = $("member-filter").value.trim().toLowerCase();
  const rows = [{ label: "You", owner: true }, ...members];
  $("member-count").textContent =
    rows.filter((m) => m.active || m.owner).length +
    " joined · " +
    members.filter((m) => !m.active).length +
    " invited";
  $("members").replaceChildren();
  for (const m of rows) {
    const scope = $("member-scope").value;
    if (
      !m.label.toLowerCase().includes(term) ||
      (scope && scope !== (m.owner || m.active ? "joined" : "invited"))
    )
      continue;
    const row = node(
      "li",
      undefined,
      m.owner ? "member-row owner" : "member-row",
    );
    const identity = node("div", undefined, "identity");
    const initials = m.label
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => Array.from(word)[0])
      .join("")
      .toUpperCase();
    const avatar = node("span", initials, "avatar");
    avatar.setAttribute("aria-hidden", "true");
    identity.append(avatar, node("b", m.label));
    row.append(
      identity,
      node("span", m.owner ? "Owner" : "Member", "member-role"),
      node(
        "span",
        m.owner ? "—" : m.active ? "Accepted" : "Unclaimed",
        m.owner ? "member-role" : "badge " + (m.active ? "ok" : "limited"),
      ),
    );
    if (m.owner) row.append(node("span", "Full access", "member-role"));
    else {
      const remove = node(
        "button",
        m.active ? "Remove" : "Revoke link",
        "revoke",
      );
      remove.setAttribute("aria-label", remove.textContent + " for " + m.label);
      remove.onclick = async () => {
        if (
          !window.confirm(
            "Revoke the invitation and all dashboard sessions for " +
              m.label +
              "?",
          )
        )
          return;
        remove.disabled = true;
        try {
          await teamRequest("team/remove", { label: m.label });
          if (view !== "/team") return;
          if (invited === m.label) clearInvite();
          $("team-status").textContent = "Access revoked.";
          members = members.filter((item) => item.label !== m.label);
          memberList();
          await showMembers();
        } catch (error) {
          $("team-status").textContent = error.message;
          remove.disabled = false;
        }
      };
      const renew = node("button", "New link", "revoke");
      renew.setAttribute("aria-label", "New link for " + m.label);
      renew.onclick = () => {
        if (
          window.confirm(
            "Sign out " +
              m.label +
              " and replace their invitation with a new one-time link?",
          )
        )
          issueInvite(m.label, true);
      };
      const actions = node("div", undefined, "member-actions");
      actions.append(renew, remove);
      row.append(actions);
    }
    $("members").append(row);
  }
  $("member-status").textContent = $("members").children.length
    ? ""
    : "No matching members";
}
$("member-filter").oninput = $("member-scope").onchange = memberList;
async function showMembers() {
  if (data.teamRole) return;
  const version = ++teamVersion;
  $("member-status").textContent = "";
  loadingMembers = true;
  syncLoading();
  try {
    const result = await teamRequest("team");
    if (version !== teamVersion) return;
    members = result.members;
    if (invited && !members.some((m) => m.label === invited && !m.active)) {
      clearInvite();
      $("team-status").textContent =
        "The invitation has been claimed or removed.";
    }
    memberList();
  } catch {
    if (version === teamVersion)
      $("member-status").textContent =
        "Could not load members. Refresh to try again.";
  } finally {
    if (version === teamVersion) {
      loadingMembers = false;
      syncLoading();
    }
  }
}
let invited;
function clearInvite() {
  invited = undefined;
  $("invite-result").hidden = true;
  $("invite-url").value = "";
  $("copy-invite").textContent = "Copy link";
}
$("copy-invite").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("invite-url").value);
    $("copy-invite").textContent = "Copied";
  } catch {
    $("invite-url").select();
    $("team-status").textContent =
      "Copy the selected link and share it privately.";
  }
};
$("invite").onsubmit = async (event) => {
  event.preventDefault();
  const label = $("member-label").value.trim();
  if (!label || label.includes("|")) {
    $("team-status").textContent = "Enter a name without the | character.";
    return;
  }
  await issueInvite(label, false);
};
async function issueInvite(label, renew) {
  const button = $("invite").querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  clearInvite();
  $("team-status").textContent = "Creating invitation…";
  try {
    const result = await teamRequest(
      "team/invite",
      renew ? { label, renew } : { label },
    );
    if (view !== "/team") return;
    $("member-scope").value = "";
    $("member-filter").value = "";
    invited = label;
    $("invite").reset();
    $("invite-url").value = result.url;
    $("invite-result").hidden = false;
    $("team-status").textContent =
      "Copy this link now. It expires in 24 hours and cannot be shown again.";
    await showMembers();
  } catch (error) {
    $("team-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
$("logout").onclick = async () => {
  try {
    await teamRequest("logout", {});
    location.replace("/");
  } catch {
    notify("Could not sign out. Try again.");
  }
};
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

let settings,
  loadingSettings = false,
  saving = false,
  statusTimer;
const featureKeys = ["rateLimits", "activity", "toolControls", "publicDocs"];
const statuses = {
  running: "Running",
  starting: "Starting",
  failed: "Startup failed",
  "needs-configuration": "Setup required",
  "discovery-failed": "Discovery failed",
};
function syncView() {
  const state = data.status || "running";
  $("settings").hidden = !settingsOpen;
  $("upstash-team").hidden = !data.teamRole;
  if (settingsOpen && data.teamRole) {
    $("team-name-field").hidden = !data.teamName;
    $("team-name").textContent = data.teamName || "";
    $("team-role").textContent = {
      owner: "Owner",
      admin: "Admin",
      dev: "Developer",
    }[data.teamRole];
    $("team-action").textContent =
      data.teamRole === "dev" ? "View team" : "Manage team";
  }
  $("team").hidden = view !== "/team";
  $("client-prompt").hidden = state !== "running";
  $("inventory").hidden = !overview();
  $("server-limit").hidden = activity || !data.features.rateLimits;
  document.querySelector(".traffic").hidden =
    !overview() || !data.features.activity;
  $("setup").hidden = state === "running" || view === "/team";
  $("configure").hidden = settingsOpen || !canManage(data);
  $("setup-title").textContent =
    state === "needs-configuration"
      ? "Finish setting up this server"
      : statuses[state];
  $("setup-message").textContent =
    {
      "needs-configuration": canManage(data)
        ? "Add the required variables to start the server and discover its tools."
        : "Ask the deployment owner to supply the required variables.",
      starting: "The dashboard will update when startup finishes.",
      failed:
        "The MCP endpoint is offline. Check the server log and environment variables.",
      "discovery-failed":
        "Check the runtime settings and refresh the tool list.",
    }[state] || "";
  clearTimeout(statusTimer);
  if (view !== "/docs" && !saving && state === "starting")
    statusTimer = setTimeout(() => update(), 1500);
}

function section(view) {
  if (
    document.body.dataset.teamRole === "dev" &&
    ["features", "access"].includes(view)
  )
    view = "environment";
  for (const button of $("sections").children) {
    const active = button.dataset.view === view;
    button.setAttribute("aria-pressed", String(active));
    $(button.dataset.view).hidden = !active;
  }
  $("settings-message").textContent = "";
}
function restoreSection() {
  const selected = Array.from($("sections").children).find(
    (button) => button.dataset.view === history.state?.section,
  );
  if (selected) section(selected.dataset.view);
}
for (const button of $("sections").children)
  button.onclick = () => {
    history.replaceState({ section: button.dataset.view }, "");
    section(button.dataset.view);
  };

// Password inputs strip line breaks. Retain imported multiline values in
// memory only until the user edits, clears or submits the field.
const importedValues = new WeakMap();
function fillVariable(field, value) {
  importedValues.delete(field);
  if (value.includes("\n")) {
    importedValues.set(field, value);
    field.value = "••••••••";
  } else field.value = value;
}
function variable(key = "", value = "") {
  const row = node("div", undefined, "variable");
  const stored = settings.keys.includes(key);
  const required = settings.required.includes(key);
  const pending = settings.pending?.includes(key);
  const label = node(key ? "label" : "input", key || undefined);
  const field = node("input");
  field.type = "password";
  field.autocomplete = "new-password";
  field.placeholder = stored ? "••••••••  ·  Saved" : "Enter value";
  fillVariable(field, value);
  field.oninput = () => importedValues.delete(field);
  if (key) {
    row.dataset.key = key;
    field.id = "value-" + key;
    label.htmlFor = field.id;
    field.setAttribute("aria-label", "Value for " + key);
    if (required)
      label.append(
        node(
          "small",
          pending
            ? "Restore or remove"
            : settings.missing.includes(key)
              ? "Required · Missing"
              : "Required",
        ),
      );
  } else {
    label.placeholder = "VARIABLE_NAME";
    label.setAttribute("aria-label", "Variable name");
    label.maxLength = 128;
    field.setAttribute("aria-label", "Variable value");
  }
  const remove = node("button", "Remove");
  remove.type = "button";
  remove.onclick = () => {
    if (!stored && !required) return row.remove();
    fillVariable(field, "");
    if (!stored && !pending) return;
    field.disabled = row.classList.toggle("removed");
    remove.textContent = field.disabled ? "Undo" : "Remove";
  };
  if (settings.reserved.includes(key) || key.startsWith("MCP_BOX_")) {
    field.disabled = true;
    field.placeholder = "Managed at deployment";
    remove.hidden = required;
  } else remove.hidden = required && !stored && !pending;
  row.append(label, field, remove);
  $("variables").append(row);
  return row;
}
function showFeatures() {
  for (const key of featureKeys) {
    const input = $(key);
    input.defaultChecked = input.checked = data.features[key];
  }
}
function showSettings() {
  $("variables").replaceChildren();
  const keys = new Set([...settings.required, ...settings.keys]);
  for (const key of keys) variable(key);
  if (!keys.size) variable();
  $("developer-key").hidden = !keys.has("UPSTASH_API_KEY");
  showFeatures();
  $("auth-current").textContent = data.serverAuth
    ? "This server manages its own sign-in."
    : data.oauth
      ? "Protected by " +
        (data.oauth.provider === "clerk" ? "Clerk" : "WorkOS") +
        " at " +
        data.oauth.issuer +
        "."
      : data.auth === "public"
        ? "Anyone with the URL can call this MCP."
        : "A private Box token is required.";
  $("switch-auth").hidden = !settings.oauthUrl;
  $("client-prompt").hidden = data.status !== "running";
  $("provider").value = data.oauth?.provider || "";
  $("issuer").value = data.oauth?.issuer || "";
  $("organization").value = data.oauth?.organization || "";
  $("resource").textContent = settings.oauthUrl || "";
  showProvider();
  $("log-command").textContent = "npx @upstash/mcp-box logs " + data.name;
  $("events").replaceChildren();
  for (const entry of settings.events) {
    const item = node("li");
    item.append(node("time", time(entry.time)), node("span", entry.message));
    $("events").append(item);
  }
}
function showProvider() {
  const provider = $("provider").value;
  $("issuer-fields").hidden = !provider;
  $("issuer").required = !!provider;
  $("issuer").disabled = $("organization").disabled = !provider;
  $("registration").textContent =
    (provider === "clerk"
      ? "Use your Clerk Frontend API URL."
      : "Use your WorkOS AuthKit domain.") +
    " You can also register after enabling OAuth with npx @upstash/mcp-box register " +
    data.name +
    " on the deployment machine.";
}
$("provider").onchange = () => {
  $("issuer").value = "";
  $("organization").value = "";
  showProvider();
};
function settingsMessage(message) {
  $("settings-message").textContent = message;
}
async function openSettings(refresh = false) {
  if (
    !canManage(data) ||
    saving ||
    (settings && !refresh) ||
    !settingsOpen ||
    loadingSettings
  )
    return;
  loadingSettings = true;
  syncLoading();
  $("settings").inert = true;
  try {
    settings = await teamRequest("settings");
    showSettings();
    settingsMessage("");
  } catch (error) {
    settingsMessage(error.message + " Use Refresh to retry.");
  } finally {
    loadingSettings = false;
    $("settings").inert = !settings;
    syncLoading();
  }
}
$("configure").onclick = () => navigate("/settings");
$("add-variable").onclick = () => variable().firstChild.focus();
$("import").onclick = () => $("env-file").click();
$("env-file").onchange = async () => {
  const file = $("env-file").files[0];
  $("env-file").value = "";
  if (!file || !settings) return;
  try {
    if (file.size > 256 * 1024) throw Error();
    const values = new Map();
    for (const line of (await file.text()).split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const match = line.match(
        /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#'"]*?))\s*(?:#.*)?$/,
      );
      if (!match || values.has(match[1])) throw Error();
      const value = match[2]?.replaceAll("\\n", "\n") ?? match[3] ?? match[4];
      values.set(match[1], value);
    }
    const blocked = [...values.keys()].filter(
      (key) =>
        settings.reserved.includes(key) ||
        key.startsWith("MCP_BOX_") ||
        !values.get(key).trim(),
    );
    for (const key of blocked) values.delete(key);
    for (const [key, value] of values) {
      const row = Array.from($("variables").children).find(
        (r) => r.dataset.key === key,
      );
      if (!row) variable(key, value);
      else {
        if (row.classList.contains("removed")) row.lastChild.click();
        fillVariable(row.querySelector("input[type=password]"), value);
      }
    }
    $("developer-key").hidden &&= !values.has("UPSTASH_API_KEY");
    settingsMessage(
      blocked.length
        ? "Skipped empty or reserved variables · " +
            blocked.join(", ") +
            ". Review remaining names before saving."
        : "Review the imported names before saving. Remove any personal or deployment credentials.",
    );
  } catch {
    settingsMessage(
      "Use a file under 256 KiB with one unique NAME=value per line.",
    );
  }
};

async function applySettings(patch, message) {
  if (!settings || saving) return;
  saving = true;
  const panel = $("settings");
  panel.inert = true;
  settingsMessage("Saving…");
  try {
    if (patch.features) {
      data = await teamRequest("features", patch.features);
      showFeatures();
      render();
    } else {
      settings = await teamRequest("settings", {
        revision: settings.revision,
        ...patch,
      });
      showSettings();
      data.status = "starting";
      render();
      settingsMessage("Restarting the server and checking its tools…");
      for (let i = 0; i < 125 && settings.state === "starting"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        settings = await teamRequest("settings");
      }
      await update();
      showSettings();
      if (settings.state !== "running" || data.discoveryFailure) {
        settingsMessage(
          data.discoveryFailure
            ? "Tool discovery failed. Check the log and refresh."
            : statuses[settings.state],
        );
        return;
      }
    }
    settingsMessage("");
    notify(message);
  } catch (error) {
    settingsMessage(error.message);
  } finally {
    panel.inert = false;
    saving = false;
    syncView();
  }
}
$("environment").onsubmit = (event) => {
  event.preventDefault();
  const changes = Object.create(null);
  for (const row of $("variables").children) {
    const key = row.dataset.key || row.firstChild.value.trim();
    const field = row.querySelector("input[type=password]");
    const value = importedValues.get(field) ?? field.value;
    const remove = row.classList.contains("removed");
    if (!value && !remove && (!key || settings.keys.includes(key))) continue;
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(key) ||
      Object.hasOwn(changes, key) ||
      (!remove && !value.trim())
    )
      return settingsMessage(
        "Enter a unique variable name and a nonempty value for each row.",
      );
    if (
      !remove &&
      (settings.reserved.includes(key) || key.startsWith("MCP_BOX_"))
    )
      return settingsMessage(key + " is reserved. Remove it from this change.");
    changes[key] = remove ? null : value;
  }
  if (!Object.keys(changes).length)
    return settingsMessage(
      "Enter a new value or remove a variable before saving.",
    );
  if (
    "UPSTASH_API_KEY" in changes &&
    changes.UPSTASH_API_KEY &&
    !window.confirm(
      "Use a dedicated Developer API key. All authorized MCP clients can use its permissions through enabled tools. Continue?",
    )
  )
    return;
  if (
    settings.required.some(
      (key) => !settings.pending?.includes(key) && changes[key] === null,
    ) &&
    !window.confirm(
      "Removing a required variable will stop the server. Continue?",
    )
  )
    return;
  applySettings({ changes }, "Environment saved. Server restarted.");
};
$("features").onsubmit = (event) => {
  event.preventDefault();
  const changes = featureKeys.filter(
    (key) => $(key).checked !== $(key).defaultChecked,
  );
  if (!changes.length) return notify("No feature changes");
  applySettings(
    {
      features: Object.fromEntries(changes.map((key) => [key, $(key).checked])),
    },
    "Features updated",
  );
};
$("access").onsubmit = (event) => {
  event.preventDefault();
  const provider = $("provider").value;
  const issuer = $("issuer").value.trim().toLowerCase().replace(/\/$/, "");
  const organization = $("organization").value.trim();
  if (
    !window.confirm(
      "Change who can access enabled tools and restart this server? Check the MCP URL before reconnecting clients.",
    )
  )
    return;
  applySettings(
    {
      oauth: provider
        ? { provider, issuer, ...(organization && { organization }) }
        : null,
    },
    "MCP authentication updated",
  );
};
$("restart").onclick = () => applySettings({}, "Server restarted");
if (settingsOpen) restoreSection();
renderRoute();
if (view === "/docs") loadDocs();
else update();

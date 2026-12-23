// Synthetic local data shared by the browser suite and the development preview.
export const now = Date.UTC(2026, 8, 17, 16, 35) / 1000;
export const origin = "https://admin.example.invalid";
export const dashboardLogin = {
  auth: "cli",
  name: "demo",
  url: origin,
  createdAt: 123,
  deploymentId: "dep_" + "1".repeat(32),
  sessionId: "2".repeat(32),
  upstashAuth: "box-api-key",
  redisUrl: "https://fixture.upstash.io",
};
export function sample() {
  const tools = [
    ["add_observations", "Add observations to existing entities.", 60],
    ["create_entities", "Create new entities in the knowledge graph.", 30],
    ["create_relations", "Create relationships between entities.", 30],
    ["delete_entities", "Remove entities and their associated relations.", 0],
    ["open_nodes", "Open specific nodes by name.", 0],
    ["read_graph", "Read the entire knowledge graph.", 0],
    ["search_nodes", "Find nodes by name, type or observation.", 60],
  ].map(([name, description, rpm], i) => ({
    name,
    description,
    rpm,
    enabled: i !== 3,
    inputs: [{ name: "query", type: "string", required: true }],
  }));
  const usage = [];
  for (let i = 0; i < 24; i++) {
    const hour = Math.floor(now / 3600) - 23 + i;
    const vol = [
      15, 18, 29, 23, 28, 17, 32, 39, 24, 20, 36, 45, 32, 56, 60, 58, 48, 33,
      42, 68, 55, 46, 71, 78,
    ][i];
    const latency = [
      70, 62, 65, 75, 69, 61, 54, 57, 67, 58, 54, 53, 46, 48, 59, 69, 62, 67,
      54, 61, 47, 44, 37, 42,
    ][i];
    for (const [idx, tool] of tools.entries()) {
      const calls = Math.round(
        vol * [0.42, 0.13, 0.35, 0, 0.11, 0.25, 0.22][idx],
      );
      if (calls)
        usage.push({
          hour,
          name: tool.name,
          calls,
          elapsed: Math.round(
            calls * latency * [0.8, 1.5, 0.7, 0, 0.5, 1.2, 0.9][idx],
          ),
          outcome: "ok",
        });
    }
    for (const [outcome, n, id] of [
      ["disabled", i % 5 === 0 ? 2 : 0, 3],
      ["limited", i % 6 === 1 ? 3 : 0, 0],
      ["error", [2, 7, 8, 13, 19, 22].includes(i) ? 1 : 0, 1],
    ])
      if (n)
        usage.push({
          hour,
          name: tools[id].name,
          calls: n,
          elapsed: outcome === "error" ? 23 : 0,
          outcome,
        });
  }
  const events = ["ok", "limited", "ok", "error", "disabled", "ok", "ok"].map(
    (outcome, i) => ({
      ts: now - i * 75,
      elapsed: 35 + i * 11,
      outcome,
      name: tools[[0, 0, 2, 1, 3, 4, 5][i]].name,
    }),
  );
  return {
    now,
    name: "memory-server",
    runtime: "node",
    transport: "stdio",
    url: "https://memory-server.example.invalid/mcp",
    auth: "bearer",
    status: "running",
    isOwner: true,
    features: {
      activity: true,
      rateLimits: true,
      toolControls: true,
      publicDocs: true,
    },
    policyReady: true,
    limit: 120,
    tools,
    otherTools: [],
    inactiveTools: [],
    events,
    usage,
    lastDiscovery: now - 300,
  };
}

export function dashboardFixture() {
  const state = {
    data: sample(),
    fail: false,
    members: [
      { label: "Alex Chen", active: true },
      { label: "Derya Yılmaz", active: true },
      { label: "Jo Rivera", active: false },
    ],
    requests: [],
    settings: {
      state: "running",
      keys: ["DATABASE_URL", "LOG_LEVEL"],
      required: ["DATABASE_URL"],
      reserved: [],
      revision: "rev",
      oauthUrl: "https://oauth.example.invalid/mcp",
      missing: [],
      pending: [],
      events: [{ time: now, message: "MCP server started" }],
    },
  };
  function api(path, body) {
    if (body) {
      if (path === "policy") {
        const item = state.data.tools.find((t) => t.name === body.tool);
        if ("enabled" in body) item.enabled = body.enabled;
        if ("limit" in body) {
          if (item) item.rpm = body.limit;
          else state.data.limit = body.limit;
        }
      }
      if (path === "features") Object.assign(state.data.features, body);
      if (path === "team/invite") {
        if (body.renew)
          state.members.find((m) => m.label === body.label).active = false;
        else state.members.push({ label: body.label, active: false });
        return { url: origin + "/login#invite=test-only" };
      }
      if (path === "team/remove") {
        state.members = state.members.filter((m) => m.label !== body.label);
        return { ok: true };
      }
    }
    if (path === "docs") {
      const { name, url, auth, oauth, status, lastDiscovery, limit } =
        state.data;
      return {
        name,
        url,
        auth,
        oauth: oauth && { provider: oauth.provider },
        status,
        lastDiscovery,
        limit,
        tools: state.data.tools
          .filter((t) => t.enabled)
          .map((t) => ({ ...t, limit: t.rpm })),
      };
    }
    if (path === "settings") return state.settings;
    if (path === "team") return { members: state.members };
    return state.data;
  }

  // Mirror the gateway's authenticated page shell before any API requests.
  function shell(html, path) {
    const { isOwner, teamRole, features } = state.data;
    const role = teamRole
      ? ` data-team-role="${teamRole}"`
      : isOwner
        ? ""
        : " data-member";
    return html.replace(
      'data-route="/"',
      `data-route="${path}"${role}${features.activity ? "" : " data-no-activity"}`,
    );
  }
  return { api, state, shell };
}

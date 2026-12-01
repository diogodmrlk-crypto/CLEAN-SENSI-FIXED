import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function makeResponse() {
  return {
    headers: {} as Record<string, string>,
    statusCode: 200,
    body: "",
    setHeader(name: string, value: string) { this.headers[name] = value; },
    end(value: string) { this.body = value; },
  };
}

async function invoke(path: string, input: Record<string, unknown>, cookie = "") {
  const handler = (await import("../api/trpc")).default;
  const res = makeResponse();
  const headers: Record<string, string> = { "x-forwarded-for": "203.0.113.7, 10.0.0.1", "user-agent": "Unit Test Browser" };
  if (cookie) headers.cookie = cookie.split(";")[0];
  await handler({ url: `/api/trpc?path=${encodeURIComponent(path)}`, method: "POST", headers, body: { json: input } }, res);
  return res;
}

function responseData(response: ReturnType<typeof makeResponse>) {
  return JSON.parse(response.body).result.data.json;
}

function mockPurpou(initial: Record<string, unknown>[] = []) {
  const rows = initial;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method !== "GET") expect(new Headers(init?.headers).get("x-api-key")).toBe("unit-test-sync-token");
    if (method === "GET" && url.pathname === "/licencas") return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "POST" && url.pathname === "/api/import") {
      const body = JSON.parse(String(init?.body));
      const payload = Array.isArray(body) ? body : [body];
      const items = payload.map((value: Record<string, unknown>) => {
        const existing = rows.find(row => row.key === value.key);
        const saved = { ...value, id: existing?.id ?? `purpou-${rows.length + 1}` };
        if (existing) Object.assign(existing, saved);
        else rows.push(saved);
        return { ...saved };
      });
      return new Response(JSON.stringify({ success: true, count: items.length, items }), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (method === "PATCH" && url.pathname.startsWith("/licencas/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const row = rows.find(value => value.id === id);
      if (!row) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      Object.assign(row, JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(row), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "DELETE" && url.pathname.startsWith("/licencas/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const index = rows.findIndex(row => row.id === id);
      if (index < 0) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      rows.splice(index, 1);
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && url.pathname === "/api/delete-batch") {
      const { ids } = JSON.parse(String(init?.body));
      const before = rows.length;
      for (let index = rows.length - 1; index >= 0; index--) if (ids.includes(String(rows[index].id))) rows.splice(index, 1);
      return new Response(JSON.stringify({ success: true, count: ids.length, deleted: before - rows.length }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected Purpou request: ${method} ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { rows, fetchMock };
}

describe("Vercel tRPC license flows", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("RBXIS_ADMIN_KEY", "correct-admin-key");
    vi.stubEnv("RBXIS_SESSION_SECRET", "unit-test-session-secret");
    vi.stubEnv("CLEAN_SENSI_SYNC_TOKEN", "unit-test-sync-token");
    vi.stubEnv("LICENSES_API_URL", "https://purpou.example/licencas");
    vi.stubEnv("DISCORD_ADMIN_LOGIN_WEBHOOK", "https://discord.com/api/webhooks/123/test-token");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("notifies Discord only for an incorrect admin key and never includes the submitted key", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await invoke("auth.adminLogin", { adminKey: "wrong-admin-key" });
    expect(res.statusCode).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://discord.com/api/webhooks/123/test-token");
    const payload = JSON.parse(String(init?.body));
    expect(payload.embeds[0].title).toContain("inválida");
    expect(JSON.stringify(payload)).toContain("203.0.113.7");
    expect(JSON.stringify(payload)).not.toContain("wrong-admin-key");
    expect(JSON.stringify(payload)).not.toContain("correct-admin-key");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
  });

  it("does not notify Discord when the admin key is correct", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    expect(res.statusCode).toBe(200);
    expect(responseData(res).username).toBe("CLEADMIN00");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a monthly license through import and activates it for exactly 30 days on first login", async () => {
    const { rows, fetchMock } = mockPurpou();
    const admin = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const created = await invoke("admin.createLicense", { username: "monthly_user", planId: "monthly", durationValue: 1, durationUnit: "months" }, admin.headers["Set-Cookie"]);
    expect(created.statusCode).toBe(200);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
    expect(rows[0]).toMatchObject({ username: "monthly_user", type: "monthly", expire: 30, used: false, activatedAt: 0, expiresAt: 0, status: "active" });
    expect(responseData(created)).toMatchObject({ planId: "monthly", durationValue: 1, durationUnit: "months" });

    const key = String(responseData(created).accessKey);
    const login = await invoke("auth.login", { accessKey: key, deviceId: "device-monthly-1234" });
    expect(login.statusCode).toBe(200);
    expect(Number(rows[0].expiresAt) - Number(rows[0].activatedAt)).toBe(30 * 24 * 60 * 60);
    const expiryAfterActivation = Number(rows[0].expiresAt);
    const secondLogin = await invoke("auth.login", { accessKey: key, deviceId: "device-monthly-1234" });
    expect(secondLogin.statusCode).toBe(200);
    expect(Number(rows[0].expiresAt)).toBe(expiryAfterActivation);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("rejects invalid monthly duration without sending an import", async () => {
    const { fetchMock } = mockPurpou();
    const admin = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const response = await invoke("admin.createLicense", { username: "monthly_user", planId: "monthly", durationValue: 2, durationUnit: "months" }, admin.headers["Set-Cookie"]);
    expect(response.statusCode).toBe(400);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("rejects an expired license and deletes it in one batch", async () => {
    const now = Math.floor(Date.now() / 1000);
    const row = { id: "expired-1", key: "CLEAN-SENSI-monthly-expired", username: "monthly_user", used: true, device: "device-monthly-1234", expire: 30, type: "monthly", createdAt: now - 31 * 86400, activatedAt: now - 30 * 86400 - 1, expiresAt: now - 1, status: "active", onlineAt: 0, history: [] };
    const { rows, fetchMock } = mockPurpou([row]);
    const response = await invoke("auth.login", { accessKey: row.key, deviceId: "device-monthly-1234" });
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body).error.json.message).toContain("expirou");
    expect(rows).toEqual([]);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    const deletion = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(new URL(String(deletion?.[0])).pathname).toBe("/api/delete-batch");
    expect(JSON.parse(String(deletion?.[1]?.body)).ids).toEqual(["expired-1"]);
  });

  it("blocks an expired user session and removes its key through the atomic batch route", async () => {
    const now = Math.floor(Date.now() / 1000);
    const row = { id: "hourly-session-1", key: "CLEAN-SENSI-hourly-session", username: "hourly_user", used: true, device: "device-hourly-1234", expire: 1, type: "hourly", createdAt: now - 60, activatedAt: now - 60, expiresAt: now + 3600, status: "active", onlineAt: 0, history: [] };
    const { rows, fetchMock } = mockPurpou([row]);
    const login = await invoke("auth.login", { accessKey: row.key, deviceId: "device-hourly-1234" });
    expect(login.statusCode).toBe(200);
    row.expiresAt = now - 1;
    const generated = await invoke("generator.generate", { operatingSystem: "android", device: "Android phone", performance: "medium" }, login.headers["Set-Cookie"]);
    expect(generated.statusCode).toBe(403);
    expect(rows).toEqual([]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length).toBe(1);
  });

  it("persists sensitivity history and favorites in the license record", async () => {
    const now = Math.floor(Date.now() / 1000);
    const row = { id: "history-1", key: "CLEAN-SENSI-weekly-history", username: "history_user", used: true, device: "device-history-1234", expire: 7, type: "weekly", createdAt: now, activatedAt: now, expiresAt: now + 7 * 86400, status: "active", onlineAt: now, history: [] as Record<string, any>[] };
    const { rows } = mockPurpou([row]);
    const login = await invoke("auth.login", { accessKey: row.key, deviceId: "device-history-1234" });
    const generated = await invoke("generator.generate", { operatingSystem: "android", device: "Android phone", performance: "medium" }, login.headers["Set-Cookie"]);
    expect(generated.statusCode).toBe(200);
    expect(rows[0].history).toHaveLength(1);
    const historyId = Number(responseData(generated).historyId);
    const favorite = await invoke("generator.toggleFavorite", { historyId }, login.headers["Set-Cookie"]);
    expect(favorite.statusCode).toBe(200);
    const favorites = await invoke("generator.favorites", {}, login.headers["Set-Cookie"]);
    expect(responseData(favorites)).toHaveLength(1);
    expect(responseData(favorites)[0].favorite).toBe(true);
  });

  it("does not expose a failed batch deletion as success or delete when Purpou returns 429", async () => {
    const now = Math.floor(Date.now() / 1000);
    const row = { id: "expired-429", key: "EXPIRED-429", used: true, device: "old-device", expire: 1, type: "hourly", createdAt: now - 3600, activatedAt: now - 3600, expiresAt: now - 1, status: "active", onlineAt: 0, history: [] };
    const { rows, fetchMock } = mockPurpou([row]);
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
      if (init?.method === "POST" && url.pathname === "/api/delete-batch") return new Response("limited", { status: 429, headers: { "retry-after": "30" } });
      throw new Error(`Unexpected request ${init?.method} ${url.pathname}`);
    });
    const response = await invoke("auth.login", { accessKey: row.key, deviceId: "old-device-1234" });
    expect(response.statusCode).toBe(429);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(response.body)).not.toContain("unit-test-sync-token");
  });

  it("keeps resetAll admin-only and deletes all remaining records in one batch", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = { id: "201", key: "expired-one", used: true, device: "hwid", expire: 1, type: "daily", createdAt: now - 86401, activatedAt: now - 86401, expiresAt: now - 1, status: "active", onlineAt: 0, history: [] };
    const active = { id: "202", key: "active-two", used: false, device: "", expire: 7, type: "weekly", createdAt: now, activatedAt: 0, expiresAt: 0, status: "active", onlineAt: 0, history: [] };
    const { rows, fetchMock } = mockPurpou([expired, active]);
    const denied = await invoke("admin.resetAll", { confirm: true });
    expect(denied.statusCode).toBe(401);
    const login = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const reset = await invoke("admin.resetAll", { confirm: true }, login.headers["Set-Cookie"]);
    expect(reset.statusCode).toBe(200);
    expect(responseData(reset)).toEqual({ success: true, count: 1 });
    expect(rows).toEqual([]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  });

  it("fails closed when session, admin, or sync secrets are missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RBXIS_SESSION_SECRET", "");
    const noSession = await invoke("auth.login", { accessKey: "YXZ-hourly-test", deviceId: "device-1234" });
    expect(noSession.statusCode).toBe(503);
    vi.stubEnv("RBXIS_SESSION_SECRET", "unit-test-session-secret");
    vi.stubEnv("RBXIS_ADMIN_KEY", "");
    const noAdmin = await invoke("auth.adminLogin", { adminKey: "anything" });
    expect(noAdmin.statusCode).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

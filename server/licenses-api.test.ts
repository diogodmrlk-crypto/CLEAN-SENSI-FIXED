import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const token = "unit-test-sync-token-never-log-this";

function record(id: string, key: string) {
  return {
    id,
    key,
    username: "teste",
    used: true,
    device: "device-12345678",
    expire: 30,
    type: "monthly",
    createdAt: 1_800_000_000,
    activatedAt: 1_800_000_100,
    expiresAt: 1_802_592_100,
    status: "active",
    onlineAt: 1_800_000_200,
    history: [{ id: 1, favorite: true }],
  };
}

function apiUrl(input: RequestInfo | URL) {
  return new URL(String(input));
}

describe("Purpou licenses API client", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("LICENSES_API_URL", "https://purpou.example/licencas");
    vi.stubEnv("CLEAN_SENSI_SYNC_TOKEN", token);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("normalizes without changing Unix-second timestamps, status, device, and history", async () => {
    const { normalizeLicenseRecord } = await import("./licenses-api");
    const value = normalizeLicenseRecord({ ...record("p-1", "K-1"), used: 1, history: JSON.stringify([{ id: 3, favorite: true }]) }, true);
    expect(value).toMatchObject({ id: "p-1", key: "K-1", used: true, device: "device-12345678", activatedAt: 1_800_000_100, expiresAt: 1_802_592_100, history: [{ id: 3, favorite: true }] });
    expect(() => normalizeLicenseRecord({ ...record("p-1", "K-1"), status: "mystery" })).toThrow("status");
  });

  it("does not expose the sync token or upstream body when authentication is rejected", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return new Response("[]", { status: 200 });
      return new Response(`rejected ${token}`, { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { importLicenses, LicenseApiError } = await import("./licenses-api");

    await expect(importLicenses(record("p-1", "K-1") as any)).rejects.toMatchObject({
      httpStatus: 502,
      code: "LICENSE_API_AUTH_REJECTED",
    });
    try {
      await importLicenses(record("p-2", "K-2") as any);
    } catch (error) {
      expect(error).toBeInstanceOf(LicenseApiError);
      expect((error as Error).message).not.toContain(token);
      expect((error as Error).message).not.toContain("rejected");
    }
    const write = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(new Headers(write?.[1]?.headers).get("x-api-key")).toBe(token);
  });

  it("uses POST /api/import for a single record and accepts only a confirmed upsert response", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = apiUrl(input);
      if ((init?.method ?? "GET") === "GET") return new Response("[]", { status: 200 });
      expect(url.pathname).toBe("/api/import");
      const item = { ...JSON.parse(String(init?.body)), id: "new-id" };
      return new Response(JSON.stringify({ success: true, count: 1, items: [item] }), { status: 201, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { importLicenses } = await import("./licenses-api");
    const [saved] = await importLicenses({ ...record("source-id", "K-1"), id: undefined } as any);
    expect(saved).toMatchObject({ id: "new-id", key: "K-1", expiresAt: 1_802_592_100 });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ key: "K-1", history: [{ id: 1, favorite: true }] });
    expect(post?.[1]?.redirect).toBe("error");
  });

  it("rejects imports over 100 before any request and rejects new keys past the 1,000-key cap", async () => {
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { importLicenses, createLicense } = await import("./licenses-api");
    await expect(importLicenses(Array.from({ length: 101 }, (_, index) => record(String(index), `K-${index}`)) as any)).rejects.toMatchObject({ code: "LICENSE_IMPORT_BATCH_SIZE" });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => new Response(JSON.stringify(Array.from({ length: 1000 }, (_, index) => record(String(index), `K-${index}`))), { status: 200 }));
    await expect(createLicense({ username: "teste", type: "daily", expire: 1 })).rejects.toMatchObject({ code: "LICENSE_TOTAL_LIMIT" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects batch deletion over 1,000 IDs before sending a write", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { deleteLicensesByIds } = await import("./licenses-api");
    await expect(deleteLicensesByIds(Array.from({ length: 1001 }, (_, index) => String(index)))).rejects.toMatchObject({ code: "LICENSE_DELETE_BATCH_SIZE" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends at most 1,000 unique IDs to the protected atomic delete endpoint", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ success: true, count: body.ids.length, deleted: body.ids.length }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { deleteLicensesByIds } = await import("./licenses-api");
    const ids = Array.from({ length: 1000 }, (_, index) => String(index));
    const result = await deleteLicensesByIds([...ids, ids[0]]);
    expect(result).toEqual({ success: true, count: 1000 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(apiUrl(url).pathname).toBe("/api/delete-batch");
    expect(JSON.parse(String(init?.body)).ids).toHaveLength(1000);
    expect(new Headers(init?.headers).get("x-api-key")).toBe(token);
  });
});

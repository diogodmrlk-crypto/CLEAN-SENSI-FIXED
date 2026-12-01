import { randomBytes } from "node:crypto";

export type LicenseRecord = {
  id?: string;
  key: string;
  username?: string;
  used: boolean;
  device: string;
  expire: number;
  type: string;
  createdAt: number;
  activatedAt: number;
  expiresAt: number;
  status: "active" | "revoked" | "blocked";
  onlineAt: number;
  history: unknown;
};

export const DEFAULT_LICENSES_API_URL = "https://purpouwebdevdiscldcl.discloud.dev/licencas";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_LICENSES = 1000;
export const MAX_LICENSES_PER_IMPORT = 100;
export const MAX_LICENSES_PER_DELETE = 1000;

export class LicenseApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "LicenseApiError";
  }
}

function failConfiguration(message: string): never {
  throw new LicenseApiError(message, 503, "LICENSE_API_CONFIGURATION");
}

function collectionUrl() {
  const configured = process.env.LICENSES_API_URL?.trim() || DEFAULT_LICENSES_API_URL;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return failConfiguration("LICENSES_API_URL não é uma URL válida.");
  }
  if (url.username || url.password || url.search || url.hash) {
    return failConfiguration("LICENSES_API_URL deve conter somente a URL da coleção de licenças.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    return failConfiguration("LICENSES_API_URL deve usar HTTPS.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/licencas") ? path : `${path}/licencas`;
  return url;
}

function itemUrl(id: string) {
  const url = collectionUrl();
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${encodeURIComponent(id)}`;
  return url;
}

function actionUrl(path: string) {
  const url = collectionUrl();
  url.pathname = path;
  return url;
}

function syncToken() {
  const token = process.env.CLEAN_SENSI_SYNC_TOKEN?.trim();
  if (!token) failConfiguration("CLEAN_SENSI_SYNC_TOKEN não está configurado no backend.");
  return token;
}

function statusError(status: number) {
  if (status === 401 || status === 403) {
    return new LicenseApiError("A API Purpou recusou a autenticação de integração (401/403). Verifique o segredo configurado no backend.", 502, "LICENSE_API_AUTH_REJECTED", status);
  }
  if (status === 404) return new LicenseApiError("Licença ou rota não encontrada na API Purpou.", 404, "LICENSE_API_NOT_FOUND", status);
  if (status === 409) return new LicenseApiError("A API Purpou informou conflito de dados.", 409, "LICENSE_API_CONFLICT", status);
  if (status === 429) return new LicenseApiError("A API Purpou atingiu o limite de requisições. Tente novamente mais tarde.", 429, "LICENSE_API_RATE_LIMITED", status);
  if (status >= 500) return new LicenseApiError("A API Purpou está temporariamente indisponível.", 503, "LICENSE_API_UNAVAILABLE", status);
  return new LicenseApiError(`A API Purpou respondeu com HTTP ${status}.`, 502, "LICENSE_API_HTTP_ERROR", status);
}

function retryDelay(response: Response) {
  const value = Number(response.headers.get("retry-after") ?? "");
  // Do not hold a serverless function open for a long rate-limit window.
  if (Number.isFinite(value) && value > 2) return null;
  return Number.isFinite(value) && value > 0 ? value * 1000 : 300;
}

async function requestJson<T>(url: URL, init: RequestInit = {}, protectedWrite = false): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (init.body !== undefined && init.body !== null) headers.set("content-type", "application/json");
  if (protectedWrite) headers.set("x-api-key", syncToken());

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers, signal: controller.signal, cache: "no-store", redirect: "error" });
    } catch (error) {
      clearTimeout(timeout);
      const timedOut = error instanceof Error && error.name === "AbortError";
      if (attempt === 0) {
        await new Promise(resolve => setTimeout(resolve, 200));
        continue;
      }
      throw new LicenseApiError(
        timedOut ? "A conexão com a API Purpou excedeu o tempo limite." : "Não foi possível conectar à API Purpou.",
        503,
        timedOut ? "LICENSE_API_TIMEOUT" : "LICENSE_API_NETWORK_ERROR",
      );
    }
    clearTimeout(timeout);

    if (!response.ok) {
      const error = statusError(response.status);
      if (attempt === 0 && [429, 500, 502, 503, 504].includes(response.status)) {
        const delay = retryDelay(response);
        if (delay !== null) {
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
      }
      throw error;
    }
    if (response.status === 204) return undefined as T;

    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new LicenseApiError("A resposta da API Purpou excedeu o tamanho permitido.", 502, "LICENSE_API_RESPONSE_TOO_LARGE");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new LicenseApiError("Não foi possível ler a resposta da API Purpou.", 502, "LICENSE_API_INVALID_RESPONSE");
    }
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new LicenseApiError("A resposta da API Purpou excedeu o tamanho permitido.", 502, "LICENSE_API_RESPONSE_TOO_LARGE");
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new LicenseApiError("A API Purpou retornou JSON inválido.", 502, "LICENSE_API_INVALID_RESPONSE");
    }
  }
  throw new LicenseApiError("A API Purpou está temporariamente indisponível.", 503, "LICENSE_API_UNAVAILABLE");
}

function numericField(value: unknown, field: string) {
  if (value === undefined || value === null || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new LicenseApiError(`A API Purpou retornou um valor inválido para ${field}.`, 502, "LICENSE_API_INVALID_RECORD");
  }
  return number;
}

export function normalizeLicenseRecord(value: unknown, requireId = false): LicenseRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new LicenseApiError("A API Purpou retornou uma licença em formato inválido.", 502, "LICENSE_API_INVALID_RECORD");
  }
  const row = value as Record<string, unknown>;
  if (typeof row.key !== "string" || !row.key.trim()) {
    throw new LicenseApiError("A API Purpou retornou uma licença sem key válida.", 502, "LICENSE_API_INVALID_RECORD");
  }
  const id = row.id === undefined || row.id === null ? undefined : String(row.id);
  if (requireId && !id) {
    throw new LicenseApiError("A API Purpou retornou uma licença sem ID.", 502, "LICENSE_API_INVALID_RECORD");
  }
  if (row.status !== undefined && !["active", "revoked", "blocked"].includes(String(row.status))) {
    throw new LicenseApiError("A API Purpou retornou um status de licença desconhecido.", 502, "LICENSE_API_INVALID_RECORD");
  }
  let history = row.history ?? [];
  if (typeof history === "string") {
    try {
      history = JSON.parse(history);
    } catch {
      throw new LicenseApiError("A API Purpou retornou um histórico inválido.", 502, "LICENSE_API_INVALID_RECORD");
    }
  }
  return {
    ...(id ? { id } : {}),
    key: row.key,
    username: row.username === undefined || row.username === null ? undefined : String(row.username),
    used: row.used === true || row.used === 1 || row.used === "1" || row.used === "true",
    device: row.device === undefined || row.device === null ? "" : String(row.device),
    expire: numericField(row.expire, "expire"),
    type: row.type === undefined || row.type === null ? "daily" : String(row.type),
    createdAt: numericField(row.createdAt, "createdAt"),
    activatedAt: numericField(row.activatedAt, "activatedAt"),
    expiresAt: numericField(row.expiresAt, "expiresAt"),
    status: row.status === "revoked" || row.status === "blocked" ? row.status : "active",
    onlineAt: numericField(row.onlineAt, "onlineAt"),
    history,
  };
}

function requireId(id: string | undefined): string {
  if (!id?.trim()) throw new LicenseApiError("A licença não possui ID para esta operação.", 400, "LICENSE_ID_REQUIRED");
  return id;
}

export async function listLicenses(): Promise<LicenseRecord[]> {
  const rows = await requestJson<unknown>(collectionUrl());
  if (!Array.isArray(rows)) {
    throw new LicenseApiError("A API Purpou não retornou uma lista de licenças.", 502, "LICENSE_API_INVALID_RESPONSE");
  }
  return rows.map(row => normalizeLicenseRecord(row, true));
}

export async function getLicenseById(id: string): Promise<LicenseRecord | undefined> {
  try {
    return normalizeLicenseRecord(await requestJson<unknown>(itemUrl(id)), true);
  } catch (error) {
    if (error instanceof LicenseApiError && error.upstreamStatus === 404) return undefined;
    throw error;
  }
}

export async function findLicenseByKey(accessKey: string): Promise<LicenseRecord | undefined> {
  const rows = await listLicenses();
  return rows.find(row => row.key.trim() === accessKey.trim());
}

export async function importLicenses(records: LicenseRecord | LicenseRecord[]): Promise<LicenseRecord[]> {
  const payload = Array.isArray(records) ? records : [records];
  if (payload.length < 1 || payload.length > MAX_LICENSES_PER_IMPORT) {
    throw new LicenseApiError("A importação aceita de 1 a 100 licenças por chamada.", 400, "LICENSE_IMPORT_BATCH_SIZE");
  }
  const normalized = payload.map(row => normalizeLicenseRecord(row));
  const batchKeys = new Set<string>();
  for (const row of normalized) {
    if (batchKeys.has(row.key)) throw new LicenseApiError("O lote contém keys duplicadas.", 409, "LICENSE_DUPLICATE_KEY");
    batchKeys.add(row.key);
  }
  const existing = await listLicenses();
  const existingKeys = new Set(existing.map(row => row.key));
  const additions = normalized.filter(row => !existingKeys.has(row.key)).length;
  if (existing.length + additions > MAX_TOTAL_LICENSES) {
    throw new LicenseApiError("O limite configurado de 1.000 keys seria ultrapassado.", 409, "LICENSE_TOTAL_LIMIT");
  }
  const result = await requestJson<unknown>(actionUrl("/api/import"), {
    method: "POST",
    body: JSON.stringify(Array.isArray(records) ? normalized : normalized[0]),
  }, true);
  if (!result || typeof result !== "object") {
    throw new LicenseApiError("A API Purpou não confirmou a gravação da licença.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  }
  const response = result as Record<string, unknown>;
  if (response.success !== true || !Array.isArray(response.items) || Number(response.count) !== payload.length || response.items.length !== payload.length) {
    throw new LicenseApiError("A API Purpou não confirmou a gravação de todas as licenças.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  }
  const saved = response.items.map(row => normalizeLicenseRecord(row, true));
  if (saved.some((row, index) => row.key !== normalized[index].key)) {
    throw new LicenseApiError("A API Purpou retornou registros diferentes dos enviados.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  }
  return saved;
}

export async function createLicense(input: { username: string; type: string; expire: number; now?: number }): Promise<LicenseRecord> {
  const rows = await listLicenses();
  if (rows.length >= MAX_TOTAL_LICENSES) throw new LicenseApiError("O limite configurado de 1.000 keys foi atingido.", 409, "LICENSE_TOTAL_LIMIT");
  const existingKeys = new Set(rows.map(row => row.key));
  let key = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `CLEAN-SENSI-${input.type}-${randomBytes(6).toString("hex").toUpperCase()}`;
    if (!existingKeys.has(candidate)) { key = candidate; break; }
  }
  if (!key) throw new LicenseApiError("Não foi possível gerar uma key única. Tente novamente.", 503, "LICENSE_KEY_COLLISION");
  const [saved] = await importLicenses({
    key,
    username: input.username,
    used: false,
    device: "",
    expire: input.expire,
    type: input.type,
    createdAt: input.now ?? Math.floor(Date.now() / 1000),
    activatedAt: 0,
    expiresAt: 0,
    status: "active",
    onlineAt: 0,
    history: [],
  });
  return saved;
}

export async function updateLicenseById(id: string, patch: Partial<LicenseRecord>): Promise<LicenseRecord> {
  const allowed = ["key", "username", "used", "device", "expire", "type", "createdAt", "activatedAt", "expiresAt", "status", "onlineAt", "history"] as const;
  const body: Record<string, unknown> = {};
  for (const field of allowed) if (patch[field] !== undefined) body[field] = patch[field];
  const saved = normalizeLicenseRecord(await requestJson<unknown>(itemUrl(requireId(id)), {
    method: "PATCH",
    body: JSON.stringify(body),
  }, true), true);
  if (saved.id !== id) throw new LicenseApiError("A API Purpou retornou um ID diferente do solicitado.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  return saved;
}

export async function deleteLicenseById(id: string): Promise<{ success: true; alreadyMissing?: true }> {
  requireId(id);
  try {
    const result = await requestJson<unknown>(itemUrl(id), { method: "DELETE" }, true);
    if (!result || typeof result !== "object" || (result as Record<string, unknown>).success !== true) {
      throw new LicenseApiError("A API Purpou não confirmou a exclusão da licença.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
    }
    return { success: true };
  } catch (error) {
    if (error instanceof LicenseApiError && error.upstreamStatus === 404) return { success: true, alreadyMissing: true };
    throw error;
  }
}

/** Requires the matching batch-delete route in the Discloud API patch. */
export async function deleteLicensesByIds(ids: string[]): Promise<{ success: true; count: number }> {
  const uniqueIds = Array.from(new Set(ids.map(requireId)));
  if (uniqueIds.length === 0) return { success: true, count: 0 };
  if (uniqueIds.length > MAX_LICENSES_PER_DELETE) {
    throw new LicenseApiError(`A exclusão em lote aceita até ${MAX_LICENSES_PER_DELETE} licenças por chamada.`, 400, "LICENSE_DELETE_BATCH_SIZE");
  }
  const result = await requestJson<unknown>(actionUrl("/api/delete-batch"), {
    method: "POST",
    body: JSON.stringify({ ids: uniqueIds }),
  }, true);
  if (!result || typeof result !== "object") {
    throw new LicenseApiError("A API Purpou não confirmou a exclusão em lote.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  }
  const response = result as Record<string, unknown>;
  if (response.success !== true || Number(response.count) !== uniqueIds.length) {
    throw new LicenseApiError("A API Purpou não confirmou a exclusão de todas as licenças.", 502, "LICENSE_API_WRITE_UNCONFIRMED");
  }
  return { success: true, count: uniqueIds.length };
}

export function licenseRecordToProductLicense(value: LicenseRecord) {
  const expiresAt = value.expiresAt ? new Date(value.expiresAt * 1000) : new Date("2099-12-31T23:59:59Z");
  const type = value.type;
  let durationValue = Math.max(0, Number(value.expire) || 0);
  let durationUnit: "hours" | "days" | "weeks" | "months" | "years" = type === "hourly" ? "hours" : "days";
  if (type === "perm") durationValue = 0;
  else if (type === "weekly") { durationValue = Math.max(1, Math.round(durationValue / 7)); durationUnit = "weeks"; }
  else if (type === "monthly") { durationValue = Math.max(1, Math.round(durationValue / 30)); durationUnit = "months"; }
  else if (type === "yearly") { durationValue = Math.max(1, Math.round(durationValue / 365)); durationUnit = "years"; }
  const numericId = (raw: string) => {
    let hash = 0;
    for (const char of raw) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return Math.max(1, hash);
  };
  const id = value.id ?? value.key;
  return {
    id: numericId(id),
    userId: numericId(`${value.key}:user`),
    username: value.username ?? value.key,
    accessKey: value.key,
    planId: type,
    durationValue,
    durationUnit,
    expiresAt,
    status: value.status,
    deviceId: value.device || null,
    used: Boolean(value.used || value.device || value.activatedAt),
    lastLoginAt: value.activatedAt ? new Date(value.activatedAt * 1000) : null,
    createdAt: new Date(value.createdAt * 1000),
    updatedAt: new Date(),
    history: Array.isArray(value.history) ? value.history : [],
  };
}

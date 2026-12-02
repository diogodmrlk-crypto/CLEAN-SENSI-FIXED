import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import superjson from "superjson";
import type { LicenseRecord } from "../server/licenses-api";

type LicenseApi = typeof import("../server/licenses-api");
let licenseApiPromise: Promise<LicenseApi> | undefined;
function getLicenseApi() {
  licenseApiPromise ??= import("../server/licenses-api");
  return licenseApiPromise;
}

const adminKey = () => process.env.RBXIS_ADMIN_KEY?.trim() || "";
const DURATION_UNITS = ["hours", "days", "weeks", "months", "years"] as const;
const VALID_PLAN_IDS = new Set<string>(["hourly", "daily", "weekly", "monthly", "perm"]);
const VALID_DURATION_UNITS = new Set<string>(DURATION_UNITS);
const SESSION_COOKIE = "rbxis_session_v3";
const secret = () => process.env.RBXIS_SESSION_SECRET || "";
const encode = (value: string) => Buffer.from(value).toString("base64url");
const sign = (payload: string) => createHmac("sha256", secret()).update(payload).digest("base64url");

function durationInDays(value: number, unit: (typeof DURATION_UNITS)[number]) {
  if (unit === "hours") return value / 24;
  if (unit === "days") return value;
  if (unit === "weeks") return value * 7;
  if (unit === "months") return value * 30;
  return value * 365;
}

function storedExpiryForPlan(planId: string, value: number, unit: (typeof DURATION_UNITS)[number]) {
  if (planId === "perm") return 0;
  if (planId === "hourly") return value;
  return durationInDays(value, unit);
}

function durationFromStoredExpiry(type: string, expire: number) {
  const amount = Math.max(0, Number(expire) || 0);
  if (type === "perm") return { value: 0, unit: "days" as const };
  if (type === "hourly") return { value: amount, unit: "hours" as const };
  if (type === "weekly") return { value: Math.max(1, Math.round(amount / 7)), unit: "weeks" as const };
  if (type === "monthly") return { value: Math.max(1, Math.round(amount / 30)), unit: "months" as const };
  if (type === "yearly") return { value: Math.max(1, Math.round(amount / 365)), unit: "years" as const };
  return { value: amount, unit: "days" as const };
}

function tokenForAdmin() {
  const payload = encode(JSON.stringify({ role: "admin", username: "CLEADMIN00", expiresAt: Date.now() + 2_592_000_000 }));
  return `${payload}.${sign(payload)}`;
}

function tokenForUser(key: LicenseRecord) {
  const keyExpiresAt = keyExpirySeconds(key);
  const expiresAt = keyExpiresAt ? keyExpiresAt * 1000 : Date.now() + 31_536_000_000;
  const payload = encode(JSON.stringify({ role: "user", accessKey: key.key, username: key.key, expiresAt }));
  return `${payload}.${sign(payload)}`;
}

function readSession(req: any) {
  if (!secret()) return null;
  const authorization = req.headers?.authorization;
  const cookie = req.headers?.cookie ?? "";
  const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : String(cookie).split(";").map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  const a = Buffer.from(expected), b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return (session.role === "admin" || session.role === "user") && session.expiresAt > Date.now() ? session : null;
  } catch { return null; }
}

function readAdminSession(req: any) {
  const session = readSession(req);
  return session?.role === "admin" ? session : null;
}

async function deleteExpiredLicenseRecords(keys: LicenseRecord[], now = Math.floor(Date.now() / 1000)) {
  const expired = keys.filter(key => isExpiredKey(key, now));
  if (expired.length) {
    const { deleteLicensesByIds } = await getLicenseApi();
    await deleteLicensesByIds(expired.map(key => key.id ?? key.key));
  }
  return expired.length;
}

function numericId(value: LicenseRecord) {
  const raw = value.id ?? value.key; let hash = 0;
  for (const char of raw) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return Math.max(1, hash);
}
function asLicense(key: LicenseRecord) {
  const expiresAtSeconds = keyExpirySeconds(key);
  const expires = expiresAtSeconds ? new Date(expiresAtSeconds * 1000) : null;
  const duration = durationFromStoredExpiry(key.type ?? "daily", key.expire ?? 0);
  return {
    id: numericId(key),
    userId: numericId({ ...key, key: `${key.key}:user` }),
    username: key.username ?? key.key,
    accessKey: key.key,
    planId: key.type ?? "custom",
    durationValue: duration.value,
    durationUnit: duration.unit,
    expiresAt: expires,
    status: key.status ?? (isExpiredKey(key) ? "revoked" : "active"),
    deviceId: key.device || null,
    used: Boolean(key.used || key.device || key.activatedAt),
    lastLoginAt: key.activatedAt ? new Date(key.activatedAt * 1000) : null,
    createdAt: new Date(key.createdAt * 1000),
    updatedAt: new Date(),
  };
}
function bodyInput(input: any) {
  if (input && typeof input === "object" && input["0"] !== undefined) {
    return input["0"]?.json ?? input["0"] ?? {};
  }
  return input?.json ?? input ?? {};
}
function durationDays(value: number, unit: string) { return durationInDays(value, unit as (typeof DURATION_UNITS)[number]); }
function addDuration(start: Date, value: number, unit: string) { const d = new Date(start); if (unit === "hours") d.setTime(d.getTime() + value * 60 * 60 * 1000); else if (unit === "days") d.setDate(d.getDate() + value); else if (unit === "weeks") d.setDate(d.getDate() + value * 7); else if (unit === "months") d.setMonth(d.getMonth() + value); else d.setFullYear(d.getFullYear() + value); return Math.floor(d.getTime() / 1000); }
function activationExpirySeconds(type: string, expire: number, activatedAt: number) {
  if (type === "perm") return 0;
  const secondsPerUnit = type === "hourly" ? 60 * 60 : 24 * 60 * 60;
  return activatedAt + Math.max(1, Number(expire) || 1) * secondsPerUnit;
}
function keyExpirySeconds(key: LicenseRecord) {
  if (key.type === "perm") return 0;
  const savedExpiry = Number(key.expiresAt ?? 0);
  if (savedExpiry > 0) return savedExpiry;
  const activatedAt = Number(key.activatedAt ?? 0) || ((key.used || key.device) ? Number(key.createdAt ?? 0) : 0);
  if (!activatedAt) return 0;
  return activationExpirySeconds(key.type ?? "daily", Number(key.expire ?? 1), activatedAt);
}
function isExpiredKey(key: LicenseRecord, now = Math.floor(Date.now() / 1000)) {
  const expiresAt = keyExpirySeconds(key);
  return expiresAt > 0 && expiresAt <= now;
}
async function notifyInvalidAdminLogin(req: any) {
  const webhook = process.env.DISCORD_ADMIN_LOGIN_WEBHOOK?.trim();
  if (!webhook) return;

  let url: URL;
  try {
    url = new URL(webhook);
    if (url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname) || !url.pathname.startsWith("/api/webhooks/")) return;
  } catch {
    return;
  }

  const forwarded = req.headers?.["x-forwarded-for"] ?? req.headers?.["x-real-ip"] ?? "";
  const ip = String(forwarded).split(",")[0].trim().slice(0, 64) || "indisponível";
  const userAgent = String(req.headers?.["user-agent"] ?? "indisponível").replace(/[\r\n]/g, " ").slice(0, 180);
  const timestamp = new Date().toISOString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);

  try {
    await fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "Tentativa de login administrativo inválida",
          color: 0x777777,
          fields: [
            { name: "Horário (UTC)", value: timestamp, inline: true },
            { name: "IP de origem", value: ip, inline: true },
            { name: "Navegador", value: userAgent },
          ],
          timestamp,
        }],
        allowed_mentions: { parse: [] },
      }),
      signal: controller.signal,
    });
  } catch {
    // A indisponibilidade do webhook nunca deve impedir a resposta de login.
  } finally {
    clearTimeout(timeout);
  }
}
function buildSensitivity(seed: string, device = "") {
  const digest = createHash("sha256").update(seed).digest();
  const n = (index: number) => digest[index] ?? 0;
  const normalized = device.toLowerCase();
  const isOther = normalized.includes("outros");
  const isIos = normalized.includes("iphone") || normalized.includes("iph");
  const isHighEnd = /s24|rog|poco x6|iphone 15|iphone 14|edge 40/.test(normalized);
  const base = isOther ? (isIos ? 134 : 126) : isHighEnd ? 142 : isIos ? 132 : 118;
  const spread = isOther ? 45 : 34;
  const value = (index: number, offset: number) => Math.min(200, Math.max(1, base - offset + (n(index) % spread)));
  return { general: value(0, 0), redDot: value(1, 7), scope2x: value(2, 15), scope4x: value(3, 25), awm: value(4, 37) };
}
function currentUserKey(session: any, raw: LicenseRecord[]) { return raw.find((item) => item.key === session?.accessKey); }

function respond(res: any, status: number, value: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  // httpBatchLink sends even a single mutation as a batch request. tRPC expects
  // an array response whenever ?batch=1 is present.
  res.end(JSON.stringify(res.__trpcBatch ? [value] : value));
}
function ok(res: any, value: unknown) { return respond(res, 200, { result: { data: superjson.serialize(value) } }); }
function fail(res: any, status: number, message: string) { return respond(res, status, { error: { json: { message } } }); }

export default async function trpc(req: any, res: any) {
  try {
    const url = new URL(req.url ?? "/api/trpc", `https://${req.headers?.host ?? "localhost"}`);
    res.__trpcBatch = url.searchParams.get("batch") === "1";
    const path = decodeURIComponent(url.searchParams.get("path") ?? url.pathname.replace(/^\/api\/trpc\/?/, ""));
    let input: any = req.body ?? {};
    if (typeof input === "string") input = JSON.parse(input);
    const data = bodyInput(input);

    if (path === "auth.adminLogin") {
      if (!secret()) return fail(res, 503, "RBXIS_SESSION_SECRET não configurado");
      if (!adminKey()) return fail(res, 503, "RBXIS_ADMIN_KEY não configurado");
      if (String(data.adminKey ?? "").trim() !== adminKey()) {
        await notifyInvalidAdminLogin(req);
        return fail(res, 401, "Chave administrativa inválida");
      }
      const sessionToken = tokenForAdmin();
      res.setHeader("Set-Cookie", `rbxis_session_v3=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      return ok(res, { success: true, username: "CLEADMIN00", sessionToken });
    }
    if (path === "auth.login") {
      if (!secret()) return fail(res, 503, "RBXIS_SESSION_SECRET não configurado");
      const accessKey = String(data.accessKey ?? "").trim();
      const deviceId = String(data.deviceId ?? "").trim().slice(0, 160);
      if (!accessKey || deviceId.length < 8) return fail(res, 400, "Informe uma key válida e permita a identificação do dispositivo");
      const now = Math.floor(Date.now() / 1000);
      const { listLicenses, updateLicenseById } = await getLicenseApi();
      const keys = await listLicenses();
      const key = keys.find((item) => item.key === accessKey);
      await deleteExpiredLicenseRecords(keys, now);
      if (!key) return fail(res, 401, "Key inválida");
      if (key.status === "blocked") return fail(res, 403, "Esta key foi bloqueada pelo administrador");
      if (key.status === "revoked") return fail(res, 403, "Esta key foi revogada");
      if (isExpiredKey(key, now)) return fail(res, 403, "Esta key expirou");
      if (key.device && key.device !== deviceId) return fail(res, 403, "Esta key já está vinculada a outro dispositivo");
      const activatedNow = !key.activatedAt;
      const activatedAt = key.activatedAt || now;
      const activationExpiresAt = key.expiresAt || activationExpirySeconds(key.type ?? "daily", Number(key.expire || 1), activatedAt);
      const updated = await updateLicenseById(key.id ?? key.key, { device: deviceId, used: true, activatedAt, expiresAt: activationExpiresAt, onlineAt: now });
      const sessionToken = tokenForUser(updated);
      res.setHeader("Set-Cookie", `rbxis_session_v3=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      return ok(res, { success: true, username: updated.key, expiresAt: updated.expiresAt ? new Date(updated.expiresAt * 1000) : null, sessionToken, activatedNow });
    }
    if (path === "auth.me") {
      const session = readSession(req);
      if (!session) return ok(res, null);
      if (session.role === "admin") return ok(res, { role: "admin", username: "CLEADMIN00", name: "CLEADMIN00", email: null });
      const { listLicenses } = await getLicenseApi();
      const keys = await listLicenses();
      await deleteExpiredLicenseRecords(keys);
      const key = keys.find((item) => item.key === session.accessKey);
      if (!key || key.status === "revoked" || key.status === "blocked" || isExpiredKey(key)) return ok(res, null);
      const expiresAt = keyExpirySeconds(key);
      return ok(res, { role: "user", username: key.key, name: key.key, email: null, planId: key.type ?? "daily", expiresAt: expiresAt ? new Date(expiresAt * 1000) : new Date("2099-12-31T23:59:59Z"), deviceId: key.device || null });
    }
    if (path === "auth.logout") { res.setHeader("Set-Cookie", "rbxis_session_v3=; Path=/; HttpOnly; Max-Age=0"); return ok(res, { success: true }); }
    if (path === "generator.generate" || path === "generator.history" || path === "generator.favorites" || path === "generator.toggleFavorite") {
      const session = readSession(req);
      if (!session || session.role !== "user") return fail(res, 403, "O gerador é exclusivo para usuários");
      const { listLicenses, updateLicenseById } = await getLicenseApi();
      const keys = await listLicenses();
      await deleteExpiredLicenseRecords(keys);
      const userKey = currentUserKey(session, keys);
      if (!userKey || userKey.status === "revoked" || userKey.status === "blocked" || isExpiredKey(userKey)) return fail(res, 403, "A licença não está ativa");
      const history = Array.isArray(userKey.history) ? userKey.history : [];
      if (path === "generator.history" || path === "generator.favorites") return ok(res, history.filter((item) => path === "generator.history" || item.favorite));
      if (path === "generator.toggleFavorite") {
        const id = Number(data.historyId); const next = history.map((item) => item.id === id ? { ...item, favorite: !item.favorite } : item);
        await updateLicenseById(userKey.id ?? userKey.key, { history: next });
        return ok(res, { success: true });
      }
      const values = buildSensitivity(`${userKey.key}:${data.operatingSystem}:${data.device}:${data.performance}`, String(data.device ?? ""));
      const record = { id: Date.now(), operatingSystem: data.operatingSystem, device: data.device, performance: data.performance, ...values, favorite: false, createdAt: new Date().toISOString() };
      await updateLicenseById(userKey.id ?? userKey.key, { history: [record, ...history].slice(0, 100), onlineAt: Math.floor(Date.now() / 1000) });
      return ok(res, { values, historyId: record.id });
    }
    if (!readAdminSession(req)) return fail(res, 401, "Sessão administrativa inválida");

    const { createLicense: createPurpouLicense, deleteLicenseById, deleteLicensesByIds, listLicenses, updateLicenseById } = await getLicenseApi();
    const raw = await listLicenses();
    await deleteExpiredLicenseRecords(raw);
    const availableKeys = raw.filter((key) => !isExpiredKey(key));
    if (path === "admin.licenses") return ok(res, availableKeys.map(asLicense));
    if (path === "admin.stats") {
      const licenses = availableKeys.map(asLicense); const active = licenses.filter((x) => x.status === "active");
      return ok(res, { totalLicenses: licenses.length, activeLicenses: active.length, revokedLicenses: licenses.filter((x) => x.status === "revoked").length, blockedLicenses: licenses.filter((x) => x.status === "blocked").length, boundDevices: licenses.filter((x) => Boolean(x.deviceId)).length });
    }
    if (path === "admin.resetAll") {
      if (data.confirm !== true) return fail(res, 400, "Confirme o reset total antes de excluir as keys");
      await deleteLicensesByIds(availableKeys.map(key => key.id ?? key.key));
      return ok(res, { success: true, count: availableKeys.length });
    }
    const match = (id: number) => availableKeys.find((value) => numericId(value) === id);
    if (path === "admin.createLicense") {
      const username = String(data.username ?? "").trim();
      const planId = String(data.planId ?? "");
      const durationValue = Number(data.durationValue);
      const durationUnit = String(data.durationUnit ?? "");
      if (username.length < 2 || username.length > 60) return fail(res, 400, "Informe um usuário entre 2 e 60 caracteres");
      if (!VALID_PLAN_IDS.has(planId)) return fail(res, 400, "Plano inválido");
      if (!Number.isInteger(durationValue) || durationValue < 1 || durationValue > 3650) return fail(res, 400, "Duração inválida");
      if (!VALID_DURATION_UNITS.has(durationUnit)) return fail(res, 400, "Unidade de duração inválida");
      if (planId === "hourly" && (durationValue !== 1 || durationUnit !== "hours")) return fail(res, 400, "O plano de 1 hora precisa ter duração fixa de 1 hora");
      if (planId === "monthly" && (durationValue !== 1 || durationUnit !== "months")) return fail(res, 400, "O plano mensal precisa ter duração fixa de 1 mês (30 dias)");
      if (planId !== "hourly" && durationUnit === "hours") return fail(res, 400, "A unidade horas é reservada ao plano de 1 hora");
      const now = Math.floor(Date.now() / 1000);
      const type = planId;
      const expire = storedExpiryForPlan(type, durationValue, durationUnit as (typeof DURATION_UNITS)[number]);
      const created = await createPurpouLicense({ username, type, expire, now });
      return ok(res, asLicense(created));
    }
    const id = Number(data.id); const current = match(id);
    if (!current) return fail(res, 404, "Licença não encontrada");
    if (path === "admin.deleteLicense") { await deleteLicenseById(current.id ?? current.key); return ok(res, { success: true }); }
    const patch: any = {};
    if (path === "admin.revokeLicense") patch.status = "revoked";
    else if (path === "admin.blockLicense") patch.status = "blocked";
    else if (path === "admin.resetDevice") { patch.device = ""; patch.activatedAt = 0; patch.used = false; patch.expiresAt = 0; }
    else if (path === "admin.extendLicense") { const currentExpiry = Number(current.expiresAt ?? 0); const base = currentExpiry > Math.floor(Date.now() / 1000) ? new Date(currentExpiry * 1000) : new Date(); patch.expiresAt = addDuration(base, Number(data.durationValue), String(data.durationUnit)); }
    else if (path === "admin.updateLicense") {
      if (data.status) patch.status = data.status;
      if (data.planId) {
        const nextType = String(data.planId);
        if (!VALID_PLAN_IDS.has(nextType)) return fail(res, 400, "Plano inválido");
        patch.type = nextType;
        if (nextType === "hourly" && current.type !== "hourly") { patch.expire = 1; patch.expiresAt = current.activatedAt ? activationExpirySeconds("hourly", 1, current.activatedAt) : 0; }
        if (nextType === "monthly" && current.type !== "monthly") { patch.expire = 30; patch.expiresAt = current.activatedAt ? Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 : 0; }
        if (nextType === "perm" && current.type !== "perm") { patch.expire = 0; patch.expiresAt = 0; }
      }
      if (data.durationValue !== undefined || data.durationUnit !== undefined) {
        const value = Number(data.durationValue);
        const unit = String(data.durationUnit ?? "");
        const nextType = String(data.planId ?? current.type ?? "daily");
        if (!Number.isInteger(value) || value < 1 || value > 3650 || !VALID_DURATION_UNITS.has(unit)) return fail(res, 400, "Duração inválida");
        if ((nextType === "hourly" && (value !== 1 || unit !== "hours")) || (nextType === "monthly" && (value !== 1 || unit !== "months"))) return fail(res, 400, "A duração não corresponde ao plano selecionado");
        if (nextType !== "hourly" && unit === "hours") return fail(res, 400, "A unidade horas é reservada ao plano de 1 hora");
        patch.expire = storedExpiryForPlan(nextType, value, unit as (typeof DURATION_UNITS)[number]);
        patch.expiresAt = addDuration(new Date(), value, unit);
      }
    }
    else return fail(res, 404, `Procedure not found: ${path}`);
    return ok(res, asLicense(await updateLicenseById(current.id ?? current.key, patch)));
  } catch (error: unknown) {
    if (error && typeof error === "object" && "httpStatus" in error && "message" in error) {
      const typed = error as { httpStatus: number; message: string };
      return fail(res, typed.httpStatus, typed.message);
    }
    return fail(res, 500, "Internal server error");
  }
}

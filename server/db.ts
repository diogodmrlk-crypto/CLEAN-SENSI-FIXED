import { InsertSensitivityHistory, InsertUser, ProductLicense } from "../drizzle/schema";
import {
  createLicense,
  deleteLicenseById,
  deleteLicensesByIds,
  findLicenseByKey,
  licenseRecordToProductLicense,
  listLicenses,
  updateLicenseById,
} from "./licenses-api";
import { activationExpirySeconds, storedExpiryForPlan, DURATION_UNITS } from "../shared/rbxis";

type DurationUnit = (typeof DURATION_UNITS)[number];

type HistoryRecord = {
  id: number;
  userId: number;
  licenseId: number;
  operatingSystem: "android" | "ios";
  device: string;
  performance: "low" | "medium" | "high";
  general: number;
  redDot: number;
  scope2x: number;
  scope4x: number;
  awm: number;
  favorite: boolean;
  createdAt: string;
};

function apiType(planId: string) {
  if (planId === "hour" || planId === "hourly") return "hourly";
  if (planId === "week" || planId === "weekly") return "weekly";
  if (planId === "month" || planId === "monthly") return "monthly";
  if (planId === "year" || planId === "yearly") return "yearly";
  return planId;
}

export async function getDb() { return null; }
export async function upsertUser(_user: InsertUser): Promise<void> { return; }
export async function getUserByOpenId(_openId: string) { return undefined; }

export async function createProductLicense(input: { username: string; planId: string; durationValue: number; durationUnit: DurationUnit; expiresAt: Date }) {
  const type = apiType(input.planId);
  const record = await createLicense({
    username: input.username,
    type,
    expire: storedExpiryForPlan(type, input.durationValue, input.durationUnit),
    now: Math.floor(Date.now() / 1000),
  });
  return licenseRecordToProductLicense(record);
}

export async function getLicenseByCredentials(username: string, accessKey: string) {
  const record = await findLicenseByKey(accessKey);
  if (!record) return undefined;
  const license = licenseRecordToProductLicense(record);
  return { license, user: { id: license.userId, username } as any };
}

export async function getActiveLicenseSession(userId: number, licenseId: number) {
  const records = await listLicenses();
  const record = records.find(item => {
    const license = licenseRecordToProductLicense(item);
    return license.id === licenseId && license.userId === userId;
  });
  if (!record) return undefined;
  const license = licenseRecordToProductLicense(record);
  if (license.status !== "active" || license.expiresAt.getTime() <= Date.now()) return undefined;
  return { license, user: { id: license.userId } as any };
}

export async function markLicenseLoggedIn(id: number, deviceId: string): Promise<Date | undefined> {
  const record = (await listLicenses()).find(item => licenseRecordToProductLicense(item).id === id);
  if (!record?.id) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const activatedAt = record.activatedAt || now;
  const expiresAt = record.expiresAt || activationExpirySeconds(record.type, record.expire, activatedAt);
  await updateLicenseById(record.id, { device: deviceId, used: true, activatedAt, expiresAt, onlineAt: now });
  return expiresAt ? new Date(expiresAt * 1000) : undefined;
}

export async function listProductLicenses() {
  return (await listLicenses()).map(licenseRecordToProductLicense).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function getProductLicense(id: number) {
  const record = (await listLicenses()).find(item => licenseRecordToProductLicense(item).id === id);
  return record ? licenseRecordToProductLicense(record) : undefined;
}

export async function updateProductLicense(id: number, values: Partial<Pick<ProductLicense, "status" | "planId" | "durationValue" | "expiresAt" | "deviceId" | "lastLoginAt">> & { durationUnit?: DurationUnit }) {
  const record = (await listLicenses()).find(item => licenseRecordToProductLicense(item).id === id);
  if (!record?.id) throw new Error("Licença não encontrada");
  const patch: Record<string, unknown> = {};
  if (values.status) patch.status = values.status;
  if (values.deviceId !== undefined) { patch.device = values.deviceId ?? ""; if (values.deviceId === null) patch.used = false; }
  if (values.lastLoginAt) patch.activatedAt = Math.floor(new Date(values.lastLoginAt).getTime() / 1000);
  if (values.expiresAt) patch.expiresAt = Math.floor(new Date(values.expiresAt).getTime() / 1000);
  if (values.planId) {
    const nextType = apiType(values.planId);
    patch.type = nextType;
    if (nextType === "hourly" && record.type !== "hourly") {
      patch.expire = 1;
      patch.expiresAt = record.activatedAt ? activationExpirySeconds("hourly", 1, record.activatedAt) : 0;
    } else if (nextType === "monthly" && record.type !== "monthly") {
      patch.expire = 30;
      patch.expiresAt = record.activatedAt ? Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 : 0;
    } else if (nextType === "perm" && record.type !== "perm") {
      patch.expire = 0;
      patch.expiresAt = 0;
    }
  }
  if (values.durationValue) {
    const planId = apiType(values.planId ?? record.type);
    patch.expire = values.durationUnit ? storedExpiryForPlan(planId, values.durationValue, values.durationUnit) : values.durationValue;
  }
  return licenseRecordToProductLicense(await updateLicenseById(record.id, patch));
}

export async function deleteProductLicense(id: number) {
  const record = (await listLicenses()).find(item => licenseRecordToProductLicense(item).id === id);
  if (!record?.id) throw new Error("Licença não encontrada");
  return deleteLicenseById(record.id);
}

export async function deleteAllProductLicenses() {
  const records = await listLicenses();
  await deleteLicensesByIds(records.map(record => record.id ?? record.key));
  return { success: true as const, count: records.length };
}

async function keyForUser(userId: number) {
  return (await listLicenses()).find(item => licenseRecordToProductLicense(item).userId === userId);
}

export async function listHistoryForUser(userId: number, favoritesOnly = false) {
  const record = await keyForUser(userId);
  const history = Array.isArray(record?.history) ? record.history as HistoryRecord[] : [];
  return history.filter(item => !favoritesOnly || Boolean(item.favorite)).sort((a, b) => new Date(String(b.createdAt)).getTime() - new Date(String(a.createdAt)).getTime());
}

export async function createHistory(values: InsertSensitivityHistory) {
  const record = await keyForUser(Number(values.userId));
  if (!record?.id) throw new Error("Licença não encontrada");
  const history = Array.isArray(record.history) ? record.history as HistoryRecord[] : [];
  const item: HistoryRecord = { ...values, id: Date.now(), favorite: Boolean(values.favorite), createdAt: new Date().toISOString() } as HistoryRecord;
  await updateLicenseById(record.id, { history: [item, ...history].slice(0, 100) });
  return item;
}

export async function toggleHistoryFavorite(userId: number, historyId: number) {
  const record = await keyForUser(userId);
  if (!record?.id) return undefined;
  const history = Array.isArray(record.history) ? record.history as HistoryRecord[] : [];
  const updated = history.map(item => item.id === historyId ? { ...item, favorite: !Boolean(item.favorite) } : item);
  await updateLicenseById(record.id, { history: updated });
  return updated.find(item => item.id === historyId);
}

export async function getAdminStats() {
  const licenses = await listProductLicenses();
  return { total: licenses.length, active: licenses.filter(item => item.status === "active").length, revoked: licenses.filter(item => item.status === "revoked").length, blocked: licenses.filter(item => item.status === "blocked").length };
}

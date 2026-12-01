import { timingSafeEqual } from "node:crypto";
import { activationExpirySeconds } from "../shared/rbxis";
import {
  deleteLicensesByIds,
  LicenseApiError,
  listLicenses,
  MAX_TOTAL_LICENSES,
  type LicenseRecord,
} from "../server/licenses-api";

type ApiRequest = { method?: string; headers?: Record<string, string | string[] | undefined> };
type ApiResponse = {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(value: string): void;
};

function authorized(header: string | string[] | undefined, secret: string) {
  if (typeof header !== "string" || !secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(header);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function expirySeconds(row: LicenseRecord) {
  if (row.type === "perm") return 0;
  const savedExpiry = Number(row.expiresAt ?? 0);
  if (savedExpiry > 0) return savedExpiry;
  const activatedAt = Number(row.activatedAt ?? 0) || ((row.used || row.device) ? Number(row.createdAt ?? 0) : 0);
  if (!activatedAt) return 0;
  return activationExpirySeconds(row.type, Number(row.expire) || 1, activatedAt);
}

function respond(res: ApiResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(payload));
}

export default async function cleanupExpired(req: ApiRequest, res: ApiResponse) {
  if (req.method !== "GET") return respond(res, 405, { success: false, error: "Method not allowed" });
  const cronSecret = process.env.CRON_SECRET?.trim() || "";
  if (!authorized(req.headers?.authorization, cronSecret)) return respond(res, 401, { success: false, error: "Unauthorized" });

  try {
    const rows = await listLicenses();
    if (rows.length > MAX_TOTAL_LICENSES) {
      return respond(res, 413, { success: false, error: "A API excede o limite de 1.000 keys definido para este fluxo." });
    }
    const now = Math.floor(Date.now() / 1000);
    const expired = rows.filter(row => {
      const expiry = expirySeconds(row);
      return expiry > 0 && expiry <= now;
    });
    if (expired.length) {
      await deleteLicensesByIds(expired.map(row => row.id ?? row.key));
    }
    return respond(res, 200, { success: true, scanned: rows.length, deleted: expired.length });
  } catch (error) {
    if (error instanceof LicenseApiError) {
      const routeMissing = error.upstreamStatus === 404;
      const status = routeMissing ? 503 : error.httpStatus;
      const message = routeMissing
        ? "A API Discloud precisa receber o patch autenticado /api/delete-batch para limpar expiradas com segurança."
        : error.message;
      return respond(res, status, { success: false, error: message });
    }
    return respond(res, 500, { success: false, error: "Expired-key cleanup failed" });
  }
}

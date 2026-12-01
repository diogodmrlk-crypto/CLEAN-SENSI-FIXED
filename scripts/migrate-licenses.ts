import { chmod, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  importLicenses,
  listLicenses,
  MAX_LICENSES_PER_IMPORT,
  MAX_TOTAL_LICENSES,
  normalizeLicenseRecord,
  type LicenseRecord,
} from "../server/licenses-api";

// Used only as a read-only export source. Runtime application code never calls this service.
const DEFAULT_SOURCE = "https://6ac92b96fd7c536b1bda8e99.mockapi.io/licencas";
const SUPPORTED_FIELDS = new Set([
  "id", "key", "username", "used", "device", "expire", "type", "createdAt",
  "activatedAt", "expiresAt", "status", "onlineAt", "history",
]);

function parseFlags() {
  const args = new Set(process.argv.slice(2).filter(arg => arg !== "--"));
  const apply = args.has("--apply");
  const confirm = args.has("--confirm-import");
  const dryRun = args.has("--dry-run");
  const allowed = new Set(["--apply", "--confirm-import", "--dry-run"]);
  const unknown = [...args].filter(arg => !allowed.has(arg));
  if (unknown.length) throw new Error(`Argumento não reconhecido: ${unknown.join(", ")}`);
  if (apply && dryRun) throw new Error("Use --dry-run ou --apply, não ambos.");
  if (confirm && !apply) throw new Error("--confirm-import só pode ser usado junto com --apply.");
  if (apply && !confirm) throw new Error("Importação bloqueada: para gravar, use --apply --confirm-import.");
  return { apply };
}

function checkedUrl(value: string, name: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`${name} não é uma URL válida.`); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new Error(`${name} deve ser HTTPS e não pode conter credenciais, query ou fragmento.`);
  }
  return url;
}

async function readSource(url: URL) {
  const rows: unknown[] = [];
  for (let page = 1; page <= 101; page++) {
    const currentUrl = new URL(url);
    currentUrl.searchParams.set("page", String(page));
    currentUrl.searchParams.set("limit", String(MAX_LICENSES_PER_IMPORT));
    currentUrl.searchParams.set("sortBy", "createdAt");
    currentUrl.searchParams.set("order", "desc");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let response: Response;
    try {
      response = await fetch(currentUrl, { cache: "no-store", signal: controller.signal, redirect: "error" });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error(`A origem respondeu HTTP ${response.status} durante a exportação; nenhum dado de destino foi alterado.`);
    const pageRows: unknown = await response.json();
    if (!Array.isArray(pageRows)) throw new Error("A origem não retornou uma lista JSON; nenhum dado de destino foi alterado.");
    if (pageRows.length === 0) break;
    rows.push(...pageRows);
    if (rows.length > MAX_TOTAL_LICENSES) {
      throw new Error("A origem excede o limite permitido de 1.000 keys; a migração foi interrompida antes de qualquer escrita.");
    }
    if (pageRows.length < MAX_LICENSES_PER_IMPORT) break;
    if (page === 101) throw new Error("A paginação da origem excedeu o limite de segurança; revise a exportação antes de importar.");
  }
  return rows;
}

async function writePrivateBackup(sourceUrl: URL, rows: unknown[]) {
  const backupDir = path.join(os.homedir(), ".clean-sensi-backups");
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await chmod(backupDir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `licenses-${stamp}-${randomUUID()}.json`);
  const payload = JSON.stringify({ exportedAt: new Date().toISOString(), source: sourceUrl.origin + sourceUrl.pathname, count: rows.length, records: rows }, null, 2);
  await writeFile(backupPath, `${payload}\n`, { flag: "wx", mode: 0o600 });
  await chmod(backupPath, 0o600);
  return backupPath;
}

function validateSourceRows(rows: unknown[]): LicenseRecord[] {
  const records: LicenseRecord[] = [];
  const sourceKeys = new Set<string>();
  const sourceIds = new Map<string, string>();
  rows.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Registro ${index + 1} da origem não é um objeto; nenhum dado de destino foi alterado.`);
    }
    const object = raw as Record<string, unknown>;
    const unknown = Object.keys(object).filter(field => !SUPPORTED_FIELDS.has(field));
    if (unknown.length) {
      throw new Error(`Registro ${index + 1} contém campos sem mapeamento para a API Purpou (${unknown.join(", ")}); nenhum dado de destino foi alterado.`);
    }
    const record = normalizeLicenseRecord(object);
    if (sourceKeys.has(record.key)) throw new Error(`A origem contém key duplicada no registro ${index + 1}; nenhum dado de destino foi alterado.`);
    sourceKeys.add(record.key);
    if (record.id) {
      const priorKey = sourceIds.get(record.id);
      if (priorKey && priorKey !== record.key) throw new Error(`A origem reutiliza o ID ${record.id} em keys diferentes; nenhum dado de destino foi alterado.`);
      sourceIds.set(record.id, record.key);
    }
    records.push(record);
  });
  return records;
}

function sameLicenseExceptId(a: LicenseRecord, b: LicenseRecord) {
  const { id: _aId, ...aValues } = a;
  const { id: _bId, ...bValues } = b;
  return JSON.stringify(aValues) === JSON.stringify(bValues);
}

async function run() {
  const { apply } = parseFlags();
  const source = checkedUrl(DEFAULT_SOURCE, "Origem");
  const rawRows = await readSource(source);
  // Keep the complete source response privately before validation or any destination write.
  const backupPath = await writePrivateBackup(source, rawRows);
  const records = validateSourceRows(rawRows);
  const current = await listLicenses();
  if (current.length > MAX_TOTAL_LICENSES) throw new Error("O destino já excede 1.000 keys; nenhuma gravação foi feita.");

  const targetByKey = new Map(current.map(row => [row.key, row]));
  const targetById = new Map(current.filter(row => row.id).map(row => [row.id!, row]));
  const toImport: LicenseRecord[] = [];
  let identicalExisting = 0;
  for (const record of records) {
    const existingByKey = targetByKey.get(record.key);
    if (existingByKey) {
      if (!sameLicenseExceptId(record, existingByKey)) {
        throw new Error(`Conflito: a key ${record.key} já existe no destino com outros dados. Nenhuma gravação foi feita.`);
      }
      identicalExisting++;
      continue;
    }
    const existingById = record.id ? targetById.get(record.id) : undefined;
    if (existingById) {
      throw new Error(`Conflito: o ID ${record.id} já pertence a outra key no destino. Nenhuma gravação foi feita.`);
    }
    toImport.push(record);
  }
  if (current.length + toImport.length > MAX_TOTAL_LICENSES) {
    throw new Error(`A migração ultrapassaria o limite de ${MAX_TOTAL_LICENSES} keys (destino ${current.length}, novas ${toImport.length}); nenhuma gravação foi feita.`);
  }

  console.log(`Backup privado completo: ${backupPath}`);
  console.log(`Origem exportada: ${records.length} registros; destino atual: ${current.length}; iguais já existentes: ${identicalExisting}; novas para importar: ${toImport.length}.`);
  if (!apply) {
    console.log("DRY-RUN: nenhum registro do destino foi alterado. Para autorizar a importação, execute conscientemente com --apply --confirm-import.");
    return;
  }

  // Recheck immediately before the first write to reduce the chance of racing another admin.
  const latest = await listLicenses();
  const latestByKey = new Map(latest.map(row => [row.key, row]));
  for (const record of toImport) {
    if (latestByKey.has(record.key) || (record.id && latest.some(row => row.id === record.id))) {
      throw new Error("O destino mudou desde a pré-validação. Nenhuma importação foi iniciada; revise o estado e gere um novo backup.");
    }
  }
  if (latest.length + toImport.length > MAX_TOTAL_LICENSES) {
    throw new Error("A capacidade do destino mudou desde a pré-validação. Nenhuma importação foi iniciada.");
  }

  let imported = 0;
  for (let offset = 0; offset < toImport.length; offset += MAX_LICENSES_PER_IMPORT) {
    const batch = toImport.slice(offset, offset + MAX_LICENSES_PER_IMPORT);
    await importLicenses(batch);
    imported += batch.length;
    console.log(`Importado lote ${Math.ceil((offset + 1) / MAX_LICENSES_PER_IMPORT)}: ${imported}/${toImport.length}.`);
  }
  console.log(`Migração confirmada pela API: ${imported} novas licenças importadas; ${identicalExisting} já estavam idênticas. O backup de origem foi mantido.`);
}

run().catch(error => {
  const message = error instanceof Error ? error.message : "Falha inesperada na migração.";
  console.error(`Migração interrompida: ${message}`);
  process.exitCode = 1;
});

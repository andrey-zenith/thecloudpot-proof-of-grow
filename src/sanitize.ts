/**
 * Sanitização: whitelist explícita, sem arredondar, sem preencher ausentes com zero.
 *
 * Fronteira do commitment (pog.snapshot.v1): SOMENTE os campos abaixo entram no hash.
 * Tudo o mais no export (Commands, LightSchedules, WateringSchedules, estados ON/OFF,
 * lastAutoOn/lastAutoOff, pumpTimeout_seconds, credenciais, identificadores brutos)
 * fica de fora e NÃO é protegido pela prova.
 */
import { createHmac } from "node:crypto";

/** Esquema gerado hoje. O v1 continua aceito na verificação (provas antigas, até 2026-11). */
export const SCHEMA_VERSION = "pog.snapshot.v2" as const;
export const SCHEMA_V1 = "pog.snapshot.v1" as const;
export const SCHEMA_VERSIONS = [SCHEMA_V1, SCHEMA_VERSION] as const;
export type SchemaVersion = (typeof SCHEMA_VERSIONS)[number];
export const SANITIZER_VERSION = "pog.sanitizer.2.0.0" as const;
export const SOURCE = "thecloudpot.rtdb" as const;
export const DEVICE_ID_RULE = "pog.device.v1" as const;
export const PLANT_COUNT = 6;

/**
 * Leitura de uma planta. No v2, null = o firmware marcou o sensor com defeito
 * (HumiditySensorOk false / Humidity -1; Temperature -127 = sonda desconectada).
 * Um valor de defeito nunca entra no hash como se fosse leitura real.
 */
export interface PlantReading {
  id: string; // plant-01 .. plant-06
  soilMoisture: number | null; // valor bruto do sensor; unidade não declarada no export
  temperatureC: number | null;
}

/** Leitura bruta que o firmware usa para "umidade indisponível". */
export const SOIL_FAULT_VALUE = -1;
/** Leitura que o DS18B20 devolve com a sonda solta/desconectada. */
export const TEMPERATURE_FAULT_VALUE = -127;

export interface Snapshot {
  schemaVersion: SchemaVersion;
  source: typeof SOURCE;
  devicePseudonym: string;
  firmwareVersion: string;
  reportedTimestampRaw: string;
  reportIntervalMin: number;
  soilMoistureUnit: "unspecified";
  plants: PlantReading[];
}
/** Nome antigo mantido para os imports existentes. */
export type SnapshotV1 = Snapshot;

export interface PrivateDeviceContext {
  /** Identificador bruto (ex.: MAC). Nunca sai do backend. */
  deviceId: string;
  /** Segredo HMAC do backend (>= 32 bytes). */
  pseudonymSecret: Uint8Array;
}

/**
 * Caminhos do export (relativos à raiz do conteúdo do dispositivo), conferidos no export real.
 * Campos com lista aceitam candidatos; exatamente um precisa existir (senão: ambíguo).
 */
export const FIELD_PATHS = {
  plantRoot: "RealTimeControl/Status",
  plantKey: (n: number) => `Weed${n}`,
  soilMoisture: "Humidity",
  soilSensorOk: "HumiditySensorOk", // firmware >= 1.0.21; ausente em firmwares antigos
  temperature: "Temperature",
  firmwareVersion: ["Version"], // confirmado no export real: raiz do conteúdo do dispositivo
  reportedTimestamp: ["RealTimeControl/Status/timestamp"],
  reportInterval: ["RealTimeControl/Configs/reportInterval_min"],
} as const;

export const EXCLUDED_FIELDS_DOC = [
  "RealTimeControl/Commands (comandos de controle)",
  "RealTimeControl/LightSchedules e WateringSchedules (agendamentos)",
  "Estados ON/OFF e lastAutoOn/lastAutoOff (operacionais; magnitude de tempo diferente)",
  "RealTimeControl/Configs/pumpTimeout_seconds (configuração operacional)",
  "Weed*/HumidityRaw (leitura ADC bruta; só HumiditySensorOk é usado, para marcar defeito)",
  "Identificador bruto do dispositivo (substituído por devicePseudonym via HMAC)",
  "Qualquer outro campo não listado na whitelist",
];

export class SanitizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SanitizeError";
  }
}

/** Regra versionada pog.device.v1: trim, minúsculas, remove separadores ':', '-', '_', '.', espaços. */
export function normalizeDeviceId(raw: string): string {
  const n = raw.trim().toLowerCase().replace(/[:\-_.\s]/g, "");
  if (!/^[a-z0-9]+$/.test(n)) throw new SanitizeError("Identificador de dispositivo vazio ou com caracteres inválidos");
  return n;
}

/**
 * Só controladores reais são ancorados: o ID normalizado precisa ser um MAC (12 dígitos hex).
 * Ex.: "EXAMPLE_MAC_ADDRESS_001" (estufa simulada pelo servidor) é ignorada.
 */
export function isHardwareDeviceId(raw: string): boolean {
  try {
    return /^[0-9a-f]{12}$/.test(normalizeDeviceId(raw));
  } catch {
    return false;
  }
}

export function devicePseudonym(ctx: PrivateDeviceContext): string {
  if (ctx.pseudonymSecret.length < 32) throw new SanitizeError("pseudonymSecret precisa ter pelo menos 32 bytes");
  return createHmac("sha256", ctx.pseudonymSecret)
    .update(`${DEVICE_ID_RULE}|${normalizeDeviceId(ctx.deviceId)}`, "utf8")
    .digest("hex");
}

function getPath(root: unknown, path: string): { found: boolean; value: unknown } {
  let cur: unknown = root;
  for (const part of path.split("/")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, part)) {
      return { found: false, value: undefined };
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return { found: true, value: cur };
}

function pickOne(root: unknown, candidates: readonly string[], label: string): unknown {
  const hits = candidates.map((p) => ({ p, ...getPath(root, p) })).filter((h) => h.found);
  if (hits.length === 0) throw new SanitizeError(`Campo obrigatório ausente: ${label} (procurado em ${candidates.join(", ")})`);
  if (hits.length > 1) {
    throw new SanitizeError(`Campo ambíguo: ${label} aparece em ${hits.map((h) => h.p).join(" e ")}. Fixe o caminho em FIELD_PATHS.`);
  }
  return hits[0]!.value;
}

function requireFiniteNumber(v: unknown, label: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new SanitizeError(`${label} precisa ser número finito (recebido: ${JSON.stringify(v)})`);
  }
  return v;
}

function requireNonEmptyString(v: unknown, label: string): string {
  if (typeof v !== "string" || v.trim() === "") {
    throw new SanitizeError(`${label} precisa ser string não vazia (recebido: ${JSON.stringify(v)})`);
  }
  return v;
}

/** reportInterval_min: o firmware 1.0.21+ grava string de dígitos ("10"); versões antigas gravavam número. */
function parseReportInterval(v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) {
    throw new SanitizeError(`reportInterval_min precisa ser inteiro positivo, número ou string de dígitos (recebido: ${JSON.stringify(v)})`);
  }
  return n;
}

export function plantId(n: number): string {
  return `plant-${String(n).padStart(2, "0")}`;
}

/** sanitize(raw, privateDeviceContext) -> SnapshotV1 */
export function sanitize(raw: unknown, ctx: PrivateDeviceContext): SnapshotV1 {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SanitizeError("Export precisa ser um objeto JSON");
  }

  const plants: PlantReading[] = [];
  for (let n = 1; n <= PLANT_COUNT; n++) {
    const base = `${FIELD_PATHS.plantRoot}/${FIELD_PATHS.plantKey(n)}`;
    const m = getPath(raw, `${base}/${FIELD_PATHS.soilMoisture}`);
    const ok = getPath(raw, `${base}/${FIELD_PATHS.soilSensorOk}`);
    const t = getPath(raw, `${base}/${FIELD_PATHS.temperature}`);
    if (!m.found) throw new SanitizeError(`Campo obrigatório ausente: ${base}/${FIELD_PATHS.soilMoisture}`);
    if (!t.found) throw new SanitizeError(`Campo obrigatório ausente: ${base}/${FIELD_PATHS.temperature}`);
    if (ok.found && typeof ok.value !== "boolean") {
      throw new SanitizeError(`${base}/${FIELD_PATHS.soilSensorOk} precisa ser booleano (recebido: ${JSON.stringify(ok.value)})`);
    }
    const soil = requireFiniteNumber(m.value, `${base}/${FIELD_PATHS.soilMoisture}`);
    const temp = requireFiniteNumber(t.value, `${base}/${FIELD_PATHS.temperature}`);
    const soilFault = ok.value === false || soil === SOIL_FAULT_VALUE;
    plants.push({
      id: plantId(n),
      soilMoisture: soilFault ? null : soil,
      temperatureC: temp === TEMPERATURE_FAULT_VALUE ? null : temp,
    });
  }
  plants.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const firmwareVersion = requireNonEmptyString(pickOne(raw, FIELD_PATHS.firmwareVersion, "Version"), "Version");
  const ts = pickOne(raw, FIELD_PATHS.reportedTimestamp, "Status/timestamp");
  // Preservado como string bruta: a unidade ainda precisa ser confirmada no firmware.
  const reportedTimestampRaw = requireNonEmptyString(ts, "Status/timestamp");
  if (!/^\d+$/.test(reportedTimestampRaw)) throw new SanitizeError("Status/timestamp precisa conter apenas dígitos");
  const reportIntervalMin = parseReportInterval(pickOne(raw, FIELD_PATHS.reportInterval, "reportInterval_min"));

  const snapshot: Snapshot = {
    schemaVersion: SCHEMA_VERSION,
    source: SOURCE,
    devicePseudonym: devicePseudonym(ctx),
    firmwareVersion,
    reportedTimestampRaw,
    reportIntervalMin,
    soilMoistureUnit: "unspecified",
    plants,
  };
  validateSnapshot(snapshot);
  return snapshot;
}

const SNAPSHOT_KEYS = [
  "schemaVersion",
  "source",
  "devicePseudonym",
  "firmwareVersion",
  "reportedTimestampRaw",
  "reportIntervalMin",
  "soilMoistureUnit",
  "plants",
].sort();
const PLANT_KEYS = ["id", "soilMoisture", "temperatureC"].sort();

function sameKeys(obj: object, expected: string[]): boolean {
  const k = Object.keys(obj).sort();
  return k.length === expected.length && k.every((x, i) => x === expected[i]);
}

/** Valida um snapshot apresentado (ex.: no verificador). Lança SanitizeError se não for um SnapshotV1 válido. */
export function validateSnapshot(s: unknown): asserts s is Snapshot {
  if (s === null || typeof s !== "object" || Array.isArray(s)) throw new SanitizeError("Snapshot precisa ser objeto");
  if (!sameKeys(s, SNAPSHOT_KEYS)) throw new SanitizeError("Snapshot com campos diferentes do schema pog.snapshot");
  const o = s as Record<string, unknown>;
  if (!(SCHEMA_VERSIONS as readonly unknown[]).includes(o.schemaVersion)) throw new SanitizeError("schemaVersion inesperado");
  const v1 = o.schemaVersion === SCHEMA_V1;
  if (o.source !== SOURCE) throw new SanitizeError("source inesperado");
  if (typeof o.devicePseudonym !== "string" || !/^[0-9a-f]{64}$/.test(o.devicePseudonym)) {
    throw new SanitizeError("devicePseudonym inválido");
  }
  requireNonEmptyString(o.firmwareVersion, "firmwareVersion");
  if (typeof o.reportedTimestampRaw !== "string" || !/^\d+$/.test(o.reportedTimestampRaw)) {
    throw new SanitizeError("reportedTimestampRaw inválido");
  }
  if (typeof o.reportIntervalMin !== "number" || !Number.isInteger(o.reportIntervalMin) || o.reportIntervalMin <= 0) {
    throw new SanitizeError("reportIntervalMin inválido");
  }
  if (o.soilMoistureUnit !== "unspecified") throw new SanitizeError("soilMoistureUnit inesperado");
  if (!Array.isArray(o.plants) || o.plants.length !== PLANT_COUNT) throw new SanitizeError("plants precisa ter 6 entradas");
  o.plants.forEach((p: unknown, i: number) => {
    if (p === null || typeof p !== "object" || !sameKeys(p, PLANT_KEYS)) throw new SanitizeError(`plants[${i}] fora do schema`);
    const pr = p as Record<string, unknown>;
    if (pr.id !== plantId(i + 1)) throw new SanitizeError(`plants[${i}].id deveria ser ${plantId(i + 1)} (ordem fixa)`);
    for (const k of ["soilMoisture", "temperatureC"] as const) {
      if (pr[k] === null && !v1) continue; // v2: sensor com defeito
      requireFiniteNumber(pr[k], `plants[${i}].${k}`);
    }
  });
  const plantsArr = o.plants as PlantReading[];
  if (plantsArr.every((p) => p.soilMoisture === null && p.temperatureC === null)) {
    throw new SanitizeError("Nenhum sensor com leitura válida neste snapshot");
  }
}

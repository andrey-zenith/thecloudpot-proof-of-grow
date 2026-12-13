/**
 * Retenção das provas no Firestore: guarda só os últimos N dias.
 * As transações na Solana não são apagadas (são permanentes); isto só limpa a base que alimenta a página.
 * Apaga em lotes pequenos a cada ciclo do pogAnchor, para nunca estourar o tempo da Function.
 */
export const RETENTION_DAYS = 7;
export const PRUNE_BATCH = 400;

interface QueryLike {
  where(field: string, op: "<", value: string | number): QueryLike;
  limit(n: number): QueryLike;
  get(): Promise<{ docs: { ref: unknown }[] }>;
}
export interface PrunableDb {
  collection(name: string): QueryLike;
  batch(): { delete(ref: unknown): unknown; commit(): Promise<unknown> };
}

/**
 * Apaga provas cuja última atualização (updatedAt, ISO) ou leitura (reportedAt, segundos) é anterior ao corte.
 * Devolve quantos documentos apagou neste ciclo.
 */
export async function pruneOldProofs(db: PrunableDb, collection: string, nowMs: number, days = RETENTION_DAYS, max = PRUNE_BATCH): Promise<number> {
  const cutoffMs = nowMs - days * 86_400_000;
  const seen = new Set<unknown>();
  const refs: unknown[] = [];
  for (const q of [
    db.collection(collection).where("updatedAt", "<", new Date(cutoffMs).toISOString()),
    db.collection(collection).where("reportedAt", "<", Math.floor(cutoffMs / 1000)),
  ]) {
    if (refs.length >= max) break;
    const snap = await q.limit(max - refs.length).get();
    for (const d of snap.docs) if (!seen.has(d.ref)) { seen.add(d.ref); refs.push(d.ref); }
  }
  if (!refs.length) return 0;
  const batch = db.batch();
  for (const r of refs) batch.delete(r);
  await batch.commit();
  return refs.length;
}

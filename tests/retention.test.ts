import { describe, expect, it } from "vitest";
import { pruneOldProofs, type PrunableDb } from "../src/retention.js";

type Doc = { id: string; updatedAt?: string; reportedAt?: number };
function fakeDb(docs: Doc[]) {
  const live = new Map(docs.map((d) => [d.id, d]));
  const make = (filters: [keyof Doc, string | number][], lim = Infinity) => ({
    where: (f: string, _op: "<", v: string | number) => make([...filters, [f as keyof Doc, v]], lim),
    limit: (n: number) => make(filters, n),
    get: async () => ({
      docs: [...live.values()]
        .filter((d) => filters.every(([f, v]) => d[f] !== undefined && (d[f] as string | number) < v))
        .slice(0, lim)
        .map((d) => ({ ref: d.id })),
    }),
  });
  const db: PrunableDb = {
    collection: () => make([]),
    batch: () => { const del: string[] = []; return { delete: (r: unknown) => del.push(r as string), commit: async () => { del.forEach((id) => live.delete(id)); } }; },
  };
  return { db, live };
}

const NOW = Date.parse("2026-12-14T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

describe("retenção de provas (7 dias)", () => {
  it("apaga só o que tem mais de 7 dias, inclusive leituras com relógio errado (2036)", async () => {
    const { db, live } = fakeDb([
      { id: "new", updatedAt: daysAgo(1), reportedAt: Math.floor(NOW / 1000) - 86_400 },
      { id: "edge", updatedAt: daysAgo(6.9), reportedAt: Math.floor(NOW / 1000) - 6.9 * 86_400 },
      { id: "old", updatedAt: daysAgo(40), reportedAt: Math.floor(NOW / 1000) - 40 * 86_400 },
      { id: "clock2036", updatedAt: daysAgo(36), reportedAt: 2085978566 },
      { id: "snapshotOnly", reportedAt: Math.floor(NOW / 1000) - 30 * 86_400 },
    ]);
    expect(await pruneOldProofs(db, "pogProofs", NOW)).toBe(3);
    expect([...live.keys()].sort()).toEqual(["edge", "new"]);
    expect(await pruneOldProofs(db, "pogProofs", NOW)).toBe(0);
  });

  it("respeita o limite por ciclo e termina nos ciclos seguintes", async () => {
    const docs = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, updatedAt: daysAgo(20), reportedAt: 1 }));
    const { db, live } = fakeDb(docs);
    expect(await pruneOldProofs(db, "pogProofs", NOW, 7, 4)).toBe(4);
    expect(await pruneOldProofs(db, "pogProofs", NOW, 7, 4)).toBe(4);
    expect(await pruneOldProofs(db, "pogProofs", NOW, 7, 4)).toBe(2);
    expect(live.size).toBe(0);
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { decodeRecord, encodeRecord, type GameRecord, type Position } from "../src/replay.ts";

const legacy: GameRecord = {
  mode: "ai", firstSeat: 1, timeA: 500, timeB: 10000, models: ["light", "lightning"], seed: 0x12345678,
  moves: [0, 31 | (31 << 5), 1 | (9 << 5), 30 | (29 << 5), 15 | (15 << 5)],
};
const layout = [0, 29, 16 + 5, ...Array<number>(28).fill(15), 7];
const position: Position = { layout, side: 1, quiet: 49 };

test("existing v1 links still decode and encode byte-for-byte", () => {
  const code = "AbN4VjQSAD_wp917wA";
  assert.deepEqual(decodeRecord(code), legacy);
  assert.equal(encodeRecord(legacy), code);
});

test("hotseat, rule choice and edited positions round-trip independently", () => {
  for (const mode of ["human", "ai", "local"] as const) {
    for (const rules of [{}, { freeChase: false }, { freeChase: true }]) {
      for (const start of [{}, { position }, { position: { ...position, side: 0 as const, quiet: 0 } }]) {
        for (const length of [0, 1, 2, 3, 4, 5, 256]) {
          const moves = Array.from({ length }, (_, i) => (i * 101) % 1024);
          const record = { ...legacy, mode, ...rules, ...start, moves };
          assert.deepEqual(decodeRecord(encodeRecord(record)), record);
        }
      }
    }
  }
});

test("an edited start must fit the inventory and the applicable draw limit", () => {
  const replace = (square: number, piece: number) => layout.map((p, i) => i === square ? piece : p);
  for (const bad of [
    { ...position, layout: layout.slice(1) },
    { ...position, layout: layout.map(p => p === 0 || p === 21 ? 15 : p) },
    { ...position, layout: replace(3, 16) }, // extra general, face down
    { ...position, layout: replace(4, 14) }, // unspecified face-down piece
    { ...position, layout: replace(5, 30) },
    { ...position, quiet: -1 },
    { ...position, quiet: 0.5 },
    { ...position, quiet: 50 },
  ]) {
    assert.throws(() => encodeRecord({ ...legacy, freeChase: true, position: bad }));
  }
  const tcga = { ...legacy, position: { ...position, quiet: 59 } };
  assert.deepEqual(decodeRecord(encodeRecord(tcga)), tcga);
  assert.throws(() => encodeRecord({ ...legacy, position: { ...position, quiet: 60 } }));
});

test("reject corrupt headers, invalid piece IDs, truncated moves and nonzero padding", () => {
  const record = { ...legacy, mode: "local" as const, position, freeChase: true };
  const bytes = Buffer.from(encodeRecord(record), "base64url");
  for (let end = 0; end < bytes.length; end++) {
    assert.equal(decodeRecord(bytes.subarray(0, end).toString("base64url")), null);
  }
  for (const [index, value] of [
    [6, 255], [6, 15], [9, 2], [10, 50], [11, 14], [14, 16], [bytes.length - 1, 1],
  ]) {
    const bad = Buffer.from(bytes);
    bad[index] = value;
    assert.equal(decodeRecord(bad.toString("base64url")), null);
  }
  assert.equal(decodeRecord("AbN4VjQSAD_wp917wA?"), null);
  assert.equal(decodeRecord("AbN4VjQSAA"), null);
  assert.throws(() => encodeRecord({ ...legacy, moves: [1024] }));
});

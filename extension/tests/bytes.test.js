"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Bytes = require("../lib/bytes.js");

function sample(size, seed = 7) {
  const bytes = new Uint8Array(size);
  let state = seed;
  for (let index = 0; index < size; index += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

test("base64 round-trips and matches Buffer", () => {
  for (const size of [0, 1, 2, 3, 4, 100, 0x8000, 0x8001, 200001]) {
    const bytes = sample(size, size + 1);
    const encoded = Bytes.bytesToBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString("base64"));
    assert.deepEqual(Bytes.base64ToBytes(encoded), bytes);
  }
  assert.throws(() => Bytes.base64ToBytes("abc"), TypeError);
  assert.throws(() => Bytes.base64ToBytes("ab$="), TypeError);
});

test("chunked transfer reassembles exactly with checksum", () => {
  const pdf = new Uint8Array([...Buffer.from("%PDF-1.4\n"), ...sample(1300000)]);
  for (const chunkBytes of [1000, 4096, Bytes.CHUNK_BYTES]) {
    const header = Bytes.transferHeader("t1", "lesson.pdf", pdf, chunkBytes);
    const chunks = Bytes.encodeChunks(pdf, chunkBytes);
    assert.equal(chunks.length, header.count);
    const assembler = new Bytes.ChunkAssembler(header);
    chunks.forEach((chunk, index) => assembler.add("t1", index, chunk));
    assert.ok(assembler.complete);
    const output = assembler.finish();
    assert.deepEqual(output, pdf);
    assert.ok(Bytes.isPdfBytes(output));
  }
});

test("empty files still transfer as one chunk", () => {
  const empty = new Uint8Array(0);
  const header = Bytes.transferHeader("t0", "x.pdf", empty);
  assert.equal(header.count, 1);
  const assembler = new Bytes.ChunkAssembler(header);
  assembler.add("t0", 0, Bytes.encodeChunks(empty)[0]);
  assert.equal(assembler.finish().length, 0);
});

test("assembler rejects reordering, duplicates, foreign chunks, oversize, and corruption", () => {
  const bytes = sample(10000);
  const header = Bytes.transferHeader("t2", "x.pdf", bytes, 4000);
  const chunks = Bytes.encodeChunks(bytes, 4000);

  const outOfOrder = new Bytes.ChunkAssembler(header);
  assert.throws(() => outOfOrder.add("t2", 1, chunks[1]), /Expected chunk 0/);

  const duplicate = new Bytes.ChunkAssembler(header);
  duplicate.add("t2", 0, chunks[0]);
  assert.throws(() => duplicate.add("t2", 0, chunks[0]), /Expected chunk 1/);

  const foreign = new Bytes.ChunkAssembler(header);
  assert.throws(() => foreign.add("other", 0, chunks[0]), /another transfer/);

  const incomplete = new Bytes.ChunkAssembler(header);
  incomplete.add("t2", 0, chunks[0]);
  assert.throws(() => incomplete.finish(), /incomplete/);

  const lying = new Bytes.ChunkAssembler({ ...header, size: 5000, count: 3 });
  lying.add("t2", 0, chunks[0]);
  assert.throws(() => lying.add("t2", 1, chunks[1]), /larger than announced/);

  const corrupted = new Bytes.ChunkAssembler({ ...header, checksum: "00000000" });
  chunks.forEach((chunk, index) => corrupted.add("t2", index, chunk));
  assert.throws(() => corrupted.finish(), /corrupted/);

  assert.throws(
    () => new Bytes.ChunkAssembler({ transferId: "t", size: Bytes.MAX_PDF_BYTES + 1, count: 1 }),
    RangeError
  );
  assert.throws(() => new Bytes.ChunkAssembler({ transferId: "", size: 1, count: 1 }), TypeError);
});

test("PDF sniffing and checksum stability", () => {
  assert.ok(Bytes.isPdfBytes(new Uint8Array(Buffer.from("%PDF-1.7"))));
  assert.ok(!Bytes.isPdfBytes(new Uint8Array(Buffer.from("<html>"))));
  assert.ok(!Bytes.isPdfBytes(new Uint8Array(0)));
  assert.equal(Bytes.fnv1a32(new Uint8Array(0)), "811c9dc5");
  assert.equal(Bytes.fnv1a32(new Uint8Array(Buffer.from("a"))), "e40c292c");
});

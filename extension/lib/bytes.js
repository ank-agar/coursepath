/*
 * Coursepath bridge: byte, base64, and chunk helpers.
 *
 * Chrome extension messaging is JSON-serialized, so the lesson PDF travels
 * from the service worker to the provider tab as ordered base64 chunks and is
 * reassembled and checksummed in the content script.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathBytes = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CHUNK_BYTES = 512 * 1024;
  const MAX_PDF_BYTES = 64 * 1024 * 1024;
  const SLICE = 0x8000;

  function bytesToBase64(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array");
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += SLICE) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + SLICE));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
      throw new TypeError("Invalid base64 chunk");
    }
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  function chunkCount(size, chunkBytes = CHUNK_BYTES) {
    return size === 0 ? 1 : Math.ceil(size / chunkBytes);
  }

  /** Encode bytes as an ordered list of base64 strings, each from <= chunkBytes raw bytes. */
  function encodeChunks(bytes, chunkBytes = CHUNK_BYTES) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array");
    if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) throw new RangeError("Invalid chunk size");
    // Each chunk is encoded independently, so any positive size round-trips.
    const chunks = [];
    const count = chunkCount(bytes.length, chunkBytes);
    for (let index = 0; index < count; index += 1) {
      chunks.push(bytesToBase64(bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)));
    }
    return chunks;
  }

  /** 32-bit FNV-1a checksum, enough to catch a truncated or reordered transfer. */
  function fnv1a32(bytes) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < bytes.length; index += 1) {
      hash ^= bytes[index];
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  }

  function isPdfBytes(bytes) {
    return (
      bytes instanceof Uint8Array &&
      bytes.length >= 5 &&
      bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
    );
  }

  /** Describe a transfer before sending its chunks. */
  function transferHeader(transferId, name, bytes, chunkBytes = CHUNK_BYTES) {
    return {
      transferId,
      name,
      size: bytes.length,
      count: chunkCount(bytes.length, chunkBytes),
      checksum: fnv1a32(bytes),
    };
  }

  /**
   * Receives chunks in order and rebuilds the original bytes. Rejects
   * duplicates, gaps, oversize transfers, and checksum mismatches.
   */
  class ChunkAssembler {
    constructor(header, maxBytes = MAX_PDF_BYTES) {
      if (!header || typeof header.transferId !== "string" || !header.transferId) {
        throw new TypeError("Missing transfer id");
      }
      if (!Number.isInteger(header.size) || header.size < 0 || header.size > maxBytes) {
        throw new RangeError("The PDF is too large to transfer");
      }
      if (!Number.isInteger(header.count) || header.count < 1 || header.count > 100000) {
        throw new RangeError("Invalid chunk count");
      }
      this.header = header;
      this.parts = [];
      this.received = 0;
    }

    add(transferId, index, data) {
      if (transferId !== this.header.transferId) throw new Error("Chunk belongs to another transfer");
      if (index !== this.parts.length) throw new Error(`Expected chunk ${this.parts.length}, got ${index}`);
      if (this.parts.length >= this.header.count) throw new Error("Too many chunks");
      const bytes = base64ToBytes(data);
      this.received += bytes.length;
      if (this.received > this.header.size) throw new Error("Transfer is larger than announced");
      this.parts.push(bytes);
      return this.parts.length;
    }

    get complete() {
      return this.parts.length === this.header.count && this.received === this.header.size;
    }

    finish() {
      if (!this.complete) throw new Error("The PDF transfer is incomplete");
      const output = new Uint8Array(this.header.size);
      let offset = 0;
      for (const part of this.parts) {
        output.set(part, offset);
        offset += part.length;
      }
      if (this.header.checksum && fnv1a32(output) !== this.header.checksum) {
        throw new Error("The PDF transfer was corrupted");
      }
      return output;
    }
  }

  return Object.freeze({
    CHUNK_BYTES,
    MAX_PDF_BYTES,
    bytesToBase64,
    base64ToBytes,
    chunkCount,
    encodeChunks,
    fnv1a32,
    isPdfBytes,
    transferHeader,
    ChunkAssembler,
  });
});

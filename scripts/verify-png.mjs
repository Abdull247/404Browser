#!/usr/bin/env node
/**
 * PNG compatibility investigation (V1.1 task 7).
 *
 * Decodes Playwright-produced PNGs three ways:
 *   1. Raw chunk walk: signature, IHDR fields (bit depth, color type,
 *      interlacing), mandatory chunks, CRC presence.
 *   2. Node zlib: decompress the first IDAT stream (a standard, independent
 *      inflater, not Playwright's encoder).
 *   3. Chromium itself: load the file through an <img> tag in a fresh
 *      headless page and read naturalWidth/naturalHeight. A browser that
 *      refuses to decode an image reports 0.
 *
 * Usage: node scripts/verify-png.mjs <file.png> [more.png ...]
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { chromium } from "playwright";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const COLOR_TYPE_NAMES = {
  0: "grayscale",
  2: "truecolor (RGB)",
  3: "indexed",
  4: "grayscale+alpha",
  6: "truecolor+alpha (RGBA)",
};

function parseChunks(buffer) {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("missing PNG signature");
  }
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new Error(`truncated chunk header at ${offset}`);
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    if (offset + 12 + length > buffer.length) throw new Error(`truncated ${type} chunk at ${offset}`);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const crc = buffer.readUInt32BE(offset + 8 + length);
    chunks.push({ type, data, crc, offset });
    offset += 12 + length;
    if (type === "IEND") break;
  }
  if (offset !== buffer.length) throw new Error(`trailing bytes after IEND: ${buffer.length - offset}`);
  return chunks;
}

async function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: node scripts/verify-png.mjs <file.png> [more.png ...]");
    process.exit(2);
  }

  let browser;
  const results = [];
  try {
    browser = await chromium.launch({ headless: true });

    for (const file of files) {
      const buffer = await readFile(file);
      const report = { file, checks: {} };

      // 1. Chunk structure and IHDR.
      const chunks = parseChunks(buffer);
      const types = chunks.map((chunk) => chunk.type);
      const ihdr = chunks[0];
      assert.equal(ihdr.type, "IHDR", "first chunk must be IHDR");
      assert.equal(ihdr.data.length, 13, "IHDR must be 13 bytes");
      const width = ihdr.data.readUInt32BE(0);
      const height = ihdr.data.readUInt32BE(4);
      const bitDepth = ihdr.data[8];
      const colorType = ihdr.data[9];
      const compression = ihdr.data[10];
      const filter = ihdr.data[11];
      const interlace = ihdr.data[12];
      assert.ok(width > 0 && height > 0, "dimensions must be positive");
      assert.ok([1, 2, 4, 8, 16].includes(bitDepth), `unsupported bit depth ${bitDepth}`);
      assert.ok([0, 2, 3, 4, 6].includes(colorType), `unsupported color type ${colorType}`);
      assert.equal(compression, 0, "compression method must be 0");
      assert.equal(filter, 0, "filter method must be 0");
      assert.ok([0, 1].includes(interlace), `invalid interlace method ${interlace}`);
      assert.ok(types[types.length - 1] === "IEND", "last chunk must be IEND");
      assert.ok(types.includes("IDAT"), "must contain IDAT");
      // tRNS/palette sanity for indexed color.
      if (colorType === 3) assert.ok(types.includes("PLTE"), "indexed color requires PLTE");
      report.checks.structure = {
        chunks: types.join(","),
        width,
        height,
        bitDepth,
        colorType: `${colorType} (${COLOR_TYPE_NAMES[colorType] ?? "?"})`,
        interlace: interlace === 0 ? "none" : "Adam7",
        byteSize: buffer.length,
      };

      // 2. Independent zlib inflate of the concatenated IDAT stream.
      const idat = Buffer.concat(chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data));
      const raw = inflateSync(idat);
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
      const bytesPerRow = 1 + Math.ceil((width * channels * bitDepth) / 8);
      assert.equal(
        raw.length,
        bytesPerRow * height,
        `decompressed size ${raw.length} != expected ${bytesPerRow * height}`,
      );
      report.checks.zlib = { decompressedBytes: raw.length, expectedBytes: bytesPerRow * height, ok: true };

      // 3. Chromium <img> decode.
      const page = await browser.newPage();
      try {
        const decoded = await page.evaluate(async (dataUrl) => {
          const image = new Image();
          image.src = dataUrl;
          await image.decode();
          return { width: image.naturalWidth, height: image.naturalHeight };
        }, `data:image/png;base64,${buffer.toString("base64")}`);
        assert.equal(decoded.width, width, "Chromium decode width mismatch");
        assert.equal(decoded.height, height, "Chromium decode height mismatch");
        report.checks.chromiumDecode = decoded;
      } finally {
        await page.close();
      }

      results.push(report);
      console.log(
        `OK ${file}: ${width}x${height}, bit depth ${bitDepth}, color type ${colorType}, ` +
          `interlace ${interlace === 0 ? "none" : "Adam7"}, ${buffer.length} bytes, zlib+Chromium decode passed`,
      );
    }
  } finally {
    await browser?.close().catch(() => undefined);
  }

  console.log("\nAll PNG files passed structure, zlib and Chromium decode checks.");
}

main().catch((error) => {
  console.error(`PNG verification failed: ${error.message}`);
  process.exit(1);
});

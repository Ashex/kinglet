import { describe, expect, it } from "vitest";
import {
  detectMimeType,
  formatByteSize,
  isInlineImageMime,
  isVerifiedInlineImage,
  readBoundedResponse,
  sanitizeFilename,
} from "../../src/core/index.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const TEXT_BYTES = new TextEncoder().encode("hello world");

describe("detectMimeType and image verification", () => {
  it.each([
    ["PNG", PNG_BYTES, "image/png"],
    ["JPEG", JPEG_BYTES, "image/jpeg"],
    ["GIF", GIF_BYTES, "image/gif"],
    ["WebP", WEBP_BYTES, "image/webp"],
    ["PDF", PDF_BYTES, "application/pdf"],
    ["ZIP", ZIP_BYTES, "application/zip"],
  ])("sniffs %s from magic bytes regardless of extension or hint", (_label, bytes, expected) => {
    expect(detectMimeType(bytes, "file.bin", "application/octet-stream")).toBe(expected);
  });

  it("falls back to non-generic hint, then filename extension, then octet-stream", () => {
    expect(detectMimeType(TEXT_BYTES, "a.bin", "text/csv; charset=utf-8")).toBe("text/csv");
    expect(detectMimeType(TEXT_BYTES, "notes.md", "application/octet-stream")).toBe("text/markdown");
    expect(detectMimeType(TEXT_BYTES, "unknown.xyz")).toBe("application/octet-stream");
  });

  it("only treats verified raster image bytes as inline vision images", () => {
    expect(isInlineImageMime("image/png")).toBe(true);
    expect(isInlineImageMime("image/svg+xml")).toBe(false);
    expect(isVerifiedInlineImage(PNG_BYTES, "image/png")).toBe(true);
    expect(isVerifiedInlineImage(JPEG_BYTES, "image/jpeg")).toBe(true);
    // Spoofed Content-Type with plain text, truncated PNG header, or mismatched signature must fail closed.
    const halfPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]);
    expect(isVerifiedInlineImage(TEXT_BYTES, "image/png")).toBe(false);
    expect(isVerifiedInlineImage(halfPng, "image/png")).toBe(false);
    expect(isVerifiedInlineImage(PNG_BYTES, "image/jpeg")).toBe(false);
    expect(isVerifiedInlineImage(PDF_BYTES, "application/pdf")).toBe(false);
  });
});

describe("sanitizeFilename", () => {
  it("strips paths, leading dots and unsafe characters, and adds a missing extension", () => {
    expect(sanitizeFilename("../../etc/passwd", "text/plain")).toBe("passwd.txt");
    expect(sanitizeFilename("C:\\Users\\a\\shot:1?.png", "image/png")).toBe("shot_1_.png");
    expect(sanitizeFilename("...hidden", "image/jpeg")).toBe("hidden.jpg");
    expect(sanitizeFilename(null, "image/png", 2)).toBe("attachment-3.png");
    expect(sanitizeFilename("", "application/octet-stream", 0)).toBe("attachment-1");
  });
});

describe("readBoundedResponse", () => {
  it("reads responses within the byte limit", async () => {
    const response = new Response(PNG_BYTES, { headers: { "content-length": String(PNG_BYTES.length) } });
    expect(await readBoundedResponse(response, 32)).toEqual(PNG_BYTES);
  });

  it("rejects oversized Content-Length before reading", async () => {
    const response = new Response(PNG_BYTES, { headers: { "content-length": "999999" } });
    await expect(readBoundedResponse(response, 64)).rejects.toThrow("exceeds");
  });

  it("aborts streaming responses that exceed the limit without Content-Length", async () => {
    let chunksRead = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead++;
        controller.enqueue(new Uint8Array(40));
        if (chunksRead >= 10) controller.close();
      },
    });
    const response = new Response(stream);
    await expect(readBoundedResponse(response, 64)).rejects.toThrow("exceeds");
    expect(chunksRead).toBeLessThan(10);
  });
});

describe("formatByteSize", () => {
  it("formats B, KB, and MB concisely", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(42 * 1024)).toBe("42 KB");
    expect(formatByteSize(1.5 * 1024 * 1024)).toBe("1.5 MB");
  });
});

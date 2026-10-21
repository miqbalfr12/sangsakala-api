import { describe, it, expect } from "bun:test";
import { saveBase64File } from "./storage";

describe("Storage Security Validation (Task S1.6)", () => {
  it("rejects malicious text/html payload pretending to be an image", async () => {
    const maliciousPayload = Buffer.from("<script>alert('xss')</script>").toString("base64");
    expect(async () => {
      await saveBase64File("bukti", "payload.html", maliciousPayload, "text/html");
    }).toThrow("Format file tidak diizinkan");
  });

  it("accepts valid PNG magic bytes and assigns uuid.png", async () => {
    // PNG Header: 89 50 4E 47 0D 0A 1A 0A
    const pngBuffer = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]);
    const b64 = pngBuffer.toString("base64");
    const result = await saveBase64File("bukti", "foto.png", b64, "image/png");
    expect(result.relativeUrl).toMatch(/^\/uploads\/bukti\/[0-9a-f-]+\.png$/);
  });

  it("accepts valid JPEG magic bytes and assigns uuid.jpg", async () => {
    // JPEG Header: FF D8 FF E0
    const jpgBuffer = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
    const b64 = jpgBuffer.toString("base64");
    const result = await saveBase64File("bukti", "foto.jpg", b64, "image/jpeg");
    expect(result.relativeUrl).toMatch(/^\/uploads\/bukti\/[0-9a-f-]+\.jpg$/);
  });

  it("rejects file exceeding 5 MB", async () => {
    // 5MB + 10 bytes dummy buffer
    const largeBuffer = Buffer.alloc(5 * 1024 * 1024 + 10);
    // set JPEG header
    largeBuffer[0] = 0xFF;
    largeBuffer[1] = 0xD8;
    largeBuffer[2] = 0xFF;
    const b64 = largeBuffer.toString("base64");
    expect(async () => {
      await saveBase64File("bukti", "large.jpg", b64, "image/jpeg");
    }).toThrow("melebihi batas maksimum 5 MB");
  });
});

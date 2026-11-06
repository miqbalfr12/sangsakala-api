import { join } from "path";
import { existsSync, mkdirSync } from "fs";

// Task S1.6: Batas ukuran 5 MB & inspeksi magic bytes untuk mencegah Stored XSS
const MAX_UPLOAD_SIZE = 5 * 1024 * 1024; // 5 MB

function validateAndDetermineExtension(buffer: Buffer | Uint8Array, mimeType: string): string {
  const byteLength = buffer instanceof Buffer ? buffer.length : buffer.byteLength;
  if (byteLength > MAX_UPLOAD_SIZE) {
    throw new Error(`Ukuran file melebihi batas maksimum 5 MB (${(byteLength / 1024 / 1024).toFixed(2)} MB)`);
  }

  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  // 1. JPEG: FF D8 FF
  if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) {
    return ".jpg";
  }
  // 2. PNG: 89 50 4E 47
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) {
    return ".png";
  }
  // 3. PDF: %PDF- (25 50 44 46)
  if (u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46) {
    return ".pdf";
  }
  // 4. WebP: RIFF (52 49 46 46) .... WEBP (57 45 42 50)
  if (
    u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
    u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50
  ) {
    return ".webp";
  }

  throw new Error("Format file tidak diizinkan. Hanya berkas JPG, PNG, WEBP, dan PDF resmi yang diperbolehkan.");
}

export async function saveBase64File(
  folder: "scorecards" | "bukti" | "absen" | "certificates" | "nobg" | "official" | "documents" | "posters",
  fileName: string,
  base64Data: string,
  mimeType: string = "image/jpeg"
): Promise<{ filePath: string; relativeUrl: string; size: number }> {
  const uploadDir = join(process.cwd(), "uploads", folder);
  if (!existsSync(uploadDir)) {
    mkdirSync(uploadDir, { recursive: true });
  }

  // Bersihkan prefix data URL jika ada
  const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, "");
  const buffer = Buffer.from(cleanBase64, "base64");

  // Validasi magic bytes & pastikan ekstensi aman via whitelist ketat
  const safeExt = validateAndDetermineExtension(buffer, mimeType);
  const uniqueName = `${crypto.randomUUID()}${safeExt}`;
  const targetPath = join(uploadDir, uniqueName);

  await Bun.write(targetPath, buffer);

  return {
    filePath: targetPath,
    relativeUrl: `/uploads/${folder}/${uniqueName}`,
    size: buffer.length,
  };
}

export async function saveBinaryFile(
  folder: "scorecards" | "bukti" | "absen" | "certificates" | "nobg" | "official",
  fileName: string,
  buffer: ArrayBuffer | Uint8Array,
  mimeType: string = "image/jpeg"
): Promise<{ filePath: string; relativeUrl: string; size: number }> {
  const uploadDir = join(process.cwd(), "uploads", folder);
  if (!existsSync(uploadDir)) {
    mkdirSync(uploadDir, { recursive: true });
  }

  const safeExt = validateAndDetermineExtension(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer), mimeType);
  const uniqueName = `${crypto.randomUUID()}${safeExt}`;
  const targetPath = join(uploadDir, uniqueName);

  await Bun.write(targetPath, buffer);

  return {
    filePath: targetPath,
    relativeUrl: `/uploads/${folder}/${uniqueName}`,
    size: buffer.byteLength,
  };
}

import { join } from "path";
import { existsSync, mkdirSync } from "fs";

export async function saveBase64File(
  folder: "scorecards" | "bukti" | "absen" | "certificates" | "nobg" | "official",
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

  // Buat nama file aman & unik
  const ext = fileName.includes(".") ? "" : mimeType.includes("png") ? ".png" : ".jpg";
  const cleanName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_") + ext;
  const uniqueName = `${Date.now()}_${cleanName}`;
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

  const ext = fileName.includes(".") ? "" : mimeType.includes("png") ? ".png" : ".jpg";
  const cleanName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_") + ext;
  const uniqueName = `${Date.now()}_${cleanName}`;
  const targetPath = join(uploadDir, uniqueName);

  await Bun.write(targetPath, buffer);

  return {
    filePath: targetPath,
    relativeUrl: `/uploads/${folder}/${uniqueName}`,
    size: buffer.byteLength,
  };
}

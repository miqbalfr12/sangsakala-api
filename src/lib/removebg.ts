import { join, isAbsolute } from "path";
import { existsSync, mkdirSync } from "fs";
import { pathToFileURL } from "url";
import { db } from "../db";
import { participants } from "../db/schema";
import { eq } from "drizzle-orm";

let removeBackgroundFn: ((image: any, configuration?: any) => Promise<Blob>) | null = null;

try {
  const mod = await import("@imgly/background-removal-node");
  removeBackgroundFn = mod.removeBackground || mod.default || null;
} catch (err: any) {
  console.warn("⚠️ [@imgly/background-removal-node] tidak dapat dimuat:", err?.message);
}

/**
 * Memproses background removal dari file gambar lokal atau URL
 * dan menyimpan output PNG transparan ke uploads/nobg/
 */
export async function processRemoveBg(
  inputPath: string,
  outputFolder: string = "uploads/nobg",
  participantId: string = "unknown"
): Promise<string> {
  if (!removeBackgroundFn) {
    try {
      const mod = await import("@imgly/background-removal-node");
      removeBackgroundFn = mod.removeBackground || mod.default || null;
    } catch (err: any) {
      throw new Error(`@imgly/background-removal-node tidak tersedia: ${err?.message}`);
    }
  }

  if (!removeBackgroundFn) {
    throw new Error("@imgly/background-removal-node tidak dapat diinisialisasi");
  }

  // 1. Tentukan input source (lokal atau fetch URL)
  let inputSource: any = null;

  if (inputPath.startsWith("http://") || inputPath.startsWith("https://")) {
    try {
      const parsedUrl = new URL(inputPath);
      const localCandidate = join(process.cwd(), parsedUrl.pathname.replace(/^\/+/, ""));
      if (existsSync(localCandidate)) {
        inputSource = pathToFileURL(localCandidate).href;
      } else {
        const resp = await fetch(inputPath);
        if (!resp.ok) {
          throw new Error(`Gagal mengunduh gambar dari URL ${inputPath}: HTTP ${resp.status}`);
        }
        inputSource = await resp.blob();
      }
    } catch (fetchErr: any) {
      if (!inputSource) {
        throw new Error(`Gagal memproses sumber gambar URL ${inputPath}: ${fetchErr.message}`);
      }
    }
  } else {
    const stripped = inputPath.replace(/^\/+/, "");
    let localCandidate: string;
    if (stripped.startsWith("uploads/")) {
      localCandidate = join(process.cwd(), stripped);
    } else if (isAbsolute(inputPath) && existsSync(inputPath)) {
      localCandidate = inputPath;
    } else {
      localCandidate = join(process.cwd(), stripped);
    }

    if (!existsSync(localCandidate)) {
      throw new Error(`File input tidak ditemukan di path: ${localCandidate}`);
    }
    // Konversi path lokal ke file:// URL agar kompatibel di Windows maupun Linux
    inputSource = pathToFileURL(localCandidate).href;
  }

  // 2. Siapkan direktori output
  const uploadDir = isAbsolute(outputFolder)
    ? outputFolder
    : join(process.cwd(), outputFolder.replace(/^\/+/, ""));

  if (!existsSync(uploadDir)) {
    mkdirSync(uploadDir, { recursive: true });
  }

  // 3. Nama file output
  const cleanId = (participantId || "peserta").replace(/[^a-zA-Z0-9_-]/g, "_");
  const uniqueName = `${Date.now()}_${cleanId}_nobg.png`;
  const targetPath = join(uploadDir, uniqueName);

  // 4. Eksekusi model AI remove background
  const resultBlob = await removeBackgroundFn(inputSource);
  const buffer = Buffer.from(await resultBlob.arrayBuffer());

  await Bun.write(targetPath, buffer);

  // 5. Kembalikan URL relatif
  const relativeUrl = `/uploads/nobg/${uniqueName}`;
  return relativeUrl;
}

/**
 * Background queue job untuk memproses RemoveBG secara asinkron (fire-and-forget)
 * Mengupdate participants table dengan fotoCutoutUrl dan fotoCutoutSource = 'auto'
 */
export async function queueRemoveBg(participantId: string, fotoAbsenPath: string): Promise<void> {
  try {
    console.log(`[RemoveBG] Memulai background processing untuk peserta ${participantId}...`);
    const cutoutUrl = await processRemoveBg(
      fotoAbsenPath,
      join(process.cwd(), "uploads", "nobg"),
      participantId
    );

    await db
      .update(participants)
      .set({
        fotoCutoutUrl: cutoutUrl,
        fotoCutoutSource: "auto",
      })
      .where(eq(participants.id, participantId));

    console.log(`✅ [RemoveBG] Berhasil memproses peserta ${participantId}: ${cutoutUrl}`);
  } catch (error: any) {
    console.error(`❌ [RemoveBG Queue Error] Gagal memproses peserta ${participantId}:`, error?.message || error);
  }
}

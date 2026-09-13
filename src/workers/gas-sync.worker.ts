import { Queue, Worker, type Job } from "bullmq";
import { redis } from "../lib/redis";
import { sendToGas, type GasPayload } from "../lib/gas";
import { db } from "../db";
import { gasSyncLog } from "../db/schema";
import { eq } from "drizzle-orm";

const QUEUE_NAME = "gas-sync-queue";

export interface GasSyncJobData {
  logId?: string;
  action: string;
  payload: GasPayload;
}

// 1. Inisialisasi Queue
export const gasSyncQueue = new Queue<GasSyncJobData>(QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: 3, // Coba ulang 3 kali
    backoff: {
      type: "exponential",
      delay: 2000, // Mulai 2 detik, lalu 4s, 8s
    },
    removeOnComplete: true, // Bersihkan job sukses agar memori Redis hemat
    removeOnFail: false, // Pertahankan job gagal untuk inspeksi
  },
});

export async function enqueueGasSync(action: string, payload: GasPayload): Promise<string> {
  if (process.env.DISABLE_GAS === "true" || process.env.SCORE_VIEWER_GAS_URL === "disabled") {
    console.log(`🔇 [GAS-SYNC-ISOLATED] Sync "${action}" dilewati (mode isolasi lokal aktif)`);
    return "local-isolated-log-id";
  }

  // Catat di database terlebih dahulu (Status PENDING)
  const [logRecord] = await db
    .insert(gasSyncLog)
    .values({
      action,
      payload,
      status: "PENDING",
    })
    .returning();

  // Masukkan ke antrean BullMQ
  await gasSyncQueue.add(action, {
    logId: logRecord.id,
    action,
    payload,
  });

  return logRecord.id;
}

// 3. Worker Background Processor
export const gasSyncWorker = new Worker<GasSyncJobData>(
  QUEUE_NAME,
  async (job: Job<GasSyncJobData>) => {
    const { action, payload, logId } = job.data;
    console.log(`📤 [GAS Worker] Memproses sync "${action}" (Job ID: ${job.id})...`);

    const result = await sendToGas(payload);

    if (logId) {
      await db
        .update(gasSyncLog)
        .set({
          status: result.success ? "DONE" : "FAILED",
          errorMsg: result.error || null,
          lastTried: new Date(),
          retryCount: job.attemptsMade,
        })
        .where(eq(gasSyncLog.id, logId));
    }

    if (!result.success) {
      console.warn(`⚠️ [GAS Worker] Gagal sync "${action}": ${result.error}`);
      throw new Error(result.error || "Gagal kirim ke GAS");
    }

    console.log(`✅ [GAS Worker] Sukses sync "${action}" (Job ID: ${job.id})`);
    return result.data;
  },
  {
    connection: redis,
    concurrency: 2, // 2 proses paralel
  }
);

gasSyncWorker.on("completed", (job) => {
  console.log(`🎉 [GAS Worker] Job ${job.id} selesai.`);
});

gasSyncWorker.on("failed", (job, err) => {
  console.error(`❌ [GAS Worker] Job ${job?.id} gagal permanen:`, err.message);
});

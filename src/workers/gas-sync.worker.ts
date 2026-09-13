import { Queue, Worker, type Job } from "bullmq";
import { redis, isRedisDisabled } from "../lib/redis";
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

// 1. Inisialisasi Queue (hanya jika Redis aktif)
export const gasSyncQueue: Queue<GasSyncJobData> | null = !isRedisDisabled
  ? new Queue<GasSyncJobData>(QUEUE_NAME, {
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
    })
  : null;

export async function enqueueGasSync(action: string, payload: GasPayload): Promise<string> {
  if (isRedisDisabled || process.env.DISABLE_GAS === "true" || process.env.SCORE_VIEWER_GAS_URL === "disabled") {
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

  // Masukkan ke antrean BullMQ jika antrean aktif
  if (gasSyncQueue) {
    await gasSyncQueue.add(action, {
      logId: logRecord.id,
      action,
      payload,
    });
  }

  return logRecord.id;
}

// 3. Worker Background Processor (hanya jika Redis aktif)
export const gasSyncWorker: Worker<GasSyncJobData> | null = !isRedisDisabled
  ? new Worker<GasSyncJobData>(
      QUEUE_NAME,
      async (job: Job<GasSyncJobData>) => {
        const { action, payload, logId } = job.data;

        try {
          // Kirim payload ke GAS
          const result = await sendToGas(payload);

          // Update status log menjadi DONE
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
        } catch (error: any) {
          // Update status log menjadi FAILED
          if (logId) {
            await db
              .update(gasSyncLog)
              .set({
                status: "FAILED",
                errorMsg: error.message || "Unknown error",
                retryCount: job.attemptsMade,
                lastTried: new Date(),
              })
              .where(eq(gasSyncLog.id, logId));
          }

          throw error;
        }
      },
      {
        connection: redis,
        concurrency: 1, // Eksekusi serial 1 per 1 agar Google Sheets tidak rate limited (429)
      }
    )
  : null;

if (gasSyncWorker) {
  gasSyncWorker.on("completed", (job) => {
    console.log(`✅ [Worker] Sukses sync ke GAS: Job ${job.id} (${job.data.action})`);
  });

  gasSyncWorker.on("failed", (job, err) => {
    console.error(`❌ [Worker] Gagal sync ke GAS: Job ${job?.id} (${job?.data?.action}) - ${err.message}`);
  });
}

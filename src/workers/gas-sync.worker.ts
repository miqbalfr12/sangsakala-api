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

// GAS Sync / BullMQ Spreadsheet Dual-Write DINONAKTIFKAN PERMANEN (Sistem beralih 100% ke PostgreSQL SSOT)
export const gasSyncQueue: Queue<GasSyncJobData> | null = null;

export async function enqueueGasSync(action: string, payload: GasPayload): Promise<string> {
  // Mode Standalone PostgreSQL: dual-write ke spreadsheet dinonaktifkan
  return "isolated-local";
}

export const gasSyncWorker: Worker<GasSyncJobData> | null = null;

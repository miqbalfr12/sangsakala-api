import Redis from "ioredis";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

export const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: null, // Diperlukan oleh BullMQ
  enableReadyCheck: false,
});

redis.on("connect", () => {
  console.log("✅ [Redis] Terhubung ke Redis");
});

redis.on("error", (err) => {
  console.error("❌ [Redis] Error koneksi:", err.message);
});

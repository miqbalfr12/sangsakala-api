import Redis from "ioredis";
import { EventEmitter } from "events";
import { Readable } from "stream";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
export const isRedisDisabled =
  process.env.DISABLE_REDIS === "true" ||
  redisUrl === "disabled" ||
  redisUrl.startsWith("disabled");

class InMemoryRedisMock extends EventEmitter {
  private store = new Map<string, string>();

  async set(key: string, value: string, ...args: any[]) {
    this.store.set(key, value);
    return "OK";
  }

  async get(key: string) {
    return this.store.get(key) || null;
  }

  async del(...keys: string[]) {
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count++;
    }
    return count;
  }

  scanStream(options?: { match?: string }) {
    const match = options?.match?.replace("*", "");
    const matchingKeys = Array.from(this.store.keys()).filter((k) =>
      match ? k.includes(match) : true
    );
    return Readable.from(matchingKeys.length > 0 ? [matchingKeys] : []);
  }

  quit() {
    return Promise.resolve("OK");
  }

  disconnect() {}
}

export const redis: any = isRedisDisabled
  ? (() => {
      console.log("🔇 [Redis] Mode isolasi lokal aktif: Redis dinonaktifkan (in-memory mock aktif)");
      return new InMemoryRedisMock();
    })()
  : new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });

if (!isRedisDisabled) {
  redis.on("connect", () => {
    console.log("✅ [Redis] Terhubung ke Redis");
  });

  redis.on("error", (err: any) => {
    console.error("❌ [Redis] Error koneksi:", err.message);
  });
}

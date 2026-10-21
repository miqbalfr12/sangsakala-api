# 🏹 ARCH: `sangsakala-api` — Dokumen Arsitektur Internal

> **Status**: Aktif (Living Document)
> **Versi SemVer**: `v2.94.8`
> **Tanggal Dibuat**: 25 September 2026
> **Terakhir Diperbarui**: 21 Oktober 2026 (Gen-2 SSOT: Batch Multi-Rambahan Input Atomic Transaction, Round-Specific Aduan Finalize Filter, Universal Multi-Target Scoring)
> **Penulis Analisis**: Senior Backend Developer (AI Agent)
> **Scope**: HANYA `sangsakala-api`. Sub-project lain diabaikan penuh.
> **Referensi Kode**: Seluruh analisis merujuk kode aktual yang dibaca dari filesystem.

---

## 📌 1. Gambaran Umum Service

`sangsakala-api` adalah **Core Backend Engine** ekosistem Sangsakala. Service ini bertindak sebagai satu-satunya *Single Source of Truth* (SSOT) untuk seluruh data tournament: autentikasi panitia, validasi skor FESPATI, manajemen antrean foto scorecard, kalkulasi ranking, alokasi posisi lapangan (G-BT), dan pemicu notifikasi ke layanan eksternal.

### Stack Teknologi
| Komponen | Teknologi | Versi |
|:---|:---|:---|
| **Runtime** | [Bun](https://bun.sh) | 1.4.2 |
| **Web Framework** | [Hono.js](https://hono.dev) | (lihat `package.json`) |
| **ORM** | [Drizzle ORM](https://orm.drizzle.team) | (lihat `package.json`) |
| **DB Driver** | `postgres.js` | - |
| **Database** | PostgreSQL 16 | - |
| **Session Store** | Redis / In-Memory Mock | `ioredis` |
| **Auth** | JWT (`jsonwebtoken`) + Bcrypt | Access: 4h / Refresh: 24h |
| **Validasi Input** | Zod | - |
| **File Storage** | Disk Lokal VPS (via `Bun.write`) | `/uploads/` |

### Environment Variables Kritis

```env
PORT=4000
DATABASE_URL=postgresql://...@localhost:5432/sangsakala
REDIS_URL=rediss://...                  # Opsional, ada fallback InMemoryMock
JWT_SECRET=your-secret-key
MASTER_PIN=082026                       # PIN darurat bypass semua role
SOCKET_URL=http://localhost:3002        # URL sangsakala-socket
SOCKET_SECRET=SANGSAKALA_SECRET        # Header auth ke /clear-cache socket
WABOT_URL=https://wabot.sangsakala.com/webhook-kirim
WABOT_API_KEY=your-wabot-key
DISABLE_REDIS=true                      # (lokal) Aktifkan InMemoryMock
DISABLE_WABOT=true                      # (lokal) Bypass pengiriman WA
```

---

## 🗂️ 2. Struktur Folder & Tanggung Jawab

```
sangsakala-api/
├── index.ts                    # Entry point minimal (import src/index.ts)
├── src/
│   ├── index.ts                # Bootstrap: Hono app, middleware global, mount router, Bun.serve
│   ├── db/
│   │   ├── index.ts            # [CONNECTION POOL] Inisialisasi postgres.js & Drizzle ORM
│   │   ├── schema.ts           # [DATA MODEL] Definisi 13 tabel PostgreSQL (Drizzle DDL)
│   │   ├── seed.ts             # [DATA INIT] Skrip seed event & user awal untuk development
│   │   └── migrate-sheet.ts   # [ARSIP] Skrip one-off migrasi data dari Google Sheets → PostgreSQL
│   │
│   ├── lib/                    # [DOMAIN UTILITIES] Fungsi bisnis & helper tanpa HTTP concern
│   │   ├── scoring.ts          # 🎯 UNIVERSAL SCORING ENGINE: parseArrow(), calculateRambahanScores(), compareTieBreaker(), compareAduanTieBreaker() (5 target faces: RING_6, RING_5, MEGA_MENDUNG, RING_PUTA, PUTA)
│   │   ├── aduanAdvance.ts     # 🏆 BRACKET AUTO-ADVANCEMENT: autoAdvanceAduanBracket() & getBracketAdvancementRoute() (Persistent DB feeder: Semifinal -> Final Emas & Juara 3)
│   │   ├── singleFlight.ts     # ⚡ ANTI-THUNDERING HERD: SingleFlight<T> generic class
│   │   ├── gbt.ts              # 🗺️ ALOKASI LAPANGAN: calculateSlot() & autoPackCategoryGBT()
│   │   ├── aduanPlan.ts        # 🏆 BAGAN ADUAN: buildAduanRoundsPlan() — generate bracket H2H
│   │   ├── categoryOrder.ts    # 📋 URUTAN KANONIKAL: sortCategoriesCanonical() — aturan FESPATI
│   │   ├── jwt.ts              # 🔐 TOKEN MANAGEMENT: sign/verify JWT, create/revoke refresh token Redis
│   │   ├── redis.ts            # 🗄️ SESSION STORE: ioredis client + InMemoryRedisMock fallback
│   │   ├── wabot.ts            # 📲 WABOT TRIGGER: sendWhatsAppMessage() → HTTP POST ke wabot
│   │   ├── storage.ts          # 💾 FILE PERSISTENCE: saveBase64File() & saveBinaryFile() → Bun.write
│   │   ├── auth-helper.ts      # 🔑 AUTH COMPOSITE: verifyPanitiaAccess() — JWT/PIN/DB bcrypt chain
│   │   ├── broadcastTemplates.ts # 📣 WA TEMPLATES: generateBroadcastMessage() per event type
│   │   └── gas.ts             # [ARSIP] GAS connector (tidak aktif, dipertahankan untuk referensi)
│   │
│   ├── middleware/             # [HTTP MIDDLEWARE] Berjalan sebelum route handler
│   │   ├── jwt.ts              # requireAuth() & requireRole() — guard Hono middleware
│   │   └── rateLimit.ts        # rateLimiter() — in-memory sliding window per IP
│   │
│   ├── routes/                 # [HTTP HANDLERS] Route per domain bisnis
│   │   ├── auth.ts             # POST /auth/login, /verify-pin, /refresh, /logout, /me
│   │   ├── register.ts         # Router aggregator untuk sub-modul register/ (proxy export)
│   │   ├── register/
│   │   │   ├── index.ts        # Mount submitRouter + profileRouter + dashboardRouter + officialRouter
│   │   │   ├── submit.ts       # POST /register (pendaftaran peserta tunggal & kolektif)
│   │   │   ├── profile.ts      # POST /register/update-wilayah & POST /register/update-nisn
│   │   │   ├── dashboard.ts    # POST /register/dashboard-data (data e-ticket, payment & GBT)
│   │   │   └── official.ts     # POST /register/upload-foto-official (foto pass official)
│   │   ├── payments.ts         # Router proxy (2 baris) → sub-modul payments/
│   │   ├── payments/           # [MODULAR] Router pembayaran — dipecah dari monolith 2543 baris
│   │   │   ├── index.ts        # Mount admin + checkout + webhook router; re-export fulfillment
│   │   │   ├── admin.ts        # GET /payments/pending, POST /validate /reject /upload-bukti /free-bypass
│   │   │   ├── checkout.ts     # POST /payments/checkout /kta-checkout /bundle-checkout (DOKU session)
│   │   │   ├── webhook.ts      # GET|POST /payments/doku-notify, GET /payments/check-doku/:invoiceNumber
│   │   │   └── fulfillment.ts  # fulfillEventRegistrationPayment() + fulfillKtaPayment() + parseSafeDate()

│   │   ├── absen.ts            # POST /absen/scan (scan QR kehadiran atlet)
│   │   ├── queue.ts            # POST /queue/upload (upload foto scorecard), GET /queue
│   │   ├── scores.ts           # Router aggregator untuk sub-modul scores/
│   │   ├── scores/
│   │   │   ├── index.ts        # Mount inputRouter + stagesRouter + viewerRouter
│   │   │   ├── cache.ts        # viewerCache Map + invalidateViewerCache() helper
│   │   │   ├── input.ts        # POST /scores/input, GET /scores/participant, updateCategoryRankings()
│   │   │   ├── viewer.ts       # GET /scores/viewer/:categorySlug — SingleFlight + Cache + Multi-Event
│   │   │   └── stages.ts       # GET /scores/stages/:categoryId — info tampilan babak
│   │   └── admin/              # GET+POST /admin/* — Seluruh endpoint dilindungi requireAuth
│   │       ├── _helpers.ts     # getActiveEvent(), notifyViewerRealtime(), isUUID(), dll.
│   │       ├── settings.ts     # /admin/events, PATCH /admin/active-event (Event Switcher)
│   │       ├── participants.ts  # CRUD peserta, import CSV, update GBT manual
│   │       ├── gbt-kualifikasi.ts # GET /admin/gbt/:catId, POST /admin/gbt/generate
│   │       ├── gbt-eliminasi.ts   # POST /admin/gbt/eliminasi/generate
│   │       ├── gbt-aduan.ts       # POST /admin/gbt/aduan/generate — bagan bracket H2H
│   │       ├── stages.ts          # POST /admin/stages/toggle — kunci/buka babak
│   │       ├── shootoff.ts        # POST /admin/shootoff/input — shoot-off resolver
│   │       ├── users.ts           # CRUD panitia user + PIN management
│   │       ├── broadcast.ts       # POST /admin/broadcast/wa — blast WA ke semua peserta
│   │       ├── stats.ts           # GET /admin/stats — dashboard summary
│   │       └── sync.ts            # GET /admin/sync (legacy - dinonaktifkan)
│   │
│   ├── workers/
│   │   └── gas-sync.worker.ts  # [DEPRECATED / ISOLATED] Sisa worker BullMQ era GAS
│   │                           # Seluruh route handler tidak lagi memanggil enqueueGasSync()
│   └── scripts/
│       ├── migrate-columns.ts  # [ONE-OFF] Skrip migrasi kolom satu arah
│       └── migrate-coordinator-columns.ts # [ONE-OFF] Skrip migrasi kolom koordinator
│
├── uploads/                    # [RUNTIME STORAGE] Foto scorecard & bukti bayar tersimpan di sini
│   ├── scorecards/             # Foto lembar skor dari runner
│   ├── bukti/                  # Foto bukti transfer pembayaran
│   ├── absen/                  # Foto absensi atlet
│   └── certificates/          # File sertifikat PDF
│
└── dist/                       # [BUILD OUTPUT] Tidak relevan untuk runtime Bun (ts langsung)
```

---

## 🔄 3. Alur Proses & Keterkaitan Fungsi (Function Tracing)

### 3.1 Alur Autentikasi (Auth Flow)

```mermaid
sequenceDiagram
    autonumber
    actor Client as Klien (Admin/Runner/DE)
    participant RL as rateLimiter()
    participant H as POST /auth/login
    participant Cache as pinVerificationCache (Map)
    participant DB as PostgreSQL
    participant JWT as lib/jwt.ts
    participant Redis as Redis / InMemoryMock

    Client->>RL: POST /auth/login { pin, role }
    RL-->>RL: Cek hit counter per IP (max 10/menit)
    RL->>H: Next() [lolos rate limit]
    H->>H: Zod parse & validate body
    H->>H: Cek: apakah pin == MASTER_PIN?

    alt Master PIN Bypass
        H->>JWT: signAccessToken({ userId: "master-admin-bypass", role: "master" })
        JWT-->>H: accessToken (4h)
        H->>JWT: createRefreshToken("master-admin-bypass")
        JWT->>Redis: SET refresh_token:master:uuid "valid" EX 86400
        H->>DB: INSERT activity_logs { action: "login", method: "master_pin" }
        H-->>Client: 200 { accessToken, refreshToken, user }
    else PIN Biasa
        H->>Cache: GET pinVerificationCache.get(pin)
        alt Cache HIT (< 5 menit)
            Cache-->>H: matchedUser (cached)
        else Cache MISS
            H->>DB: SELECT * FROM panitia_users WHERE status = "active"
            loop Setiap user aktif
                H->>H: bcrypt.compare(pin, user.pinHash)
            end
            H->>Cache: SET pinVerificationCache.set(pin, { user, expiresAt +5m })
        end
        H->>H: Validasi role match (jika diminta)
        H->>JWT: signAccessToken(userPayload)
        JWT-->>H: accessToken (4h)
        H->>JWT: createRefreshToken(userId)
        JWT->>Redis: SET refresh_token:userId:uuid "valid" EX 86400
        H->>DB: INSERT activity_logs { action: "login", method: "user_pin" }
        H-->>Client: 200 { accessToken, refreshToken, user }
    end
```

**Ringkasan mekanisme auth:**

| Mekanisme | Fungsi | Catatan |
|:---|:---|:---|
| **Rate Limiting** | `rateLimiter({ windowMs: 60000, max: 10 })` | In-memory sliding window per IP, cleanup auto setiap 60 detik |
| **Master PIN** | `process.env.MASTER_PIN` (default: `082026`) | Bypass seluruh role check, langsung dapat token |
| **PIN Cache** | `pinVerificationCache: Map<pin, {user, expiresAt}>` | Menghindari bcrypt berulang per 5 menit |
| **Bcrypt Compare** | `bcrypt.compare(pin, p.pinHash)` | Hashing salt factor tinggi, bisa mahal jika banyak user |
| **Access Token** | JWT, expire 4 jam | Payload: `{ userId, name, role, eventId }` |
| **Refresh Token** | UUID random, disimpan Redis, expire 24 jam | Key: `refresh_token:{userId}:{token}` |
| **GET /auth/verify** | Validasi kriptografi JWT secara instan | Dipanggil oleh Edge Middleware `sangsakala-admin` untuk mem-bypass limitasi kripto Edge (Resolusi Isu C). |
| **requireAuth** | Middleware Hono, cek `Authorization: Bearer <token>` | Inject `c.set("user", payload)` |
| **requireRole()** | Guard role: `master`/`admin` selalu bypass | Diterapkan di `POST /auth/force-logout-all` |

---

### 3.2 Alur Antrean Foto Scorecard (Queue / Runner Upload Flow)

```mermaid
sequenceDiagram
    autonumber
    actor Runner as 🏃 Runner Lapangan
    participant API as POST /queue/upload
    participant AuthV as verifyRunnerAccess()
    participant DB as PostgreSQL
    participant FS as lib/storage.ts (Bun.write)
    participant Socket as sangsakala-socket

    Runner->>API: POST /queue/upload (Multipart Binary atau JSON Base64)
    API->>API: Deteksi Content-Type: multipart/form-data atau application/json
    API->>API: Parse body — ekstrak: idPeserta, kategori, tahapan, file

    API->>AuthV: verifyRunnerAccess(c, data.pin)
    AuthV->>AuthV: 1. Cek Bearer JWT (Authorization header)
    AuthV->>AuthV: 2. Cek MASTER_PIN env
    AuthV->>AuthV: 3. Cek PIN_RUNNER env
    AuthV->>DB: 4. SELECT panitia_users WHERE role IN (runner, runner_admin, master)
    AuthV-->>API: { authorized: true, runnerName, isRunnerAdmin }

    API->>DB: getActiveEvent() → SELECT app_settings WHERE key = "active_event_slug"
    API->>DB: SELECT events WHERE slug = activeSlug
    API->>DB: SELECT event_categories WHERE eventId = event.id AND slug = kategori
    API->>DB: SELECT participants WHERE uniqueId = idPeserta AND eventId = event.id

    alt Peserta Belum Terdaftar (dadakan)
        API->>DB: INSERT participants (uniqueId, eventId, orderId="MANUAL", name=namaPeserta)
    end

    API->>FS: saveBinaryFile("scorecards", safeFileName, buffer, mimeType)
    Note over FS: Bun.write(targetPath, buffer) → /uploads/scorecards/timestamp_filename.jpg
    FS-->>API: { filePath, relativeUrl: "/uploads/scorecards/...", size }

    API->>DB: INSERT score_queue { eventId, participantId, categoryId, tahapan, localPhotoPath, status: "PENDING", runnerName }
    DB-->>API: queueItem (dengan id UUID)

    API--)Socket: fetch(SOCKET_URL/clear-cache, { kategori }) [fire-and-forget, .catch(()=>{})]
    Note over Socket: API tidak await respons socket. Gagal socket tidak gagalkan request.

    API->>DB: INSERT activity_logs { action: "runner_upload", userName, ipAddress, detail: { ... } }

    API-->>Runner: 200 { success: true, id: queueItem.id, photoUrl }
```

> [!NOTE]
> **Dual Format Upload**: Endpoint mendukung `multipart/form-data` (binary, 33% lebih hemat bandwidth) maupun `application/json` dengan `fileBase64`. Deteksi otomatis via `Content-Type` header.

---

### 3.3 Alur Validasi Skor FESPATI (Score Input Flow)

Ini adalah alur paling kompleks dan krusial. Melibatkan kalkulasi multi-rambahan, penulisan ke 3 tabel sekaligus, dan 2 trigger eksternal.

```mermaid
sequenceDiagram
    autonumber
    actor DE as 💻 Operator Data-Entry
    participant API as POST /scores/input
    participant Auth as verifyDataEntryAccess()
    participant Scoring as lib/scoring.ts
    participant DB as PostgreSQL
    participant Cache as scores/cache.ts (viewerCache)
    participant Socket as sangsakala-socket

    DE->>API: POST /scores/input { pin, idPeserta, kategori, tahapan, rambahans: [...] }
    API->>API: Zod parse inputScoreSchema
    API->>Auth: verifyDataEntryAccess(c, data.pin)
    Note over Auth: Priority: 1) Bearer JWT → 2) MASTER_PIN → 3) bcrypt DB lookup
    Auth-->>API: { authorized: true, name: "Nama Wasit" }

    API->>API: Normalize data.tahapan → tahap ("KUALIFIKASI" | "ELIMINASI" | "ADUAN - ...")
    API->>API: Build rambahansToProcess[] (single atau multi-batch)
    API->>DB: getActiveEvent() → resolve event
    API->>DB: SELECT event_categories WHERE eventId AND slug = kategori
    API->>DB: SELECT participants WHERE uniqueId = idPeserta AND eventId = event.id

    loop Untuk setiap rambahan dalam rambahansToProcess
        API->>Scoring: calculateRambahanScores(item.scores)
        Note over Scoring: parseArrow() per nilai: "+" → {val:6, isPlus:true}, "6"→{is6}, "M"→{val:0}
        Scoring-->>API: { total, jmlPlus, jml6, jml5, numericScores }

        API->>DB: SELECT score_records WHERE participantId, categoryId, tahap, rambahanNumber (cek edit?)
        API->>DB: DELETE score_records WHERE (kondisi di atas) — hapus jika ada
        API->>DB: INSERT score_records { participantId, eventId, categoryId, tahap, rambahanNumber, scores, total, jml5, jml6, jmlPlus }

        alt isEdit = true (skor sudah ada sebelumnya)
            API->>DB: INSERT activity_logs { action: "edit_score", previousScores, previousTotal, newScores, newTotal }
        else isEdit = false (skor baru)
            API->>DB: INSERT activity_logs { action: "input_score" }
        end
    end

    API->>DB: UPDATE score_queue SET status="DONE", dataEntryName, scores, completedAt WHERE id=queueId

    Note over API,DB: Seluruh mutasi di bawah dibungkus dalam db.transaction(async (tx) => ...)
    alt Tahap = ADUAN (head-to-head match)
        API->>DB: SELECT aduan_matches WHERE categoryId, round = aduanRoundName, (partA OR partB) = participantId
        API->>DB: SELECT SUM(score_records.total), SUM(jml_plus), SUM(jml10..jml1) [Agregat Kumulatif Seluruh Rambahan Aktif]
        API->>Scoring: compareAduanTieBreaker(scoreA, scoreB, targetFaceType)
        Note over API: Dynamic Winner Switching: Jika skor R2 membalikkan total, winnerId otomatis beralih
        API->>DB: UPDATE aduan_matches SET scoreA/scoreB, winnerId, status ("ONGOING" jika baru 1 atlet, "DONE" jika selesai)
        opt Match berstatus DONE dan pemenang definitif
            API->>DB: autoAdvanceAduanBracket(categoryId, matchNumber, winnerId, loserId, tx)
            Note over DB: Otomatis isi participantA/B di match babak selanjutnya; Semifinal memajukan pemenang ke Final Emas dan atlet kalah ke Juara 3
        end
    else Tahap = KUALIFIKASI atau ELIMINASI
        API->>API: updateCategoryRankings(eventId, categoryId, tahap, cutoffQuota)
        Note over API: Lihat Section 3.3.a di bawah untuk detail
    end

    API->>Cache: invalidateViewerCache(category.slug)
    Note over Cache: Hapus semua key di viewerCache Map yang cocok dengan slug kategori ini

    API--)Socket: fetch(SOCKET_URL/clear-cache, { kategori }) [fire-and-forget]
    Note over Socket: Socket server receive → broadcast "livescore_updated" ke semua viewer

    API-->>DE: 200 { success: true, processedRambahans: [...], totalRambahan }
```

#### 3.3.a Detail `updateCategoryRankings()` — Engine Klasemen FESPATI

Fungsi ini dieksekusi setiap kali ada skor baru masuk. Ini adalah implementasi penuh hierarki tie-breaker FESPATI:

```
[Langkah 1] Agregasi Score Records
SELECT participantId,
       SUM(total) AS totalSkor,
       SUM(jml_plus) AS totalPlus,
       SUM(jml6) AS total6,
       SUM(jml5) AS total5
FROM score_records
WHERE eventId = X AND categoryId = Y AND tahap = Z
GROUP BY participantId
ORDER BY SUM(total) DESC,
         SUM(jml_plus) DESC,   ← Tie-breaker 1: jumlah '+'
         SUM(jml6) DESC,       ← Tie-breaker 2: jumlah 6
         SUM(jml5) DESC        ← Tie-breaker 3: jumlah 5

[Langkah 2] Preserve Shoot-off Results
SELECT * FROM rankings WHERE eventId, categoryId, tahap
→ Simpan ke existingMap<participantId, ranking>

[Langkah 3] Bersihkan Ranking Lama
DELETE FROM rankings WHERE eventId, categoryId, tahap

[Langkah 4] Sort JavaScript dengan Shoot-off Awareness
records.sort() dengan prioritas:
  1. totalSkor DESC
  2. totalPlus DESC
  3. total6 DESC
  4. total5 DESC
  5. Jika seri & keduanya sudah shootoff → pertahankan rank definitif (dari existingMap)
  6. Jika seri & salah satu sudah shootoff → yang sudah shootoff naik

[Langkah 5] Deteksi Tied Pairs & needsShootoff
isTied = true jika skor persis sama dengan peserta sebelum/sesudah dalam list

[Langkah 6] Batch INSERT Rankings (Single Multi-Row Query)
INSERT INTO rankings (eventId, categoryId, participantId, tahap,
                      totalSkor, jmlPlus, jml6, jml5, rank,
                      needsShootoff, isShootoffDone, ...)
VALUES (...), (...), (...) — Semua sekaligus
```

> [!IMPORTANT]
> **Shoot-off Preservation**: Jika ada dua peserta dengan skor identik dan salah satunya sudah menyelesaikan shoot-off, urutan definitif shoot-off **tidak akan terganggu** meskipun ada peserta lain yang menginput skor baru. Ini diimplementasikan dengan membaca `isShootoffDone`/`isShootoffWinner` dari `existingMap`.

---

### 3.4 Alur Alokasi G-BT (Gelombang-Bantalan-Target)

G-BT adalah sistem nomor posisi lapangan yang diassign ke setiap peserta. Proses ini sepenuhnya otomatis dengan override manual.

```mermaid
flowchart TD
    A["Admin: POST /admin/gbt/generate\n{ categoryId }"] --> B["autoPackCategoryGBT(categoryId)"]
    B --> C{"category.isOfficial?"}
    C -- Ya --> D["UPDATE participant_categories SET gbtKualLabel='-', gelombangKual=NULL\n→ Official/pendamping tidak punya posisi G-BT"]
    C -- Tidak --> E["SELECT participant_categories\nWHERE categoryId AND paymentStatus='LUNAS'\nORDER BY paymentSeq, paymentVerifiedAt, createdAt"]
    E --> F["Scan manual overrides\n(isGbtKualManual = true)\n→ Daftarkan ke occupiedSlots Set"]
    F --> G["Loop setiap peserta yang BUKAN manual"]
    G --> H["calculateSlot(slotIndex, startGelombang, startBantalan, maxBantalan, targetPerBantalan)"]
    H --> I{"slot.label ada di occupiedSlots?"}
    I -- Ya --> J["slotIndex++\nCari slot berikutnya"]
    J --> H
    I -- Tidak --> K["occupiedSlots.add(slot.label)\nUPDATE participant_categories SET gelombangKual, bantalanKual, targetKual, gbtKualLabel\nWHERE id = pCat.id"]
    K --> L["slotIndex++\nassignedCount++"]
    L --> G
    G -- Selesai --> M["Return assignedCount"]
```

**`calculateSlot()` — Algoritma Posisi Lapangan:**

```typescript
// Input: index urut peserta (0-based), parameter konfigurasi kategori
// Output: { gelombang, bantalan, target ("A"/"B"/"C"), label "G-B-T" }

capacityPerGelombang = maxBantalan × targetPerBantalan
gelombang = startGelombang + Math.floor(index / capacityPerGelombang)
remainder = index % capacityPerGelombang
bantalan  = startBantalan + Math.floor(remainder / targetPerBantalan)
target    = TARGET_LETTERS[remainder % targetPerBantalan]  // ["A","B","C"...]
```

**Contoh nyata** (kategori dengan `startGelombang=1, startBantalan=1, maxBantalan=10, targetPerBantalan=3`):
- index 0 → Gelombang 1, Bantalan 1, Target A → label `1-1A`
- index 1 → G1, B1, B → `1-1B`
- index 2 → G1, B1, C → `1-1C`
- index 3 → G1, B2, A → `1-2A`
- index 29 → G1, B10, C → `1-10C`
- index 30 → G2, B1, A → `2-1A` (melewati gelombang)

---

### 3.5 Alur Live Score Viewer dengan SingleFlight + Cache

Alur ini menunjukkan bagaimana `GET /scores/viewer/:categorySlug` melindungi PostgreSQL dari *Thundering Herd* saat ratusan penonton me-refresh bersamaan.

```mermaid
flowchart TD
    A["GET /scores/viewer/:categorySlug\n?event=slug"] --> B["Resolve targetEvent\n(dari query param atau getActiveEvent())"]
    B --> C["Buat cacheKey: 'eventSlug:categorySlug'"]
    C --> D{"viewerCache.get(cacheKey)\nDan timestamp < VIEWER_CACHE_TTL (3s)?"}
    D -- HIT --> E["Return cached.data (RAM, sub-1ms)"]
    D -- MISS --> F["viewerSingleFlight.do(cacheKey, async () => {...})"]

    subgraph SingleFlight ["⚡ SingleFlight Deduplication Layer"]
        F --> G{"inFlight.has(cacheKey)?"}
        G -- "Ada (request lain sedang proses)" --> H["Return existing Promise\n(piggyback, 0 DB query tambahan)"]
        G -- "Belum ada" --> I["Buat Promise baru\ninFlight.set(cacheKey, promise)"]
        I --> J["Cek cache lagi (double-check)"]
        J --> K["Query PostgreSQL:\n1. Resolve category\n2. Multi-Event Isolation check\n3. Fallback ke kategori pertama jika UUID dari event lain"]
    end

    K --> L["Query data lengkap kategori:\n• Semua kategori event (categoryList untuk switcher)\n• Rankings KUALIFIKASI + ELIMINASI\n• Score records per rambahan\n• aduan_matches untuk bracket\n• participantCategories untuk G-BT info"]
    L --> M["viewerCache.set(cacheKey, { data, timestamp: Date.now() })"]
    M --> N["inFlight.delete(cacheKey)\n(via .finally() dalam Promise)"]
    N --> O["Return responseData ke semua requestor concurrent"]
    O --> E
```

> [!IMPORTANT]
> **Jaminan SingleFlight**: Tidak peduli berapa banyak browser yang request `GET /scores/viewer/u9-pa?event=selekcab` **pada milidetik yang sama**, hanya **1 query** yang menyentuh PostgreSQL. Semua request lain "menumpang" pada Promise pertama melalui `inFlight.get(key)`.

**Multi-Event Isolation di Viewer:**

```typescript
// Kasus: UUID kategori dari event A dikirim ke viewer event B
if (isUuid && targetEvent) {
  // Coba cari di targetEvent
  category = await db.query.eventCategories.findFirst({
    where: and(eq(eventCategories.id, categorySlug), eq(eventCategories.eventId, targetEvent.id))
  });
  // Jika tidak ditemukan (UUID dari event lain), cari berdasarkan slug-nya di targetEvent
  if (!category) {
    const foreignCat = await db.query.eventCategories.findFirst({ where: eq(eventCategories.id, categorySlug) });
    if (foreignCat) {
      category = await db.query.eventCategories.findFirst({
        where: and(eq(eventCategories.slug, foreignCat.slug), eq(eventCategories.eventId, targetEvent.id))
      });
    }
  }
}
// Fallback ultimate: ambil kategori pertama dari targetEvent (diurutkan kanonikal)
// → TIDAK PERNAH mereturn data dari event lain
```

---

### 3.6 Alur Trigger ke `sangsakala-socket` dan `sangsakala-wabot`

#### Trigger ke Socket (fire-and-forget)

Setiap kali data skor berubah, API **wajib** memicu socket agar viewer real-time mendapat sinyal refresh. Ada dua helper yang tersedia:

```typescript
// Cara 1 — Langsung di handler (queue.ts & scores/input.ts)
fetch(`${SOCKET_URL}/clear-cache`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-socket-secret": process.env.SOCKET_SECRET,
  },
  body: JSON.stringify({ kategori: data.kategori }),
}).catch(() => {}); // Fire-and-forget: kegagalan socket TIDAK menggagalkan API response

// Cara 2 — Via helper (admin/_helpers.ts)
notifyViewerRealtime(categorySlug);         // invalidateCache + fetch socket
notifySocketLiveScore(kategoriSlug);        // fetch socket saja (async)
```

> **⚠️ Penting**: Semua trigger ke socket menggunakan `.catch(() => {})` atau `try-catch` dengan `// Ignore socket error in background`. Ini disengaja — kegagalan socket tidak boleh membuat response API ke operator menjadi error.

#### Trigger ke WhatsApp Bot (`lib/wabot.ts`)

```typescript
// Dipanggil dari: payments.ts (approve pembayaran), admin/broadcast.ts
export async function sendWhatsAppMessage(nomor: string, pesan: string): Promise<boolean>

// Normalisasi nomor:
// - Jika format @g.us (grup WA) → pertahankan apa adanya
// - Jika awalan 0 → ganti dengan 62
// - Strip karakter non-angka

// Guard lokal:
// - DISABLE_WABOT=true atau WABOT_URL="disabled" → log mock saja, return true
// - Nomor < 9 digit → log warning, return false

// Produksi:
// POST {wabotUrl} dengan header x-api-key
// Body: { nomor: cleanNumber, pesan }
```

---

## 🗄️ 4. Skema Database (Drizzle ORM + PostgreSQL 16)

### 4.1 Diagram Relasi Entitas (ERD)

```mermaid
erDiagram
    events ||--o{ event_categories : "1 event → banyak kategori"
    events ||--o{ participants : "1 event → banyak peserta"
    events ||--o{ score_queue : "isolasi per event"
    events ||--o{ score_records : "isolasi per event"
    events ||--o{ rankings : "isolasi per event"
    events ||--o{ aduan_matches : "isolasi per event"
    events ||--o{ generated_documents : "arsip dokumen"
    events ||--o{ activity_logs : "opsional (bisa null)"
    events ||--o{ panitia_users : "opsional (null = global admin)"

    participants ||--o{ participant_categories : "satu peserta → banyak kategori"
    event_categories ||--o{ participant_categories : "satu kategori → banyak peserta"
    event_categories ||--o{ score_queue : "foto per kategori"
    event_categories ||--o{ score_records : "skor per kategori"
    event_categories ||--o{ rankings : "klasemen per kategori"
    event_categories ||--o{ aduan_matches : "bagan per kategori"
    event_categories ||--o{ generated_documents : "opsional"

    participants ||--o{ score_queue : "foto peserta tertentu"
    participants ||--o{ score_records : "skor peserta"
    participants ||--o{ rankings : "peringkat peserta"
    participants ||--o{ aduan_matches : "sebagai A atau B"

    panitia_users ||--o{ activity_logs : "user mana yang beraksi"

    app_settings {
        text key PK
        jsonb value
        timestamp updated_at
    }
```

### 4.2 Detail 13 Tabel

#### `events` — Multi-Event Tenant
```
PK: uuid id
• slug (unique)       ← "indonesia-horsebow-competition-2026"
• name, dateStart, dateEnd, venue
• status             ← draft | active | finished | archived
• config (jsonb)     ← rekening bank, kontak admin, maintenance mode, timeline
```

#### `event_categories` — Konfigurasi Penuh per Kategori per Event
```
PK: uuid id
FK: eventId → events.id (CASCADE DELETE)
• slug (unique per event), name
• startGelombang, startBantalan, maxBantalan, targetPerBantalan  ← G-BT Kualifikasi
• arrowKualifikasi, arrowEliminasi, arrowAduan                   ← Jumlah panah per babak
• rambahanKualifikasi, rambahanEliminasi, rambahanAduan          ← Jumlah rambahan
• quotaKualifikasi, quotaEliminasi, quotaAduan                   ← Kuota kelolosan
• showKualifikasi, showEliminasi, showAduan (boolean)            ← Kontrol tab live viewer
• isOfficial (boolean)                                           ← Kategori Official/pendamping
• startBantalanEliminasi, maxBantalanEliminasi, ...              ← G-BT Eliminasi
• kuotaEliminasi, isEliminasiLocked                             ← Status publish eliminasi
• penilaianAduan, ..., isAduanLocked, aduanRoundsConfig (jsonb) ← G-BT & Scoring Aduan
• price                                                          ← Harga pendaftaran
```

#### `participants` — Biodata Atlet
```
PK: uuid id
• uniqueId (text, unique global)  ← "P-BAEELZ" — ID pendek yang dipakai runner & data-entry
FK: eventId → events.id (CASCADE DELETE)
• orderId, name, email, whatsapp
• kontingen, asalSekolah, nisn, noKta, birthDate, ageAtEvent
• gender (L/P), provinsi, kabupatenKota
• koordinator* (nama, WA, email, klub, provinsi, kab)
• registrationType (Individu | Kolektif)
• totalPrice, isFreeBypass, fotoUrl
```

#### `participant_categories` — Junction Table (Relasi M-N Participants × Categories)
```
PK: uuid id
FK: participantId → participants.id (CASCADE)
FK: categoryId   → event_categories.id (CASCADE)

• paymentStatus (PENDING | MENUNGGU_VALIDASI | LUNAS | DITOLAK | REVISI_BUKTI)
• paymentSeq (nomor urut lunas, untuk ordering G-BT auto)
• paymentVerifiedAt, buktiUrl, isFreePass
• hadir (boolean), fotoAbsenUrl, certificateNumber

• G-BT Kualifikasi: gelombangKual, bantalanKual, targetKual, gbtKualLabel, isGbtKualManual
• G-BT Eliminasi:   isPassEliminasi, gelombangElim, bantalanElim, targetElim, gbtElimLabel, isGbtElimManual
• Aduan:            isPassAduan, seedAduan, gelombangAduan, bantalanAduan, targetAduan, gbtAduanLabel, juaraLabel
```

#### `score_queue` — Antrean Foto Scorecard dari Runner
```
PK: uuid id
FK: eventId, participantId, categoryId (CASCADE)
• tahapan (text)          ← "KUALIFIKASI - Rambahan 3" atau "KOREKSI Admin Runner R2"
• arrowCount, photoUrl, localPhotoPath, fileName
• runnerName, dataEntryName
• status (PENDING | DONE)
• scores (text[])         ← Diisi oleh data-entry setelah transkripsi
• jml5, jml6, jmlPlus, totalRambahan
• gasSynced (always false — GAS dinonaktifkan)
• createdAt, completedAt
```

#### `score_records` — Skor Per Rambahan (Arsip Immutable)
```
PK: uuid id
FK: participantId, eventId, categoryId (CASCADE)
• tahap (text)            ← "KUALIFIKASI" | "ELIMINASI" | "ADUAN - Quarter Final"
• rambahanNumber (int)    ← 1, 2, 3, ..., n
• scores (text[])         ← ["+", "6", "5", "4", "M"] — array anak panah
• total (int)             ← Jumlah poin rambahan ini
• jml5, jml6, jmlPlus    ← Counter tie-breaker
• photoUrl

INDEX idx_score_records_lookup   ON (eventId, categoryId, tahap) ← Query kalkulasi ranking
INDEX idx_score_records_participant ON (participantId)
UNIQUE uq_participant_rambahan ON (participantId, categoryId, tahap, rambahanNumber) ← Mencegah duplikasi
```

#### `rankings` — Klasemen Otomatis (Dihitung Ulang Setiap Input Skor)
```
PK: uuid id
FK: eventId, categoryId, participantId (CASCADE)
• tahap
• totalSkor, jmlPlus, jml6, jml5  ← Akumulasi dari semua rambahan
• rank (int)
• needsShootoff (boolean)          ← True jika ada seri yang belum diselesaikan
• shootoffScore, shootoffClosest, shootoffNotes, isShootoffDone, isShootoffWinner

INDEX idx_rankings_cat_stage      ON (categoryId, tahap, rank)  ← Query leaderboard
INDEX idx_rankings_participant     ON (participantId)
```

#### `aduan_matches` — Bagan Eliminasi Head-to-Head
```
PK: uuid id
FK: eventId, categoryId (CASCADE)
FK: participantAId, participantBId, winnerId → participants.id (nullable FK)
• round ("Babak 1/16", "Quarter Final", "Semifinal", "Perebutan Medali Perunggu", "Grand Final")
• matchNumber, slotLabel
• gelombang, bantalan, targetFaceA, targetFaceB
• scoreA, scoreB (aggregate score aduan)
• shootoffScoreA, shootoffScoreB, shootoffClosest ("A"|"B")
• status (PENDING | ONGOING | DONE | BYE)
```

#### `panitia_users` — Akun & PIN Panitia
```
PK: uuid id
FK: eventId → events.id (null = global admin)
• name, pinHash (bcrypt), role (master|runner|data-entry|absen|validasi|runner_admin)
• status (active | inactive)
```

#### `activity_logs` — Audit Trail
```
PK: uuid id
FK: eventId → events.id (nullable)
FK: userId → panitia_users.id (nullable)
• userName, action ("login"|"runner_upload"|"input_score"|"edit_score"|"validate_payment"|...)
• detail (jsonb)      ← Payload lengkap: before/after values untuk edit_score
• ipAddress
```

#### `app_settings` — Konfigurasi Global
```
PK: text key          ← "active_event_slug"
• value (jsonb)       ← Nilai konfigurasi (bisa string, object, array)
• updatedAt
```

#### `gas_sync_log` — [ARSIP] Log Sinkronisasi Google Sheets (Tidak Aktif)
```
• action, payload (jsonb), status (PENDING|DONE|FAILED)
• retryCount, errorMsg, createdAt, lastTried
```

#### `generated_documents` — Riwayat Cetak PDF
```
FK: eventId, categoryId
• type (scoring_sheet | sertifikat | etiket)
• tahap, filterValue (gelombang/babak), filePath, driveUrl
• generatedBy
```

---

## ⚡ 5. Implementasi SingleFlight & Connection Pool

### 5.1 `SingleFlight<T>` — Anti-Thundering Herd

File: [`src/lib/singleFlight.ts`](file:///d:/Baelz/Unduhan/Fespati%20Stuff/Sangsakala/sangsakala-api/src/lib/singleFlight.ts)

```typescript
export class SingleFlight<T> {
  private inFlight = new Map<string, Promise<T>>();

  async do(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;             // ← PIGGYBACK: return Promise yang sama

    const promise = fn().finally(() => {
      this.inFlight.delete(key);              // ← Cleanup setelah Promise selesai/gagal
    });

    this.inFlight.set(key, promise);
    return promise;
  }
}
```

**Cara penggunaan di `viewer.ts`:**

```typescript
// Instance dibuat 1x di module level (persistent selama server hidup)
const viewerSingleFlight = new SingleFlight<any>();

// Di dalam handler:
const responseData = await viewerSingleFlight.do(cacheKey, async () => {
  // Kode ini hanya dieksekusi SATU KALI per cacheKey yang sedang in-flight
  // ... heavy DB queries ...
});
```

**Skenario Thundering Herd (100 request bersamaan):**

```
t=0ms: Request #1 masuk → inFlight.get("selekcab:u9-pa") = undefined
       → Buat Promise baru → inFlight.set("selekcab:u9-pa", promise)
       → Mulai query PostgreSQL

t=1ms: Request #2-#100 masuk → inFlight.get("selekcab:u9-pa") = Promise (ada!)
       → Return Promise yang SAMA (99 request "menumpang")

t=8ms: PostgreSQL selesai → .finally() dipanggil → inFlight.delete("selekcab:u9-pa")
       → Semua 100 request mendapat hasil BERSAMAAN
       → Hanya 1 query yang menyentuh database!
```

### 5.2 In-Memory Viewer Cache — Micro-Cache 3 Detik

File: [`src/routes/scores/cache.ts`](file:///d:/Baelz/Unduhan/Fespati%20Stuff/Sangsakala/sangsakala-api/src/routes/scores/cache.ts)

```typescript
export const viewerCache = new Map<string, { data: any; timestamp: number }>();
export const VIEWER_CACHE_TTL = 3 * 1000; // 3 detik

// Cache Key Format: "eventSlug:categorySlug"
// Contoh: "selekcab-garut-2026:u9-pa"
```

**Dua mekanisme cache yang bekerja bersamaan:**

| Situasi | Mekanisme | Hasil |
|:---|:---|:---|
| **Ada skor baru masuk** | `invalidateViewerCache()` dipanggil langsung → hapus cache → sinyal WS ke viewer | Viewer langsung refresh, data selalu fresh |
| **Tidak ada update skor (sela-sela rambahan)** | Cache TTL 3 detik melayani ratusan request browser penonton | PostgreSQL tidak kena beban, CPU rendah |

**`invalidateViewerCache()` — Pattern Pencocokan Partial Key:**

```typescript
export function invalidateViewerCache(categorySlug?: string, eventSlug?: string) {
  if (categorySlug) {
    const key = categorySlug.toLowerCase().trim();
    // Hapus entry yang cocok dengan pattern "eventSlug:categorySlug"
    // Tanpa tahu eventSlug spesifiknya → hapus semua variant
    for (const k of viewerCache.keys()) {
      if (k === key || k.endsWith(`:${key}`)) {
        viewerCache.delete(k);
      }
    }
  } else {
    viewerCache.clear(); // Hapus semua (saat switch event global)
  }
}
```

### 5.3 PostgreSQL Connection Pool (`db/index.ts`)

File: [`src/db/index.ts`](file:///d:/Baelz/Unduhan/Fespati%20Stuff/Sangsakala/sangsakala-api/src/db/index.ts)

```typescript
const connectionString = process.env.DATABASE_URL || "postgresql://...";
export const queryClient = postgres(connectionString);
export const db = drizzle(queryClient, { schema });
```

> [!NOTE]
> **Catatan Pool**: `postgres.js` secara default mengelola connection pool sendiri. Berdasarkan dokumen arsitektur sistem (`STATUS_PROYEK_DAN_ARSITEKTUR_2026.md` Bagian 8A), konfigurasi pool yang direkomendasikan untuk produksi adalah `max: 25-30` dengan `idle_timeout: 15`. Konfigurasi ini diset via query string di `DATABASE_URL` atau di environment terpisah. Kode saat ini menggunakan default `postgres.js` — jika beban tinggi, tambahkan: `postgres(connectionString, { max: 30, idle_timeout: 15 })`.

---

## 🛡️ 6. Mekanisme Proteksi & Keamanan

| Lapisan | Implementasi | Detail |
|:---|:---|:---|
| **Rate Limiter** | `rateLimit.ts` — in-memory sliding window | Auth routes: max 10 req/menit/IP; Register: 15 req/menit/IP |
| **JWT Auth** | `middleware/jwt.ts` — `requireAuth` | Semua `/admin/*` route dilindungi. JWT expire 4 jam. |
| **Role Guard** | `requireRole(...allowedRoles)` | `master`/`admin` selalu lolos. Role lain harus match. |
| **PIN bcrypt Cache** | `pinVerificationCache` di `auth.ts` | Cache 5 menit agar bcrypt tidak dipanggil setiap request |
| **Socket Secret** | Header `x-socket-secret` di setiap call ke `/clear-cache` | Mencegah pihak luar spam-trigger socket |
| **WA API Key** | Header `x-api-key` ke `wabot` | Mencegah pihak luar blast WA |
| **Audit Trail** | INSERT ke `activity_logs` di setiap aksi sensitif | login, runner_upload, input_score, edit_score, validate_payment |
| **IP Logging** | Diambil dari `x-forwarded-for` / `cf-connecting-ip` | Konsisten dengan Nginx reverse proxy & Cloudflare |
| **Isolasi Multi-Event** | `getActiveEvent()` + strict `eventId` filter di semua query | Data turnamen tidak bocor antar event |

---

## 🔗 7. Dependency Graph Antar Modul (Internal)

```mermaid
flowchart LR
    IDX[src/index.ts]
    IDX --> AUTH[routes/auth.ts]
    IDX --> QUEUE[routes/queue.ts]
    IDX --> SCORES[routes/scores/index.ts]
    IDX --> PAY[routes/payments.ts]
    IDX --> ABSEN[routes/absen.ts]
    IDX --> ADMIN[routes/admin.ts]
    IDX --> REG[routes/register.ts]

    SCORES --> INPUT[scores/input.ts]
    SCORES --> VIEWER[scores/viewer.ts]
    SCORES --> STAGR[scores/stages.ts]
    SCORES --> CACHE[scores/cache.ts]

    ADMIN --> SETS[admin/settings.ts]
    ADMIN --> PARTS[admin/participants.ts]
    ADMIN --> GBTK[admin/gbt-kualifikasi.ts]
    ADMIN --> GBTE[admin/gbt-eliminasi.ts]
    ADMIN --> GBTA[admin/gbt-aduan.ts]
    ADMIN --> STG[admin/stages.ts]
    ADMIN --> SHOFF[admin/shootoff.ts]
    ADMIN --> USERS[admin/users.ts]
    ADMIN --> BROAD[admin/broadcast.ts]
    ADMIN --> STATS[admin/stats.ts]

    QUEUE --> STORAGE[lib/storage.ts]
    QUEUE --> HELPER[admin/_helpers.ts]
    INPUT --> SCORING[lib/scoring.ts]
    INPUT --> CACHE
    VIEWER --> CACHE
    VIEWER --> SFLIGHT[lib/singleFlight.ts]
    VIEWER --> CATORD[lib/categoryOrder.ts]
    VIEWER --> ADUANP[lib/aduanPlan.ts]

    AUTH --> JWT_LIB[lib/jwt.ts]
    JWT_LIB --> REDIS[lib/redis.ts]
    AUTH --> RATELIMIT[middleware/rateLimit.ts]

    GBTK --> GBT_LIB[lib/gbt.ts]
    GBTE --> GBT_LIB
    GBTA --> ADUANP

    PAY --> WABOT_LIB[lib/wabot.ts]
    BROAD --> WABOT_LIB
    BROAD --> BCASTTPL[lib/broadcastTemplates.ts]

    HELPER --> CACHE
    HELPER --> REDIS

    INPUT --> HELPER
    QUEUE --> HELPER
    SETS --> HELPER

    QUEUE --> GAS_WORKER[workers/gas-sync.worker.ts]
    INPUT --> GAS_WORKER
    Note1([GAS Worker: NO-OP])
    GAS_WORKER -.-> Note1

    AUTH --> DB[db/index.ts]
    INPUT --> DB
    QUEUE --> DB
    VIEWER --> DB
    HELPER --> DB
    GBT_LIB --> DB
```

---

## 🚨 8. Sistem Invariants yang Harus Dijaga

> [!CAUTION]
> Berikut adalah aturan yang **TIDAK BOLEH** dilanggar saat modifikasi kode `sangsakala-api`:

1. **Hierarki Tie-Breaker FESPATI di `updateCategoryRankings()`**: Urutan sort di JavaScript setelah SQL aggregate **WAJIB** mengikuti: `totalSkor DESC → jmlPlus DESC → jml6 DESC → jml5 DESC`. Mengubah urutan ini akan merusak klasemen seluruh turnamen.

2. **`parseArrow("+")` mengembalikan `{ val: 6, isPlus: true, is6: false }`**: Inner Bullseye `+` bernilai 6 poin tetapi **tidak masuk hitungan `is6`**. Keduanya bersaing sebagai tie-breaker terpisah (`jmlPlus` lebih tinggi prioritasnya dari `jml6`).

3. **`invalidateViewerCache()` WAJIB dipanggil sebelum trigger socket**: Urutan harus cache-invalidation dulu, baru socket trigger. Jika terbalik, viewer akan mengambil data lama dari cache saat menerima sinyal WebSocket.

4. **Pembersihan Dual-Write GAS**: Seluruh pemanggilan `enqueueGasSync()` telah dicabut dari semua route handler API (`queue`, `payments`, `register`, `absen`, `sync`). Jangan pernah menambahkan kembali pemanggilan atau mekanisme sinkronisasi ke Google Apps Script/Sheets.

5. **`getActiveEvent()` selalu melalui `app_settings`**: Jangan pernah hardcode slug event. Selalu gunakan `getActiveEvent()` atau `getActiveEventSlug()` dari `admin/_helpers.ts`.

6. **Batch INSERT untuk rankings**: Fungsi `updateCategoryRankings()` menggunakan satu `db.insert(rankings).values(newRankingsBatch)` untuk semua peserta sekaligus — ini jauh lebih cepat dari loop individual. Jangan diganti dengan loop N-INSERT.

7. **Socket trigger adalah fire-and-forget**: Kegagalan `fetch` ke socket **TIDAK BOLEH** menggagalkan response API ke operator. Selalu akhiri dengan `.catch(() => {})`.

---

*Dokumen ini dihasilkan dari analisis kode sumber aktual `sangsakala-api` pada 25 September 2026.*

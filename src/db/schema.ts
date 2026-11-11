import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  boolean,
  timestamp,
  jsonb,
  date,
  index,
  unique,
  numeric,
} from "drizzle-orm/pg-core";

// ==========================================
// 1. EVENTS (Multi-Event)
// ==========================================
export const events = pgTable("events", {
  id: uuid("id").defaultRandom().primaryKey(),
  slug: text("slug").notNull().unique(), // "indonesia-horsebow-competition-2026"
  name: text("name").notNull(),
  dateStart: date("date_start"),
  dateEnd: date("date_end"),
  venue: text("venue"),
  status: text("status").notNull().default("active"), // draft | active | finished | archived
  config: jsonb("config"), // rekening, kontak admin, dll
  // Konfigurasi KTA & Metode Pembayaran per Event
  ktaRequirement: text("kta_requirement").notNull().default("NOT_REQUIRED"), // REQUIRED | HYBRID | NOT_REQUIRED
  paymentMethod: text("payment_method").notNull().default("MANUAL"), // PAYMENT_GATEWAY | HYBRID | MANUAL
  evaluationTagLabel: text("evaluation_tag_label"), // e.g. "SELEKCAB", "PELATDA"
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 2. EVENT CATEGORIES (Kategori per Event)
// ==========================================
export const eventCategories = pgTable("event_categories", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "cascade" })
    .notNull(),
  slug: text("slug").notNull(), // "u9-pa", "dewasa-pi"
  name: text("name").notNull(), // "U9 Putra", "Dewasa Putri"
  /** @deprecated Sisa migrasi GAS v1. Sistem Gen-2 100% PostgreSQL 16 SSOT */
  spreadsheetId: text("spreadsheet_id"),

  // Konfigurasi Lapangan (G-BT)
  startGelombang: integer("start_gelombang").notNull().default(1),
  startBantalan: integer("start_bantalan").notNull().default(1),
  maxBantalan: integer("max_bantalan").notNull().default(10),
  targetPerBantalan: integer("target_per_bantalan").notNull().default(3), // A, B, C

  // Konfigurasi Format Pertandingan
  arrowKualifikasi: integer("arrow_kualifikasi").notNull().default(6),
  arrowEliminasi: integer("arrow_eliminasi").notNull().default(6),
  arrowAduan: integer("arrow_aduan").notNull().default(3),
  rambahanKualifikasi: integer("rambahan_kualifikasi").notNull().default(6),
  rambahanEliminasi: integer("rambahan_eliminasi").notNull().default(6),
  rambahanAduan: integer("rambahan_aduan").notNull().default(5),

  // Kuota Kelolosan
  quotaKualifikasi: integer("quota_kualifikasi"),
  quotaEliminasi: integer("quota_eliminasi").default(32),
  quotaAduan: integer("quota_aduan").default(16),

  // Kontrol Visibilitas Tab / Stage Lock (Live Score Viewer)
  showKualifikasi: boolean("show_kualifikasi").notNull().default(false),
  showEliminasi: boolean("show_eliminasi").notNull().default(false),
  showAduan: boolean("show_aduan").notNull().default(false),

  // Penanda Kategori Official / Pendamping (Non-Tanding)
  isOfficial: boolean("is_official").notNull().default(false),

  // Konfigurasi Lapangan Khusus Eliminasi
  startBantalanEliminasi: integer("start_bantalan_eliminasi").notNull().default(1),
  maxBantalanEliminasi: integer("max_bantalan_eliminasi").notNull().default(50),
  targetPerBantalanEliminasi: integer("target_per_bantalan_eliminasi").notNull().default(2),
  kuotaEliminasi: integer("kuota_eliminasi").notNull().default(32), // 32, 16, 8, atau 0 (Tanpa Eliminasi)
  gelombangEliminasi: integer("gelombang_eliminasi").notNull().default(1),
  isEliminasiLocked: boolean("is_eliminasi_locked").notNull().default(true), // true = DRAFT, false = PUBLISHED
  isEliminasiDirect: boolean("is_eliminasi_direct").notNull().default(false), // true = Tanpa babak eliminasi (Kualifikasi direct)
  isAduanDirect: boolean("is_aduan_direct").notNull().default(false), // true = Tanpa babak aduan gugur (Eliminasi/Kualifikasi direct)

  // Konfigurasi Lapangan Khusus Aduan
  penilaianAduan: text("penilaian_aduan").notNull().default("Akumulasi Total Skor"), // "Akumulasi Total Skor"
  startBantalanAduan: integer("start_bantalan_aduan").notNull().default(1),
  maxBantalanAduan: integer("max_bantalan_aduan").notNull().default(50),
  targetPerBantalanAduan: integer("target_per_bantalan_aduan").notNull().default(2),
  gelombangAduan: integer("gelombang_aduan").notNull().default(1),
  isAduanLocked: boolean("is_aduan_locked").notNull().default(true), // true = DRAFT, false = PUBLISHED
  aduanRoundsConfig: jsonb("aduan_rounds_config"),
  rambahanAduanConfig: jsonb("rambahan_aduan_config"),

  // Konfigurasi Target Face (Ring 6 FESPATI, Ring 5 Tradisional, Mega Mendung 1..10, Ring Puta 1..2, Puta M/1, Bandulan 0..2)
  targetFaceType: text("target_face_type").notNull().default("RING_6"), // "RING_6" | "RING_5" | "MEGA_MENDUNG" | "RING_PUTA" | "PUTA" | "BANDULAN" | "ZHAMBY"
  innerBullseyeVal: integer("inner_bullseye_val").default(6), // 6 (+ Ring 6), 5 (+ Ring 5), null (Mega Mendung, Ring Puta, Puta)
  scoreRangeMin: integer("score_range_min").notNull().default(1),
  scoreRangeMax: integer("score_range_max").notNull().default(6),

  // Harga Kategori (Default 185.000, Official 65.000, Demo 10.000)
  price: integer("price").notNull().default(185000),

  // Validasi Gender & Batasan Usia Atlet (Task Dynamic Multi-Event Web)
  gender: text("gender").notNull().default("All"), // "L" | "P" | "All"
  maxAge: integer("max_age"), // Maksimal usia saat turnamen (9, 12, 15, 18, null jika bebas)

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 3. PARTICIPANTS (Biodata Atlet)
// ==========================================
export const participants = pgTable("participants", {
  id: uuid("id").defaultRandom().primaryKey(),
  uniqueId: text("unique_id").notNull().unique(), // "P-BAEELZ"
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "cascade" })
    .notNull(),
  orderId: text("order_id").notNull(),
  name: text("name").notNull(),
  email: text("email"),
  whatsapp: text("whatsapp"),
  kontingen: text("kontingen"),
  asalSekolah: text("asal_sekolah"),
  nisn: text("nisn"),
  noKta: text("no_kta"),
  birthDate: date("birth_date"),
  ageAtEvent: integer("age_at_event"),
  gender: text("gender"), // L | P
  provinsi: text("provinsi"),
  kabupatenKota: text("kabupaten_kota"),

  // Data Pendaftaran Kolektif & Transaksi
  koordinatorName: text("koordinator_name"),
  koordinatorWhatsapp: text("koordinator_whatsapp"),
  koordinatorEmail: text("koordinator_email"),
  koordinatorKlub: text("koordinator_klub"),
  koordinatorProvinsi: text("koordinator_provinsi"),
  koordinatorKabupatenKota: text("koordinator_kabupaten_kota"),
  registrationType: text("registration_type").default("Individu"),
  totalPrice: integer("total_price").default(0),
  isFreeBypass: boolean("is_free_bypass").notNull().default(false),
  fotoUrl: text("foto_url"),
  fotoCutoutUrl: text("foto_cutout_url"), // foto tanpa background (PNG transparent)
  fotoCutoutSource: text("foto_cutout_source"), // 'auto' | 'manual'
  evaluationTag: text("evaluation_tag"), // "SELEKCAB" / "PELATDA" dll (Tag Evaluasi Penjaringan)

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
},
(table) => [
  index("idx_participants_event_order").on(table.eventId, table.orderId),
  index("idx_participants_event_name").on(table.eventId, table.name),
  index("idx_participants_whatsapp").on(table.whatsapp),
]
);

// ==========================================
// 4. PARTICIPANT CATEGORIES (Relasi Multi-Kategori)
// ==========================================
export const participantCategories = pgTable("participant_categories", {
  id: uuid("id").defaultRandom().primaryKey(),
  participantId: uuid("participant_id")
    .references(() => participants.id, { onDelete: "cascade" })
    .notNull(),
  categoryId: uuid("category_id")
    .references(() => eventCategories.id, { onDelete: "cascade" })
    .notNull(),

  // Pembayaran & Kehadiran
  paymentStatus: text("payment_status").notNull().default("PENDING"), // PENDING | MENUNGGU_VALIDASI | LUNAS | DITOLAK | REVISI_BUKTI
  paymentSeq: integer("payment_seq"), // Nomor urut lunas
  paymentVerifiedAt: timestamp("payment_verified_at", { withTimezone: true }),
  buktiUrl: text("bukti_url"),
  isFreePass: boolean("is_free_pass").notNull().default(false),
  hadir: boolean("hadir").notNull().default(false),
  fotoAbsenUrl: text("foto_absen_url"),
  certificateNumber: text("certificate_number"),

  // Posisi Lapangan (G-BT Kualifikasi)
  gelombangKual: integer("gelombang_kual"),
  bantalanKual: integer("bantalan_kual"),
  targetKual: text("target_kual"), // "A", "B", "C"
  gbtKualLabel: text("gbt_kual_label"), // "1-1A"
  isGbtKualManual: boolean("is_gbt_kual_manual").default(false),

  // Posisi Lapangan (G-BT Eliminasi)
  isPassEliminasi: boolean("is_pass_eliminasi").default(false),
  gelombangElim: integer("gelombang_elim"),
  bantalanElim: integer("bantalan_elim"),
  targetElim: text("target_elim"),
  gbtElimLabel: text("gbt_elim_label"),
  isGbtElimManual: boolean("is_gbt_elim_manual").default(false),

  // Aduan
  isPassAduan: boolean("is_pass_aduan").default(false),
  seedAduan: integer("seed_aduan"),
  gelombangAduan: integer("gelombang_aduan"),
  bantalanAduan: integer("bantalan_aduan"),
  targetAduan: text("target_aduan"),
  gbtAduanLabel: text("gbt_aduan_label"),
  juaraLabel: text("juara_label"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 5. PANITIA USERS (Akun & PIN)
// ==========================================
export const panitiaUsers = pgTable("panitia_users", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "cascade" }), // null = global admin
  name: text("name").notNull(),
  pinHash: text("pin_hash").notNull(), // bcrypt
  role: text("role").notNull(), // master | runner | data-entry | absen | validasi
  status: text("status").notNull().default("active"), // active | inactive
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 6. SCORE QUEUE (Antrean dari Runner)
// ==========================================
export const scoreQueue = pgTable("score_queue", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "cascade" })
    .notNull(),
  participantId: uuid("participant_id")
    .references(() => participants.id, { onDelete: "cascade" })
    .notNull(),
  participantName: text("participant_name").notNull(),
  categoryId: uuid("category_id")
    .references(() => eventCategories.id, { onDelete: "cascade" })
    .notNull(),
  tahapan: text("tahapan").notNull(), // "KUALIFIKASI - Rambahan 1"
  arrowCount: integer("arrow_count").notNull().default(6),
  photoUrl: text("photo_url"),
  localPhotoPath: text("local_photo_path"),
  fileName: text("file_name"),
  runnerName: text("runner_name").notNull(),
  dataEntryName: text("data_entry_name"),
  status: text("status").notNull().default("PENDING"), // PENDING | DONE
  scores: text("scores").array(), // ["X", "9", "8", "7", "6", "M", "+"]
  jmlPlus: integer("jml_plus").default(0),
  jml10: integer("jml10").default(0),
  jml9: integer("jml9").default(0),
  jml8: integer("jml8").default(0),
  jml7: integer("jml7").default(0),
  jml6: integer("jml6").default(0),
  jml5: integer("jml5").default(0),
  jml4: integer("jml4").default(0),
  jml3: integer("jml3").default(0),
  jml2: integer("jml2").default(0),
  jml1: integer("jml1").default(0),
  totalRambahan: integer("total_rambahan").default(0),
  gasSynced: boolean("gas_synced").default(false),
  gasSyncError: text("gas_sync_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

// ==========================================
// 7. SCORE RECORDS (Arsip Skor per Rambahan)
// ==========================================
export const scoreRecords = pgTable(
  "score_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    participantId: uuid("participant_id")
      .references(() => participants.id, { onDelete: "cascade" })
      .notNull(),
    eventId: uuid("event_id")
      .references(() => events.id, { onDelete: "cascade" })
      .notNull(),
    categoryId: uuid("category_id")
      .references(() => eventCategories.id, { onDelete: "cascade" })
      .notNull(),
    tahap: text("tahap").notNull(), // KUALIFIKASI | ELIMINASI
    rambahanNumber: integer("rambahan_number").notNull(),
    scores: text("scores").array().notNull(), // ["10", "9", "8", "7", "6", "M", "+"]
    total: integer("total").notNull(),
    jmlPlus: integer("jml_plus").default(0),
    jml10: integer("jml10").default(0),
    jml9: integer("jml9").default(0),
    jml8: integer("jml8").default(0),
    jml7: integer("jml7").default(0),
    jml6: integer("jml6").default(0),
    jml5: integer("jml5").default(0),
    jml4: integer("jml4").default(0),
    jml3: integer("jml3").default(0),
    jml2: integer("jml2").default(0),
    jml1: integer("jml1").default(0),
    photoUrl: text("photo_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_score_records_lookup").on(table.eventId, table.categoryId, table.tahap),
    index("idx_score_records_participant").on(table.participantId),
    unique("uq_participant_rambahan").on(
      table.participantId,
      table.categoryId,
      table.tahap,
      table.rambahanNumber
    ),
  ]
);

// ==========================================
// 8. RANKINGS (Klasemen Otomatis)
// ==========================================
export const rankings = pgTable(
  "rankings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: uuid("event_id")
      .references(() => events.id, { onDelete: "cascade" })
      .notNull(),
    categoryId: uuid("category_id")
      .references(() => eventCategories.id, { onDelete: "cascade" })
      .notNull(),
    participantId: uuid("participant_id")
      .references(() => participants.id, { onDelete: "cascade" })
      .notNull(),
    tahap: text("tahap").notNull(), // KUALIFIKASI | ELIMINASI
    totalSkor: integer("total_skor").notNull().default(0),
    jmlPlus: integer("jml_plus").notNull().default(0),
    jml10: integer("jml10").notNull().default(0),
    jml9: integer("jml9").notNull().default(0),
    jml8: integer("jml8").notNull().default(0),
    jml7: integer("jml7").notNull().default(0),
    jml6: integer("jml6").notNull().default(0),
    jml5: integer("jml5").notNull().default(0),
    jml4: integer("jml4").notNull().default(0),
    jml3: integer("jml3").notNull().default(0),
    jml2: integer("jml2").notNull().default(0),
    jml1: integer("jml1").notNull().default(0),
    rank: integer("rank").notNull(),
    needsShootoff: boolean("needs_shootoff").default(false),
    shootoffScore: text("shootoff_score"),
    shootoffClosest: boolean("shootoff_closest").default(false),
    shootoffNotes: text("shootoff_notes"),
    isShootoffDone: boolean("is_shootoff_done").default(false),
    isShootoffWinner: boolean("is_shootoff_winner").default(false),
    calculatedAt: timestamp("calculated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_rankings_cat_stage").on(table.categoryId, table.tahap, table.rank),
    index("idx_rankings_participant").on(table.participantId),
  ]
);

// ==========================================
// 9. ADUAN MATCHES (Bagan Pertandingan)
// ==========================================
export const aduanMatches = pgTable("aduan_matches", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "cascade" })
    .notNull(),
  categoryId: uuid("category_id")
    .references(() => eventCategories.id, { onDelete: "cascade" })
    .notNull(),
  round: text("round").notNull(), // "Babak 1/16", "Quarter Final", dll
  matchNumber: integer("match_number").notNull(),
  slotLabel: text("slot_label"), // "1-1A vs 1-1B"
  gelombang: integer("gelombang").default(1),
  bantalan: integer("bantalan"),
  targetFaceA: text("target_face_a").default("A"),
  targetFaceB: text("target_face_b").default("B"),
  participantAId: uuid("participant_a_id").references(() => participants.id),
  participantBId: uuid("participant_b_id").references(() => participants.id),
  scoreA: integer("score_a"),
  scoreB: integer("score_b"),
  shootoffScoreA: text("shootoff_score_a"),
  shootoffScoreB: text("shootoff_score_b"),
  shootoffClosest: text("shootoff_closest"), // "A" | "B"
  winnerId: uuid("winner_id").references(() => participants.id),
  status: text("status").notNull().default("PENDING"), // PENDING | ONGOING | DONE | BYE
  finalizedRambahan: integer("finalized_rambahan").default(2),
  isEarlyFinalized: boolean("is_early_finalized").notNull().default(false),
  finalizedBy: text("finalized_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 10. GENERATED DOCUMENTS (Arsip PDF)
// ==========================================
export const generatedDocuments = pgTable("generated_documents", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "cascade" })
    .notNull(),
  categoryId: uuid("category_id").references(() => eventCategories.id),
  type: text("type").notNull(), // scoring_sheet | sertifikat | etiket
  tahap: text("tahap"), // KUALIFIKASI | ELIMINASI | ADUAN
  filterValue: text("filter_value"), // gelombang "1", babak "1/8"
  filePath: text("file_path"),
  driveUrl: text("drive_url"),
  generatedBy: text("generated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 11. GAS SYNC LOG (Sinkronisasi Backup Google)
// ==========================================
export const gasSyncLog = pgTable("gas_sync_log", {
  id: uuid("id").defaultRandom().primaryKey(),
  action: text("action").notNull(), // "runner-upload" | "input-score" | "absen" | "validate-payment"
  payload: jsonb("payload").notNull(),
  status: text("status").notNull().default("PENDING"), // PENDING | DONE | FAILED
  retryCount: integer("retry_count").notNull().default(0),
  errorMsg: text("error_msg"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  lastTried: timestamp("last_tried", { withTimezone: true }),
});

// ==========================================
// 12. ACTIVITY LOGS (Audit Trail Panitia)
// ==========================================
export const activityLogs = pgTable("activity_logs", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventId: uuid("event_id").references(() => events.id),
  userId: uuid("user_id").references(() => panitiaUsers.id, { onDelete: "set null" }),
  userName: text("user_name"),
  action: text("action").notNull(), // "login", "edit_name", "validate_payment", dll
  detail: jsonb("detail"),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 13. APP SETTINGS (Global Configuration & Active Event)
// ==========================================
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(), // e.g. "active_event_slug"
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 14. KTA MEMBERS (Keanggotaan FESPATI)
// ==========================================
export const ktaMembers = pgTable("kta_members", {
  id: uuid("id").defaultRandom().primaryKey(),

  // Identitas Anggota
  ktaNumber: text("kta_number").unique(), // Nomor KTA resmi FESPATI Pusat (nullable saat PENDING)
  name: text("name").notNull(),
  email: text("email"),
  whatsapp: text("whatsapp"),
  birthDate: date("birth_date"),
  gender: text("gender"), // L | P
  fotoUrl: text("foto_url"),

  // Afiliasi
  clubId: uuid("club_id"), // Referensi ke tabel fespati_clubs (opsional untuk mandiri/luar)
  kontingen: text("kontingen"), // Klub / Kontingen (Teks bebas sebagai fallback/display)
  provinsi: text("provinsi"),
  kabupatenKota: text("kabupaten_kota"),
  alamat: text("alamat"),

  // Data Pelajar (opsional)
  nisn: text("nisn"),
  asalSekolah: text("asal_sekolah"),

  // Masa Berlaku & Role
  validFrom: date("valid_from"),
  validUntil: date("valid_until"),
  membershipDuration: text("membership_duration").notNull().default("1_TAHUN"), // 1_TAHUN | CUSTOM
  memberRole: text("member_role").notNull().default("ANGGOTA"), // ANGGOTA | KETUA | SEKRETARIS_UMUM | PENGURUS

  // Status Lifecycle:
  // PENDING_PAYMENT -> DALAM_PENGAJUAN -> ACTIVE -> EXPIRED / SUSPENDED / REJECTED
  status: text("status").notNull().default("PENDING_PAYMENT"),

  // Metadata Approval
  approvedBy: text("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  rejectionReason: text("rejection_reason"),

  // Audit
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 15. PAYMENT TRANSACTIONS (Log Transaksi DOKU & Manual)
// ==========================================
export const paymentTransactions = pgTable("payment_transactions", {
  id: uuid("id").defaultRandom().primaryKey(),

  // Referensi Transaksi
  invoiceNumber: text("invoice_number").notNull().unique(), // e.g. "INV-EVT-orderId-timestamp"
  transactionType: text("transaction_type").notNull(), // EVENT_REGISTRATION | KTA_ACTIVATION | KTA_RENEWAL | BUNDLE

  // Relasi Polimorfik
  participantId: uuid("participant_id").references(() => participants.id, { onDelete: "set null" }),
  ktaMemberId: uuid("kta_member_id").references(() => ktaMembers.id, { onDelete: "set null" }),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "set null" }),
  orderId: text("order_id"),

  // Detail Pembayaran
  amount: integer("amount").notNull(),
  currency: text("currency").notNull().default("IDR"),
  paymentMethod: text("payment_method").notNull().default("DOKU_CHECKOUT"), // DOKU_CHECKOUT | MANUAL_TRANSFER | FREE_BYPASS
  paymentChannel: text("payment_channel"), // QRIS | VIRTUAL_ACCOUNT_BCA | etc

  // DOKU Spesifik
  dokuTokenId: text("doku_token_id"),
  dokuPaymentUrl: text("doku_payment_url"),
  dokuExpiredDate: timestamp("doku_expired_date", { withTimezone: true }),
  dokuRequestId: text("doku_request_id"),

  // Status: PENDING | WAITING_PAYMENT | SUCCESS | FAILED | EXPIRED
  status: text("status").notNull().default("PENDING"),

  // Webhook Payload Audit
  webhookPayload: jsonb("webhook_payload"),
  webhookReceivedAt: timestamp("webhook_received_at", { withTimezone: true }),

  // Timestamps
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 16. Tabel Master Klub FESPATI Garut
// ==========================================
export const fespatiClubs = pgTable("fespati_clubs", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull().unique(), // Contoh: SCOUT ARCHERY COMMUNITY
  status: text("status").notNull().default("ACTIVE"), // ACTIVE | INACTIVE
  skNumber: text("sk_number"), // Nomor SK pengesahan
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==========================================
// 17. MAIL DOMAINS (Virtual Domains untuk Email)
// ==========================================
export const mailDomains = pgTable("mail_domains", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull().unique(), // e.g. "sangsakala.com"
  isActive: boolean("is_active").notNull().default(true),
});

// ==========================================
// 18. MAIL USERS (Virtual Users & Notifikasi WA)
// ==========================================
export const mailUsers = pgTable("mail_users", {
  id: uuid("id").defaultRandom().primaryKey(),
  domainId: uuid("domain_id").references(() => mailDomains.id, { onDelete: "cascade" }),
  email: text("email").notNull().unique(), // e.g. "admin@sangsakala.com"
  passwordHash: text("password_hash").notNull(),
  quotaBytes: bigint("quota_bytes", { mode: 'number' }),
  waNumber: text("wa_number"), // Format internasional: 6281234567890
  isActive: boolean("is_active").notNull().default(true),
});

// ==========================================
// 19. MAIL ALIASES (Email Forwarding)
// ==========================================
export const mailAliases = pgTable("mail_aliases", {
  id: uuid("id").defaultRandom().primaryKey(),
  domainId: uuid("domain_id").references(() => mailDomains.id, { onDelete: "cascade" }),
  sourceEmail: text("source_email").notNull(), // e.g. "info@sangsakala.com"
  destinationEmail: text("destination_email").notNull(), // e.g. "admin@sangsakala.com"
  isActive: boolean("is_active").notNull().default(true),
});


// ============================================================================
// 🏛️ SANGSAKALA FINANCE MODULE SCHEMAS (fin_*) - SSOT PostgreSQL 16
// ============================================================================

// 20. Master Organisasi / Penyelenggara Finansial
export const finOrganizations = pgTable("fin_organizations", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: text("code").notNull().unique(), // e.g. "FESPATI-GARUT", "CSBC"
  name: text("name").notNull(),
  legalName: text("legal_name"),
  address: text("address"),
  contactPerson: text("contact_person"),
  phone: text("phone"),
  email: text("email"),
  status: text("status").notNull().default("active"), // active | inactive
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 21. Hubungan Organisasi dengan Event
export const finEventOrganizations = pgTable("fin_event_organizations", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id")
    .references(() => events.id, { onDelete: "restrict" })
    .notNull(),
  role: text("role").notNull().default("host"), // host | co-host | sponsor
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 22. User Keuangan & Role-Based Access
export const finUsers = pgTable("fin_users", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  fullName: text("full_name").notNull(),
  email: text("email").notNull().unique(),
  phone: text("phone").notNull(),
  passwordHash: text("password_hash").notNull(), // bcrypt
  status: text("status").notNull().default("active"), // active | suspended
  isPlatformAdmin: boolean("is_platform_admin").notNull().default(false), // Admin Sangsakala Finansial (Master Platform)
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const finUserRoles = pgTable("fin_user_roles", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .references(() => finUsers.id, { onDelete: "cascade" })
    .notNull(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "cascade" }), // null = hak akses global organisasi
  role: text("role").notNull(), // approver | treasurer | applicant | auditor | org_admin
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 23. Rekening Kas / Bank Resmi
export const finAccounts = pgTable("fin_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "set null" }), // null = rekening umum organisasi
  accountType: text("account_type").notNull(), // BANK | CASH | PAYMENT_GATEWAY
  bankName: text("bank_name").notNull(), // "BCA", "BSI", "KAS_TUNAI", "DOKU_GATEWAY"
  accountNumber: text("account_number").notNull(),
  accountHolder: text("account_holder").notNull(),
  currency: text("currency").notNull().default("IDR"),
  currentBalance: numeric("current_balance", { precision: 15, scale: 2 }).notNull().default("0"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 24. Pagu Anggaran (Budget Master)
export const finBudgets = pgTable("fin_budgets", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "set null" }),
  categoryName: text("category_name").notNull(), // "Logistik Lapangan", "Wasit & Juri", "Konsumsi", "Medali & Trofi"
  allocatedAmount: numeric("allocated_amount", { precision: 15, scale: 2 }).notNull(),
  committedAmount: numeric("committed_amount", { precision: 15, scale: 2 }).notNull().default("0"), // Dalam proses approval
  actualPaidAmount: numeric("actual_paid_amount", { precision: 15, scale: 2 }).notNull().default("0"), // Sudah cair
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 25. Transaksi Keuangan Induk (Transactions Master)
export const finTransactions = pgTable("fin_transactions", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "restrict" }),
  transactionNumber: text("transaction_number").notNull().unique(), // e.g. "INC-IHC-2026-0001", "EXP-IHC-2026-0001"
  transactionType: text("transaction_type").notNull(), // INCOME | EXPENSE
  sourceType: text("source_type").notNull(), // REGISTRATION | SPONSOR | DONATION | MERCHANDISE | LOGISTICS | FEE | OPERATIONAL
  budgetId: uuid("budget_id").references(() => finBudgets.id, { onDelete: "restrict" }),
  accountId: uuid("account_id").references(() => finAccounts.id, { onDelete: "restrict" }),
  amount: numeric("amount", { precision: 15, scale: 2 }).notNull(),
  transactionDate: timestamp("transaction_date", { withTimezone: true }).notNull(),
  status: text("status").notNull(), // DRAFT | SUBMITTED | WAITING_APPROVAL | APPROVED | READY_TO_PAY | PAID | POSTED | REJECTED | CANCELLED
  paymentMethod: text("payment_method").notNull(), // GATEWAY | TRANSFER_MANUAL | CASH
  paymentReference: text("payment_reference"),
  proofFileUrl: text("proof_file_url"),
  notes: text("notes"),
  createdById: uuid("created_by_id").references(() => finUsers.id, { onDelete: "restrict" }),
  approvedById: uuid("approved_by_id").references(() => finUsers.id, { onDelete: "restrict" }),
  paidById: uuid("paid_by_id").references(() => finUsers.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 26. Pengajuan Pengeluaran & Pengadaan (Expense Details)
export const finExpenseRequests = pgTable("fin_expense_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  transactionId: uuid("transaction_id")
    .references(() => finTransactions.id, { onDelete: "restrict" })
    .notNull()
    .unique(),
  vendorName: text("vendor_name"),
  destinationBank: text("destination_bank").notNull(),
  destinationAccount: text("destination_account").notNull(),
  destinationHolder: text("destination_holder").notNull(),
  requestedAmount: numeric("requested_amount", { precision: 15, scale: 2 }).notNull(),
  approvedAmount: numeric("approved_amount", { precision: 15, scale: 2 }),
  rejectionReason: text("rejection_reason"),
  revisionNotes: text("revision_notes"),
  invoiceFileUrl: text("invoice_file_url"),
  receiptFileUrl: text("receipt_file_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 27. Pengajuan Fee Wasit / Panitia (Fee Submissions)
export const finFeeSubmissions = pgTable("fin_fee_submissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  transactionId: uuid("transaction_id")
    .references(() => finTransactions.id, { onDelete: "restrict" })
    .notNull()
    .unique(),
  recipientName: text("recipient_name").notNull(),
  roleTitle: text("role_title").notNull(), // e.g. "Wasit Line", "Wasit Target", "Runner", "Scorer"
  workingDays: integer("working_days").notNull().default(1),
  ratePerDay: numeric("rate_per_day", { precision: 15, scale: 2 }).notNull(),
  totalFee: numeric("total_fee", { precision: 15, scale: 2 }).notNull(),
  signatureUrl: text("signature_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 28. Jurnal Keuangan Double-Entry & Reversal (Immutable Ledger)
export const finJournals = pgTable("fin_journals", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .references(() => finOrganizations.id, { onDelete: "restrict" })
    .notNull(),
  eventId: uuid("event_id").references(() => events.id, { onDelete: "restrict" }),
  journalNumber: text("journal_number").notNull().unique(), // e.g. "JRN-IHC-2026-0001"
  transactionId: uuid("transaction_id")
    .references(() => finTransactions.id, { onDelete: "restrict" })
    .notNull(),
  journalDate: timestamp("journal_date", { withTimezone: true }).notNull(),
  accountDebit: text("account_debit").notNull(), // Nama akun / COA debit
  accountCredit: text("account_credit").notNull(), // Nama akun / COA kredit
  amount: numeric("amount", { precision: 15, scale: 2 }).notNull(),
  description: text("description").notNull(),
  isReversal: boolean("is_reversal").notNull().default(false),
  reversedJournalId: uuid("reversed_journal_id"), // Referensi jika jurnal pembatalan
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 29. Rekonsiliasi Bank (Bank Reconciliation)
export const finBankReconciliations = pgTable("fin_bank_reconciliations", {
  id: uuid("id").defaultRandom().primaryKey(),
  accountId: uuid("account_id")
    .references(() => finAccounts.id, { onDelete: "restrict" })
    .notNull(),
  statementDate: date("statement_date").notNull(),
  statementBalance: numeric("statement_balance", { precision: 15, scale: 2 }).notNull(),
  systemBalance: numeric("system_balance", { precision: 15, scale: 2 }).notNull(),
  differenceAmount: numeric("difference_amount", { precision: 15, scale: 2 }).notNull().default("0"),
  status: text("status").notNull(), // BALANCED | DISCREPANCY | PENDING_REVIEW
  notes: text("notes"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  closedById: uuid("closed_by_id").references(() => finUsers.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// 30. Immutable Audit Trail
export const finAuditLogs = pgTable("fin_audit_logs", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id").notNull(),
  eventId: uuid("event_id"),
  userId: uuid("user_id").notNull(),
  action: text("action").notNull(), // CREATE | SUBMIT | APPROVE | REJECT | PAY | POST | REVERSE
  entityName: text("entity_name").notNull(), // "fin_transactions", "fin_budgets", dsb
  entityId: uuid("entity_id").notNull(),
  previousData: jsonb("previous_data"),
  newData: jsonb("new_data"),
  reason: text("reason"),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  timestamp: timestamp("timestamp", { withTimezone: true }).defaultNow().notNull(),
});

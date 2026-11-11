# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.97.0] - 2026-11-11
### Changed
- feat(scoring): add ZHAMBY target face type and exhibition categories for FORMASPROV 2026

## [2.96.10] - 2026-11-07
### Changed
- feat(lock): support event draft lock config and admin patch lock

## [2.96.9] - 2026-11-06
### Changed
- feat(og): expose config.og in public event endpoint and add og config to seed script

## [2.96.8] - 2026-11-06
### Changed
- feat(seed): add dual light and dark logos to FORMASPROV event config

## [2.96.7] - 2026-11-06
### Changed
- fix(seed): mark official-kontingen as isOfficial true

## [2.96.6] - 2026-11-06
### Changed
- feat(scoring): implement BANDULAN target face and omit target/panah on official category

## [2.96.5] - 2026-11-06
### Changed
- feat(admin): add poster & thb upload and loopback revalidate endpoints

## [2.96.4] - 2026-11-06
### Changed
- fix(events): remove BJB fallback, set IHC metadata and finished status in DB

## [2.96.3] - 2026-11-06
### Changed
- feat(events): expose panahPerRambahan derived from max arrow across stages

## [2.96.2] - 2026-11-06
### Changed
- feat(events): expose viewerHeader and faviconUrl in public event DTO

## [2.96.1] - 2026-11-06
### Changed
- fix(scripts): refine seed-web-events to use safe non-destructive JSON merge

## [2.96.0] - 2026-11-06
### Changed
- feat(events): add gender, maxAge, public events API and category CRUD

## [2.95.19] - 2026-11-06
### Changed
- fix(security): sanitize uploads path traversal, throttle runner pin bcrypt, and row-level lock expenses

## [2.95.18] - 2026-10-31
### Changed
- fix(scripts): correct IHC sponsors with 20 authentic files from public sponsor

## [2.95.17] - 2026-10-31
### Changed
- feat(viewer): support dynamic viewerHeader and sponsors config

## [2.95.16] - 2026-10-31
### Changed
- refactor(cert): remove hardcoded default cert fallbacks in settings

## [2.95.15] - 2026-10-31
### Changed
- fix(script): correct db import path in update-cert-date-loc

## [2.95.14] - 2026-10-31
### Changed
- feat(cert): support separated eventDate and eventLocation in cert config

## [2.95.13] - 2026-10-31
### Changed
- fix(cert): isolated continuous certificate numbering per event

## [2.95.12] - 2026-10-31
### Changed
- feat(migration): ekstraksi presisi bagan aduan 4 besar & skor panah

## [2.95.11] - 2026-10-31
### Changed
- fix(migration): gunakan format uniqueId P-XXXXXX untuk peserta

## [2.95.10] - 2026-10-31
### Changed
- feat(migration): script migrasi garut-horsebow-scoring

## [2.95.9] - 2026-10-30
### Changed
- fix(verify): fallback resolusi event jika parameter event kosong pada verifikasi sertifikat

## [2.95.8] - 2026-10-30
### Changed
- fix(security): prevent org_admin from modifying or deactivating platform admin

## [2.95.7] - 2026-10-30
### Changed
- feat(finance): enforce strict tenant isolation and is_platform_admin flag

## [2.95.6] - 2026-10-30
### Changed
- fix(finance): parse string timestamps safely in registration sync

## [2.95.5] - 2026-10-30
### Changed
- feat(finance): add registration income sync and idempotent gateway recording

## [2.95.4] - 2026-10-30
### Changed
- feat(finance): platform super admin privilege, multi-org endpoints, dan event assignment

## [2.95.3] - 2026-10-30
### Changed
- feat(finance): endpoints update profil organisasi, edit rekening kas/bank, dan rekonsiliasi bank

## [2.95.2] - 2026-10-30
### Changed
- feat(finance): endpoints manajemen akun panitia, reset password, status, dan multi-role

## [2.95.1] - 2026-10-30
### Changed
- fix(auth): sanitasi jwt payload pada switch-context dan signFinToken

## [2.95.0] - 2026-10-30
### Added
- feat(finance): implementasi Modul Keuangan Sangsakala (Event Financial Management & Control System) berbasis SRS v1.0
- feat(finance): penambahan 12 skema tabel Drizzle PostgreSQL 16 SSOT (`fin_*`) untuk organisasi, rekening kas, pagu anggaran, transaksi pengeluaran/pemasukan, fee wasit, jurnal double-entry, rekonsiliasi, dan audit log
- feat(finance): backend router `/api/finance` dengan sub-router auth, organizations, budgets, expenses, fees, income, journals, dan reports
- feat(finance): middleware otorisasi finansial `finAuthMiddleware` dengan pemisahan tugas ketat (Approver, Treasurer, Applicant, Auditor)
- feat(finance): 4 guard anti-fraud (no approval no payment, dilarang self-approval, nominal bayar <= nominal disetujui, dan zero deletion / reversal-only)
- feat(finance): auto-journaling pendaftaran atlet secara realtime pasca-sukses pembayaran via DOKU / verifikasi manual di `fulfillment.ts`

## [2.94.8] - 2026-10-21
### Changed
- fix: filter babak spesifik pada agregasi skor aduanFinalizeService

## [2.94.7] - 2026-10-21
### Changed
- refactor(gbt-aduan): modularize bracket, finalize, and certificate services

## [2.94.6] - 2026-10-21
### Changed
- chore: purge legacy dead code and gas dual-write artifacts

## [2.94.5] - 2026-10-21
### Changed
- feat(db): participants composite and lookup indexes

## [2.94.4] - 2026-10-21
### Changed
- feat(db): isomorphic arrow columns on score_queue

## [2.94.3] - 2026-10-21
### Changed
- fix(auth): align allowedRoles with canonical panitia roles

## [2.94.2] - 2026-10-21
### Changed
- feat(sec): security & concurrency hardening (S1.2-S1.8)

## [2.94.1] - 2026-10-17
### Changed
- fix: category-sheet target face metadata and certificate isolation

## [2.94.0] - 2026-10-17
### Changed
- feat: multi-target scoring, auto-advance bracket, early finalize, and certificate isolation

## [2.93.7] - 2026-10-17
### Changed
- feat(broadcast): dynamic event name and target config integration

## [2.93.6] - 2026-10-16
### Changed
- fix(aduan): perbaiki podium premature dan gbt juara 3

## [2.93.5] - 2026-10-16
### Changed
- fix(scores): dukung babak aduan pada GET /scores/participant

## [2.93.4] - 2026-10-16
### Changed
- fix(gbt): use category quota strictly from database without query override

## [2.93.3] - 2026-10-16
### Changed
- feat(gbt): bagan 2 final langsung auto adapt dan dynamic release juara

## [2.93.2] - 2026-10-16
### Changed
- fix(gbt): hitung kebutuhan bantalan fisik gelombang berbasis data riil peserta

## [2.93.1] - 2026-10-16
### Changed
- feat(queue): broadcast realtime update notify-queue

## [2.93.0] - 2026-10-16
### Changed
- fix(aduan): canonicalize bagan 2 to final emas and auto sync matches

## [2.92.0] - 2026-10-16
### Changed
- fix(stages): sync lock state remove isU9 block and add aduan roundDetails

## [2.91.0] - 2026-10-16
### Changed
- feat(category-sheet): return full rambahans records and runner photo in category-sheet

## [2.90.6] - 2026-10-16
### Changed
- fix(scores): include uniqueId in viewer data and support uuid fallback in input

## [2.90.5] - 2026-10-16
### Changed
- fix(scores): scope category resolution to targetEvent in /scores/participant

## [2.90.4] - 2026-10-16
### Changed
- fix(maintenance): resolve active event dynamically on /public/maintenance

## [2.90.3] - 2026-10-15
### Changed
- feat: add ecosystem versions endpoint GET /versions

## [2.90.2] - 2026-10-15
### Changed
- fix(admin): scope manual participant and orders-summary to active event

## [2.90.1] - 2026-10-15
### Changed
- feat: sertakan eventSlug di endpoint admin participants

## [2.90.0] - 2026-10-15
### Changed
- feat: engine bagan size 2 dan 32 dengan direct kualifikasi seeding

## [2.89.1] - 2026-10-15
### Changed
- fix(api): wrap top-level await in IIFE for pm2 bun compatibility

## [2.89.0] - 2026-10-14
### Added
- feat(viewer): include participantCount in viewer categories response for dynamic category switcher

## [2.88.1] - 2026-10-13
### Changed
- fix(removebg): bulk endpoint fire-and-forget 202, tambah bulkJobState progress tracker

## [2.88.0] - 2026-10-13
### Changed
- feat(removebg): auto remove background foto absen + endpoint admin regenerate/upload/bulk

## [2.86.0] - 2026-10-07
### Changed
- feat: add mail server db schemas

## [2.85.9] - 2026-10-05
### Changed
- feat(activity): audit log manajemen klub, tahapan, gbt, dan pengaturan

## [2.85.8] - 2026-10-04
### Changed
- fix(gbt): isolate collision check per event and unify gender colors

## [2.85.7] - 2026-10-04
### Changed
- fix(gbt): support 4-besar aduan plan and dynamic direct checks

## [2.85.6] - 2026-10-04
### Changed
- feat(db): set default penilaian_aduan to Akumulasi Total Skor

## [2.85.5] - 2026-10-04
### Changed
- fix(db): ensure top-level unsafe DDL execution for is_eliminasi_direct and is_aduan_direct

## [2.85.4] - 2026-10-04
### Changed
- feat(gbt,cert): dynamic direct toggles and cert config updates

## [2.85.3] - 2026-10-04
### Changed
- feat(scores): rich clear-cache payload and multi-event cache invalidation

## [2.85.2] - 2026-10-04
### Changed
- feat(queue): supersede pending scorecard and skip blurry photo endpoint

## [2.85.1] - 2026-10-03
### Changed
- chore(doku): switch to production DOKU credentials

## [2.85.0] - 2026-10-03
### Changed
- refactor(payments): pecah monolith 2543L ke sub-modul payments/ + hardening kta-status enum + Fix A3 fulfillKtaPayment lookup kontingen

## [2.84.1] - 2026-10-03
### Changed
- fix(payments): remove KTA name-matching fallback and fix ACTIVE vs AKTIF status check in payment guard

## [2.84.0] - 2026-10-03
### Changed
- refactor(register): modularize register routes into submit, profile, official, and dashboard sub-routers

## [2.83.13] - 2026-10-03
### Changed
- fix(register): isolasi deteksi bundling KTA ketat per peserta pada order kolektif

## [2.83.12] - 2026-10-03
### Changed
- fix(payments): import fespatiClubs schema to fix ReferenceError

## [2.83.11] - 2026-10-03
### Changed
- fix(payments): validasi server-side klub resmi FESPATI Garut pada bundle checkout

## [2.83.10] - 2026-10-03
### Changed
- fix(register): link isKtaPaid directly to order payment status to prevent premature lunas

## [2.83.9] - 2026-10-03
### Changed
- fix(register): resilient KTA fee detection and accurate pending status for dashboard

## [2.83.8] - 2026-10-03
### Changed
- feat(payments): switch DOKU to sandbox environment for testing

## [2.83.7] - 2026-10-03
### Changed
- fix(payments): reconcile lineItems with KTA fee breakdown for DOKU checkout

## [2.83.6] - 2026-10-03
### Changed
- feat(payments): switch doku payment gateway to production mode

## [2.83.5] - 2026-10-03
### Changed
- feat(core): enforce multi-event isolation in dashboard-data and allow all merchant doku channels

## [2.83.4] - 2026-10-02
### Changed
- fix(api): sync ktaBundleInfo in lunasOrdersMap for dashboard display

## [2.83.3] - 2026-10-02
### Changed
- fix(api): include KTA bundle in manual validation and dashboard

## [2.83.2] - 2026-10-02
### Changed
- fix(api): fix kta verify not finding manually added members with trailing spaces

## [2.83.1] - 2026-10-02
### Changed
- fix(api): fix aggressive kta auto-bundling and secure doku payload

## [2.83.0] - 2026-10-02
### Changed
- feat(api): send WhatsApp notification upon KTA activation

## [2.82.1] - 2026-10-02
### Changed
- fix(payments): fix scoring day price fallback and KTA idempotent race condition

## [2.82.0] - 2026-10-02
### Changed
- feat(ui): implement kta club dropdown and admin club management

## [2.81.0] - 2026-10-02
### Changed
- feat: add fespati_clubs management, kta registration guard, and admin routes

## [2.80.3] - 2026-10-02
### Changed
- fix(payments): pass actual payload amount to fulfiller to ensure strict underpayment guard

## [2.80.2] - 2026-10-01
### Fixed
- fix(api): restore missing `pkg` import in `src/index.ts` for `/health` endpoint preventing 500 ReferenceError.
- fix(payments): commit and stage UUID validation logic on checkout endpoint preventing invalid input syntax errors in PostgreSQL.

## [2.80.1] - 2026-10-01
### Fixed
- fix(payments): prevent postgres invalid input syntax for type uuid on non-UUID order queries during KTA checkout.

## [2.80.0] - 2026-10-01
### Added
- feat(log): implement Winston logging subsystem with JSON formatted daily log rotation, error tracking, and custom stream output.

## [2.79.51] - 2026-10-01
### Fixed
- fix(payments): calculate bundled KTA price into outstanding balance before fulfilling payment order.

## [2.79.50] - 2026-10-01
### Added
- Initial production release of Sangsakala Gen-2 Architecture.
- Complete migration to PostgreSQL 16 Single Source of Truth (SSOT), eliminating legacy Google Sheets and GAS.
- High-concurrency REST API engine powered by Bun + Hono.
- Background asynchronous queue processing with BullMQ + Redis.
- Full multi-event isolation and dynamic slug resolution (`targetEvent` isolation for IHC 2026, Selekcab Garut, etc.).
- Strict canonical FESPATI tie-breaker ranking calculation engine (`+` Inner Bullseye priority, 6s, 5s, Shootoff).
- DOKU payment gateway integration with auto-reconciliation, webhook verification, and WhatsApp payment alerts.
- Digital KTA (Kartu Tanda Anggota) management, renewal verification, and bundled pricing.
- G-BT (Gelanggang & Bantalan) visual tournament field management and dynamic target allocation.
- Live `/health` diagnostic endpoint reporting dynamic version, uptime, and database connectivity.
- E-Sertifikat generation, verification API, and QR code signed authenticity.
- Attendance check-in module with barcode/QR scanning and audio feedback.
- Administrative IT dashboard routes for participant management, stage control, and scoring audits.

### Fixed & Refactored
- Complete eradication of Google Apps Script (GAS) and Google Sheets dependencies.
- Implemented SingleFlight query deduplication preventing database thundering herd.
- Fixed birthdate parsing to ISO format and safe ageAtEvent calculations.
- Fixed KTA renewal detection and eliminated duplicate bundle fee calculation.
- Isolated sandbox/demo-template data from live production events.

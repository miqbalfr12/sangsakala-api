# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.80.2] - 2026-10-01
### Changed
- fix(api): restore missing pkg import in index.ts for /health endpoint

## [2.80.1] - 2026-10-01
### Changed
- fix(payments): prevent postgres invalid input syntax for type uuid

## [2.80.0] - 2026-10-01
### Changed
- feat(log): implementasi winston logging system

## [2.79.51] - 2026-10-01
### Changed
- fix(payments): calculate bundled kta price into outstanding before fulfill

## [2.79.50] - 2026-10-01
### Added
- Initial production release of Sangsakala Gen-2 Architecture.
- Complete migration to PostgreSQL 16 Single Source of Truth (SSOT), eliminating legacy Google Sheets and GAS.
- High-concurrency REST API engine powered by Bun + Hono.
- Background asynchronous queue processing with BullMQ + Redis.
- Full multi-event isolation and dynamic slug resolution.
- Live `/health` diagnostic endpoint reporting dynamic version, uptime, and database connectivity.
- Strict canonical FESPATI tie-breaker ranking calculation with `+` (inner bullseye) priority.

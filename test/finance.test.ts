import { describe, expect, test, beforeAll } from "bun:test";
import { app } from "../src/index";

describe("🏛️ SANGSAKALA FINANCE MODULE - INVARIANT & SECURITY TESTS", () => {
  let adminToken = "";
  let approverToken = "";
  let treasurerToken = "";
  let applicantToken = "";

  let orgId = "";
  let accountId = "";
  let budgetId = "";
  let expenseTxId = "";

  const uniqueSuffix = Date.now().toString().slice(-4);
  const orgCode = `TEST${uniqueSuffix}`;

  // 1. Setup: Register Admin & Organization
  test("1. Registrasi Organisasi & Admin Pertama", async () => {
    const res = await app.request("/api/finance/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationCode: orgCode,
        organizationName: `FESPATI Testing Unit ${uniqueSuffix}`,
        fullName: "Kang Iqbal Admin",
        email: `admin_${uniqueSuffix}@sangsakala.test`,
        phone: "081234567890",
        password: "password123",
      }),
    });

    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.token).toBeDefined();

    adminToken = json.token;
    orgId = json.user.organization.id;
  });

  // 2. Setup: Tambah User Approver, Treasurer, Applicant
  test("2. Admin menambahkan personil: Approver, Treasurer, Applicant", async () => {
    // Tambah Approver (Ketua)
    const resApprover = await app.request("/api/finance/organizations/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fullName: "Ketua Pengcab",
        email: `ketua_${uniqueSuffix}@sangsakala.test`,
        phone: "081234567891",
        password: "password123",
        role: "approver",
      }),
    });
    expect(resApprover.status).toBe(201);

    // Tambah Treasurer (Bendahara)
    const resTreasurer = await app.request("/api/finance/organizations/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fullName: "Bendahara Pengcab",
        email: `bendahara_${uniqueSuffix}@sangsakala.test`,
        phone: "081234567892",
        password: "password123",
        role: "treasurer",
      }),
    });
    expect(resTreasurer.status).toBe(201);

    // Tambah Applicant (Koordinator Logistik)
    const resApplicant = await app.request("/api/finance/organizations/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fullName: "Koordinator Logistik",
        email: `logistik_${uniqueSuffix}@sangsakala.test`,
        phone: "081234567893",
        password: "password123",
        role: "applicant",
      }),
    });
    expect(resApplicant.status).toBe(201);

    // Login sebagai masing-masing user untuk mendapatkan token
    const loginApprover = await app.request("/api/finance/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `ketua_${uniqueSuffix}@sangsakala.test`, password: "password123" }),
    });
    approverToken = (await loginApprover.json()).token;

    const loginTreasurer = await app.request("/api/finance/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `bendahara_${uniqueSuffix}@sangsakala.test`, password: "password123" }),
    });
    treasurerToken = (await loginTreasurer.json()).token;

    const loginApplicant = await app.request("/api/finance/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `logistik_${uniqueSuffix}@sangsakala.test`, password: "password123" }),
    });
    applicantToken = (await loginApplicant.json()).token;

    expect(approverToken).toBeDefined();
    expect(treasurerToken).toBeDefined();
    expect(applicantToken).toBeDefined();
  });

  // 3. Setup: Buka Rekening Kas & Pagu Anggaran
  test("3. Registrasi Rekening Bank & Alokasi Pos Anggaran", async () => {
    // Buat Rekening Bank BSI dengan saldo Rp 50.000.000
    const resAcc = await app.request("/api/finance/organizations/accounts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        accountType: "BANK",
        bankName: "BSI",
        accountNumber: "7123456789",
        accountHolder: "FESPATI PENGDA JABAR",
        initialBalance: 50000000,
      }),
    });
    const accJson = await resAcc.json();
    expect(resAcc.status).toBe(201);
    accountId = accJson.data.id;

    // Buat Pos Budget "Logistik Lapangan" sebesar Rp 15.000.000
    const resBudget = await app.request("/api/finance/budgets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        categoryName: "Logistik Lapangan",
        allocatedAmount: 15000000,
      }),
    });
    const budgetJson = await resBudget.json();
    expect(resBudget.status).toBe(201);
    budgetId = budgetJson.data.id;
  });

  // 4. Submission Pengeluaran oleh Koordinator Logistik
  test("4. Pengaju membuat pengajuan pengeluaran baru (Waiting Approval)", async () => {
    const res = await app.request("/api/finance/expenses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${applicantToken}`,
      },
      body: JSON.stringify({
        budgetId,
        requestedAmount: 5000000,
        vendorName: "PT Logistik Target Panahan",
        destinationBank: "BCA",
        destinationAccount: "1234567890",
        destinationHolder: "Target Panahan Sejahtera",
        notes: "Pengadaan 10 set bantalan eva foam 1x1m",
      }),
    });

    const json = await res.json();
    expect(res.status).toBe(201);
    expect(json.data.txRecord.status).toBe("WAITING_APPROVAL");
    expenseTxId = json.data.txRecord.id;
  });

  // 5. 🛡️ ANTI-FRAUD TEST #1: Pengaju Dilarang Self-Approval
  test("5. [ANTI-FRAUD #1] Pengaju mencoba meng-approve pengajuannya sendiri (Harus Ditolak)", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}/decision`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${applicantToken}`,
      },
      body: JSON.stringify({
        decision: "APPROVE",
        reason: "Disetujui oleh pengaju sendiri",
      }),
    });

    // Harap 403 Forbidden karena role applicant bukan approver
    expect(res.status).toBe(403);
  });

  // 6. 🛡️ ANTI-FRAUD TEST #2: Bendahara Dilarang Bayar Sebelum Di-Approve Ketua
  test("6. [ANTI-FRAUD #2] Bendahara mencoba membayar transaksi sebelum di-approve (Harus Ditolak)", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}/pay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${treasurerToken}`,
      },
      body: JSON.stringify({
        accountId,
        paymentReference: "TRF-TEST-001",
        proofFileUrl: "https://sangsakala.com/uploads/bukti1.jpg",
        paidAmount: 5000000,
      }),
    });

    expect(res.status).toBe(400);
  });

  // 7. Ketua Meng-Approve Transaksi
  test("7. Ketua (Approver) menyetujui pengajuan -> Status berubah READY_TO_PAY", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}/decision`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${approverToken}`,
      },
      body: JSON.stringify({
        decision: "APPROVE",
        approvedAmount: 4800000, // Disetujui Rp 4.800.000 (ada diskon)
        reason: "Disetujui dengan penyesuaian diskon vendor",
      }),
    });

    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.status).toBe("READY_TO_PAY");
    expect(json.approvedAmount).toBe(4800000);
  });

  // 8. 🛡️ ANTI-FRAUD TEST #3: Bendahara Dilarang Bayar Melebihi Nominal Approved
  test("8. [ANTI-FRAUD #3] Bendahara mencoba bayar Rp 5.000.000 padahal diapprove Rp 4.800.000 (Harus Ditolak)", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}/pay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${treasurerToken}`,
      },
      body: JSON.stringify({
        accountId,
        paymentReference: "TRF-TEST-OVER",
        proofFileUrl: "https://sangsakala.com/uploads/bukti2.jpg",
        paidAmount: 5000000,
      }),
    });

    expect(res.status).toBe(422);
  });

  // 9. Bendahara Membayar Sesuai Nominal Approved
  test("9. Bendahara mengeksekusi pembayaran sah -> Status POSTED & Jurnal Terbentuk", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}/pay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${treasurerToken}`,
      },
      body: JSON.stringify({
        accountId,
        paymentReference: "BSI-TRF-998811",
        proofFileUrl: "https://sangsakala.com/uploads/bukti_sah.jpg",
        paidAmount: 4800000,
        notes: "Lunas transfer BSI Mobile",
      }),
    });

    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.status).toBe("POSTED");
    expect(json.journalNumber).toBeDefined();
  });

  // 10. 🛡️ ANTI-FRAUD TEST #4: Zero-Deletion (Larangan Hapus Transaksi)
  test("10. [ANTI-FRAUD #4] Menghapus transaksi yang sudah POSTED harus DITOLAK 405", async () => {
    const res = await app.request(`/api/finance/expenses/${expenseTxId}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${adminToken}`,
      },
    });

    expect(res.status).toBe(405);
  });

  // 11. Cek Ringkasan Laporan Dashboard
  test("11. Verifikasi Ringkasan Dashboard Laporan Keuangan", async () => {
    const res = await app.request("/api/finance/reports/summary", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${adminToken}`,
      },
    });

    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.totalExpense).toBe(4800000);
    expect(json.data.totalBalance).toBe(50000000 - 4800000); // 45.200.000
    expect(json.data.budgetOverview.totalPaid).toBe(4800000);
  });
});

import { db } from "../db";
import { mailDomains, mailUsers } from "../db/schema";
import { eq } from "drizzle-orm";
import { password } from "bun";

async function main() {
  console.log("🚀 [Seed] Membuat Akun Email Pertama...");

  // 1. Cek atau Buat Domain
  let domain = await db.query.mailDomains.findFirst({
    where: eq(mailDomains.name, "sangsakala.com"),
  });

  if (!domain) {
    const inserted = await db.insert(mailDomains).values({
      name: "sangsakala.com",
      isActive: true,
    }).returning();
    domain = inserted[0];
    console.log("✅ Domain 'sangsakala.com' berhasil didaftarkan.");
  } else {
    console.log("ℹ️ Domain 'sangsakala.com' sudah ada.");
  }

  // 2. Buat Admin User
  const email = "admin@sangsakala.com";
  const passText = "SangsakalaMail2026!"; // Password login email
  const existingUser = await db.query.mailUsers.findFirst({
    where: eq(mailUsers.email, email),
  });

  if (!existingUser) {
    // Hash password menggunakan bcrypt (Dovecot compatible format: $2b$ atau $2a$)
    const hash = await password.hash(passText, "bcrypt");

    await db.insert(mailUsers).values({
      domainId: domain.id,
      email: email,
      passwordHash: hash,
      quotaBytes: 1073741824, // 1GB
      waNumber: "6281234567890", // Ganti dengan nomor WA admin untuk notif
      isActive: true,
    });
    console.log(`✅ Akun '${email}' berhasil dibuat!`);
    console.log(`🔑 Password: ${passText}`);
  } else {
    console.log(`ℹ️ Akun '${email}' sudah ada.`);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("🔥 Error:", err);
  process.exit(1);
});

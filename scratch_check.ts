import { db } from "./src/db/index.js";
import { paymentTransactions, participants, participantCategories, ktaMembers } from "./src/db/schema.js";
import { eq } from "drizzle-orm";

async function check() {
  const orderId = "ORD-1790835128103";
  
  console.log("=== PAYMENT TRANSACTIONS ===");
  const txs = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, orderId));
  console.log(JSON.stringify(txs, null, 2));

  console.log("\n=== PARTICIPANTS ===");
  const parts = await db.select().from(participants).where(eq(participants.orderId, orderId));
  console.log(JSON.stringify(parts, null, 2));

  if (parts.length > 0) {
    const pIds = parts.map(p => p.id);
    for (const pId of pIds) {
      console.log(`\n=== CATEGORIES FOR ${pId} ===`);
      const cats = await db.select().from(participantCategories).where(eq(participantCategories.participantId, pId));
      console.log(JSON.stringify(cats, null, 2));
      
      console.log(`\n=== KTA FOR ${pId} ===`);
      const kta = await db.select().from(ktaMembers).where(eq(ktaMembers.participantId, pId));
      console.log(JSON.stringify(kta, null, 2));
    }
  }

  process.exit(0);
}

check();

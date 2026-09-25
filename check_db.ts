import { db } from './src/db';
import { sql } from 'drizzle-orm';

async function run() {
  try {
    await db.execute(sql`ALTER TABLE participants ADD COLUMN evaluation_tag TEXT`);
    console.log("Column evaluation_tag added successfully.");
  } catch (e: any) {
    if (e.message.includes('already exists')) {
      console.log("Column evaluation_tag already exists.");
    } else {
      console.error(e);
    }
  }
  process.exit(0);
}
run();

import { db } from "../../db";
import { finAuditLogs } from "../../db/schema";

export interface AuditLogParams {
  organizationId: string;
  eventId?: string | null;
  userId: string;
  action: "CREATE" | "SUBMIT" | "APPROVE" | "REJECT" | "REQUEST_REVISION" | "PAY" | "POST" | "REVERSE";
  entityName: string;
  entityId: string;
  previousData?: any;
  newData?: any;
  reason?: string;
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Mencatat jejak audit keuangan yang bersifat immutable ke tabel fin_audit_logs
 */
export async function recordFinAudit(params: AuditLogParams) {
  try {
    await db.insert(finAuditLogs).values({
      organizationId: params.organizationId,
      eventId: params.eventId || null,
      userId: params.userId,
      action: params.action,
      entityName: params.entityName,
      entityId: params.entityId,
      previousData: params.previousData || null,
      newData: params.newData || null,
      reason: params.reason || null,
      ipAddress: params.ipAddress || null,
      userAgent: params.userAgent || null,
    });
  } catch (err: any) {
    console.error("⚠️ [FinAudit Error]: Gagal menyimpan audit log keuangan:", err?.message);
  }
}

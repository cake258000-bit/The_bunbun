import {
  isValidSafeId,
  readJsonBody,
  rtdbRequest,
  sanitizeString,
  sendJson,
  setApiHeaders,
  verifyAdminRequest,
  type VercelApiRequest,
  type VercelApiResponse,
} from '../_rtdb';

const ALLOWED_STATUSES = new Set([
  'pending',
  'pending_review',
  'confirmed',
  'approved',
  'active',
  'returned',
  'cancelled',
]);

function resolveBookingId(req: VercelApiRequest): string {
  const raw = req.query?.id;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim();
  const urlPath = (req.url || '').split('?')[0];
  const segments = urlPath.split('/').filter(Boolean);
  return segments[segments.length - 1] || '';
}

export default async function handler(req: VercelApiRequest, res: VercelApiResponse): Promise<void> {
  setApiHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const bookingId = resolveBookingId(req);
  if (!isValidSafeId(bookingId)) {
    sendJson(res, 400, { ok: false, error: 'รหัสคิวไม่ถูกต้อง' });
    return;
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    sendJson(res, auth.status, { ok: false, error: auth.message });
    return;
  }

  if (req.method === 'GET') {
    try {
      const result = await rtdbRequest<Record<string, unknown>>('GET', `bookings/${bookingId}`);
      if (!result.ok) {
        sendJson(res, result.status, { ok: false, error: result.message });
        return;
      }
      if (!result.data) {
        sendJson(res, 404, { ok: false, error: 'ไม่พบคิวนี้' });
        return;
      }
      sendJson(res, 200, { ok: true, booking: result.data });
      return;
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'ดึงข้อมูลคิวไม่สำเร็จ',
      });
      return;
    }
  }

  if (req.method === 'PATCH') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ข้อมูลคำขอไม่ถูกต้อง',
      });
      return;
    }

    try {
      const currentRes = await rtdbRequest<Record<string, unknown>>('GET', `bookings/${bookingId}`);
      if (!currentRes.ok) {
        sendJson(res, currentRes.status, { ok: false, error: currentRes.message });
        return;
      }
      if (!currentRes.data) {
        sendJson(res, 404, { ok: false, error: 'ไม่พบคิวที่ต้องการอนุมัติหรือแก้ไข' });
        return;
      }

      const current = currentRes.data;
      const nowIso = new Date().toISOString();
      const action = typeof body.action === 'string' ? body.action : '';
      const patch: Record<string, unknown> = { updatedAt: nowIso };
      let slotStatus: string | null = null;

      if (action === 'toggle_deposit') {
        const nextPaid = !(current.depositPaid === true);
        patch.depositPaid = nextPaid;
        patch.depositStatus = nextPaid ? 'paid_held' : 'pending_verify';
        patch.depositPaidAt = nextPaid ? nowIso : '';
        if (nextPaid && current.status === 'pending') {
          patch.status = 'confirmed';
          slotStatus = 'reserved';
        }
      } else {
        const requestedStatus =
          typeof body.status === 'string' ? body.status.trim() : '';
        if (requestedStatus) {
          if (!ALLOWED_STATUSES.has(requestedStatus)) {
            sendJson(res, 400, { ok: false, error: 'สถานะคิวไม่ถูกต้อง' });
            return;
          }
          patch.status = requestedStatus;
          if (requestedStatus === 'confirmed' || requestedStatus === 'active') {
            patch.depositPaid = true;
            if (!current.depositStatus || current.depositStatus === 'pending_verify') {
              patch.depositStatus = 'paid_held';
              patch.depositPaidAt =
                typeof current.depositPaidAt === 'string' && current.depositPaidAt
                  ? current.depositPaidAt
                  : nowIso;
            }
            slotStatus = requestedStatus === 'active' ? 'active' : 'reserved';
          } else if (requestedStatus === 'returned') {
            patch.depositPaid = true;
            patch.depositStatus = 'refunded';
            patch.depositRefundedAt = nowIso;
            slotStatus = 'completed';
          } else if (requestedStatus === 'cancelled') {
            slotStatus = 'cancelled';
          }
        }
        if (body.adminNote !== undefined) {
          patch.adminNote = sanitizeString(body.adminNote, 300);
        }
        if (body.depositPaid === true || body.depositPaid === false) {
          patch.depositPaid = body.depositPaid;
        }
      }

      const updateRes = await rtdbRequest<Record<string, unknown>>(
        'PATCH',
        `bookings/${bookingId}`,
        patch,
      );
      if (!updateRes.ok) {
        sendJson(res, updateRes.status, { ok: false, error: updateRes.message });
        return;
      }

      if (slotStatus) {
        await rtdbRequest('PATCH', `availability/slot_${bookingId}`, { status: slotStatus });
      }

      sendJson(res, 200, {
        ok: true,
        id: bookingId,
        booking: { ...current, ...patch },
      });
      return;
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'อัปเดตคิวไม่สำเร็จ',
      });
      return;
    }
  }

  if (req.method === 'DELETE') {
    try {
      const delBook = await rtdbRequest('DELETE', `bookings/${bookingId}`);
      if (!delBook.ok) {
        sendJson(res, delBook.status, { ok: false, error: delBook.message });
        return;
      }
      await rtdbRequest('DELETE', `availability/slot_${bookingId}`);
      sendJson(res, 200, { ok: true, deletedId: bookingId });
      return;
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'ลบคิวไม่สำเร็จ',
      });
      return;
    }
  }

  sendJson(res, 405, { ok: false, error: `Method ${req.method || 'UNKNOWN'} not allowed` });
}

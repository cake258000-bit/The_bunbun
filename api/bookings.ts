import crypto from 'node:crypto';
import {
  isValidDateKey,
  isValidSafeId,
  readJsonBody,
  rtdbRequest,
  sanitizeImageDataUrl,
  sanitizeString,
  sendJson,
  setApiHeaders,
  verifyAdminRequest,
  type VercelApiRequest,
  type VercelApiResponse,
} from './_rtdb';

export default async function handler(req: VercelApiRequest, res: VercelApiResponse): Promise<void> {
  setApiHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method === 'GET') {
    const auth = await verifyAdminRequest(req);
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: auth.message });
      return;
    }

    try {
      const result = await rtdbRequest<Record<string, Record<string, unknown>>>('GET', 'bookings');
      if (!result.ok) {
        sendJson(res, result.status, { ok: false, error: result.message });
        return;
      }
      const rawMap = result.data || {};
      const orders = Object.entries(rawMap)
        .filter(([, val]) => val && typeof val === 'object')
        .map(([key, val]) => ({
          ...val,
          id: typeof val.id === 'string' && val.id ? val.id : key,
        }))
        .sort((a, b) =>
          String((b as { createdAt?: unknown }).createdAt || '').localeCompare(
            String((a as { createdAt?: unknown }).createdAt || ''),
          ),
        );
      sendJson(res, 200, { ok: true, orders });
      return;
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'ดึงรายการคิวไม่สำเร็จ',
      });
      return;
    }
  }

  if (req.method === 'POST') {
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

    const rawBooking =
      body.booking && typeof body.booking === 'object' && !Array.isArray(body.booking)
        ? (body.booking as Record<string, unknown>)
        : body;
    const rawSlot =
      body.slot && typeof body.slot === 'object' && !Array.isArray(body.slot)
        ? (body.slot as Record<string, unknown>)
        : null;

    const candidateId = rawBooking.id;
    const bookingId = isValidSafeId(candidateId)
      ? candidateId
      : `bk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const slotId = rawSlot && isValidSafeId(rawSlot.id) ? rawSlot.id : `slot_${bookingId}`;

    const cameraId = sanitizeString(rawBooking.cameraId, 128);
    const cameraName = sanitizeString(rawBooking.cameraName, 100) || cameraId;
    const customerName = sanitizeString(rawBooking.customerName, 100);
    const phone = sanitizeString(rawBooking.phone, 20);
    const guardianPhone = sanitizeString(rawBooking.guardianPhone, 20);
    const socialHandle = sanitizeString(rawBooking.socialHandle, 120);
    const facebookHandle = sanitizeString(rawBooking.facebookHandle, 120);
    const dateKey = sanitizeString(rawBooking.dateKey, 10);
    const startIso = sanitizeString(rawBooking.startIso, 40);
    const endIso = sanitizeString(rawBooking.endIso, 40);
    const rentalType = rawBooking.rentalType === 'hourly' ? 'hourly' : 'daily';
    const handoffMethod =
      rawBooking.handoffMethod === 'pickup' || rawBooking.handoffMethod === 'shipping'
        ? rawBooking.handoffMethod
        : 'grab';

    if (!isValidSafeId(cameraId)) {
      sendJson(res, 400, { ok: false, error: 'cameraId ไม่ถูกต้อง' });
      return;
    }
    if (!customerName || phone.length < 8 || guardianPhone.length < 8) {
      sendJson(res, 400, { ok: false, error: 'กรุณากรอกชื่อ เบอร์ผู้เช่า และเบอร์ผู้ปกครองให้ครบถ้วน' });
      return;
    }
    if (!socialHandle || !facebookHandle) {
      sendJson(res, 400, { ok: false, error: 'กรุณากรอกบัญชี IG และ Facebook ให้ครบถ้วน' });
      return;
    }
    if (!isValidDateKey(dateKey) || !startIso || !endIso) {
      sendJson(res, 400, { ok: false, error: 'วันและเวลาเช่าไม่ถูกต้อง' });
      return;
    }
    if (rawBooking.damageLiabilityAccepted !== true) {
      sendJson(res, 400, { ok: false, error: 'กรุณายอมรับเงื่อนไขความรับผิดชอบความเสียหายก่อนจอง' });
      return;
    }

    const kycReused = rawBooking.kycReused === true;
    let idCardImage = '';
    let selfieWithIdImage = '';
    let paymentSlipImage = '';
    try {
      idCardImage = sanitizeImageDataUrl(rawBooking.idCardImage);
      selfieWithIdImage = sanitizeImageDataUrl(rawBooking.selfieWithIdImage);
      paymentSlipImage = sanitizeImageDataUrl(rawBooking.paymentSlipImage);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : 'รูปภาพไม่ถูกต้อง',
      });
      return;
    }

    if (!paymentSlipImage || paymentSlipImage.length < 20) {
      sendJson(res, 400, { ok: false, error: 'กรุณาแนบสลิปโอนเงินให้ครบถ้วน' });
      return;
    }
    if (!kycReused && (idCardImage.length < 20 || selfieWithIdImage.length < 20)) {
      sendJson(res, 400, { ok: false, error: 'กรุณาแนบรูปบัตรประชาชนและรูปเซลฟี่คู่บัตรให้ครบถ้วน' });
      return;
    }
    if (idCardImage.length + selfieWithIdImage.length + paymentSlipImage.length > 780000) {
      sendJson(res, 400, { ok: false, error: 'ขนาดไฟล์รูปทั้ง 3 ใบรวมกันใหญ่เกินกำหนด' });
      return;
    }

    const nowIso = new Date().toISOString();
    const toSafeInt = (v: unknown, min: number, max: number, fallback: number) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
    };
    const toSafeMoney = (v: unknown, max = 500000) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : 0;
    };

    const receiptToken =
      typeof rawBooking.receiptToken === 'string' && /^[a-f0-9]{16,64}$/i.test(rawBooking.receiptToken)
        ? rawBooking.receiptToken
        : crypto.randomBytes(16).toString('hex');

    const savedBooking = {
      id: bookingId,
      customerUid: sanitizeString(rawBooking.customerUid, 128) || `guest_${bookingId}`,
      customerEmail: sanitizeString(rawBooking.customerEmail, 150),
      customerName,
      phone,
      phoneHash: sanitizeString(rawBooking.phoneHash, 64),
      customerAddress: sanitizeString(rawBooking.customerAddress, 300),
      guardianPhone,
      socialPlatform: 'IG',
      socialHandle,
      facebookHandle,
      lineContacted: Boolean(rawBooking.lineContacted),
      cameraId,
      cameraName,
      rentalType,
      dateKey,
      startIso,
      endIso,
      durationCount: toSafeInt(rawBooking.durationCount, 1, 365, 1),
      extraBatteries: toSafeInt(rawBooking.extraBatteries, 0, 10, 0),
      rentReflex: Boolean(rawBooking.rentReflex),
      reflexFee: toSafeMoney(rawBooking.reflexFee),
      freeKeychainGift: Boolean(rawBooking.freeKeychainGift),
      pointsRedeemed: toSafeInt(rawBooking.pointsRedeemed, 0, 1000, 0),
      promoCode: sanitizeString(rawBooking.promoCode, 30),
      usedFreeSixth: Boolean(rawBooking.usedFreeSixth),
      handoffMethod,
      shippingFee: toSafeMoney(rawBooking.shippingFee),
      deliveryStatus: 'preparing',
      rulesAccepted: true,
      damageLiabilityAccepted: true,
      socialVerifiedAccepted: true,
      pdpaConsentAccepted: true,
      subtotal: toSafeMoney(rawBooking.subtotal),
      discountAmount: toSafeMoney(rawBooking.discountAmount),
      totalPrice: toSafeMoney(rawBooking.totalPrice),
      depositAmount: toSafeMoney(rawBooking.depositAmount),
      depositIncludedInTotal: true,
      depositPaid: false,
      depositStatus: 'pending_verify',
      idCardImage,
      selfieWithIdImage,
      kycReused,
      paymentSlipImage,
      receiptToken,
      status: 'pending',
      pointsEarned: toSafeInt(rawBooking.pointsEarned, 0, 100000, 0),
      pointsAwarded: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const savedSlot = {
      id: slotId,
      cameraId,
      cameraName,
      bookingId,
      rentalType,
      dateKey,
      startIso: rawSlot ? sanitizeString(rawSlot.startIso, 40) || startIso : startIso,
      endIso: rawSlot ? sanitizeString(rawSlot.endIso, 40) || endIso : endIso,
      status: 'reserved',
      customerUid: savedBooking.customerUid,
      createdAt: nowIso,
    };

    try {
      const saveBook = await rtdbRequest('PUT', `bookings/${bookingId}`, savedBooking);
      if (!saveBook.ok) {
        sendJson(res, saveBook.status, { ok: false, error: `บันทึกคิวไม่สำเร็จ: ${saveBook.message}` });
        return;
      }
      const saveSlot = await rtdbRequest('PUT', `availability/${slotId}`, savedSlot);
      if (!saveSlot.ok) {
        sendJson(res, 201, {
          ok: true,
          id: bookingId,
          booking: savedBooking,
          slotWarning: saveSlot.message,
        });
        return;
      }
      sendJson(res, 201, {
        ok: true,
        id: bookingId,
        booking: savedBooking,
        createdSlot: {
          id: savedSlot.id,
          cameraId: savedSlot.cameraId,
          rentalType: savedSlot.rentalType,
          dateKey: savedSlot.dateKey,
          startIso: savedSlot.startIso,
          endIso: savedSlot.endIso,
          status: savedSlot.status,
        },
      });
      return;
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'บันทึกคิวไม่สำเร็จ',
      });
      return;
    }
  }

  sendJson(res, 405, { ok: false, error: `Method ${req.method || 'UNKNOWN'} not allowed` });
}

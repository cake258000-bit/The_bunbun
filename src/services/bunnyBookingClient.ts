export type RentalType = 'hourly' | 'daily';

export const EVIDENCE_LINE_ONLY_NOTICE =
  'ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น';

export interface BunnyBookingInput {
  cameraModel: string;
  customerName: string;
  phone: string;
  socialProfile: string;
  rentalType: RentalType;
  duration: number;
  pickupSlot: string;
  totalPrice: number;
  deposit: number;
  lineOaId?: string;
}

export interface BunnyBookingRecord extends BunnyBookingInput {
  id: string;
  createdAt: string;
  status: 'pending_review' | 'approved';
  source?: 'api' | 'local';
}

const LOCAL_KEY = 'thebunny_cammy_queue_v2';

function readLocal(): BunnyBookingRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeLocal(list: BunnyBookingRecord[]): void {
  try {
    // Store only minimal booking metadata (never evidence photos)
    const sanitized: BunnyBookingRecord[] = list.map((item) => ({
      id: item.id,
      cameraModel: item.cameraModel,
      customerName: item.customerName,
      phone: item.phone,
      socialProfile: item.socialProfile,
      rentalType: item.rentalType,
      duration: item.duration,
      pickupSlot: item.pickupSlot,
      totalPrice: item.totalPrice,
      deposit: item.deposit,
      lineOaId: item.lineOaId,
      createdAt: item.createdAt,
      status: item.status,
      source: item.source,
    }));
    localStorage.setItem(LOCAL_KEY, JSON.stringify(sanitized));
  } catch {
    // Prevent localStorage quota errors from breaking checkout UX
  }
}

export function buildBunnyLineUrl(input: BunnyBookingInput, note?: string): string {
  const rawOa = (input.lineOaId || '@960njzha').trim() || '@960njzha';
  const oa = rawOa.startsWith('@') ? rawOa : `@${rawOa}`;
  const lines = [
    'แจ้งจองคิว @Thebunny_cammy',
    `รุ่น: ${input.cameraModel}`,
    `ชื่อ: ${input.customerName}`,
    `เบอร์: ${input.phone}`,
    `โซเชียล: ${input.socialProfile}`,
    `รับ/ส่ง: ${input.pickupSlot}`,
    `ยอดเช่า: ฿${input.totalPrice} | มัดจำ: ฿${input.deposit}`,
    EVIDENCE_LINE_ONLY_NOTICE,
  ];
  if (note) lines.push(`หมายเหตุ: ${note}`);
  return `https://line.me/R/oaMessage/${encodeURIComponent(oa)}/?${encodeURIComponent(lines.join('\n'))}`;
}

/**
 * ฝั่งลูกค้า: บันทึกเฉพาะข้อมูลการจอง (ไม่เก็บ/ไม่ส่งรูปหลักฐานผ่านเว็บ) ผ่าน POST /api/bookings
 * พร้อมลิงก์ LINE @960njzha ให้ลูกค้าส่งรูปหลักฐานในแชทเท่านั้น
 */
export async function submitBunnyBooking(
  input: BunnyBookingInput,
): Promise<{
  ok: true;
  mode: 'api' | 'local_fallback';
  booking: BunnyBookingRecord;
  lineUrl: string;
  warning?: string;
}> {
  const draft: BunnyBookingRecord = {
    cameraModel: input.cameraModel.trim(),
    customerName: input.customerName.trim(),
    phone: input.phone.trim(),
    socialProfile: input.socialProfile.trim(),
    rentalType: input.rentalType,
    duration: input.duration,
    pickupSlot: input.pickupSlot.trim(),
    totalPrice: input.totalPrice,
    deposit: input.deposit,
    lineOaId: input.lineOaId,
    id: `bk_${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    status: 'pending_review',
    source: 'local',
  };

  const lineUrl = buildBunnyLineUrl(input);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch('/api/bookings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal: controller.signal,
      body: JSON.stringify(draft),
    });

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) {
      throw new Error(`HTTP ${res.status} (ไม่ใช่ JSON)`);
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      id?: string;
      error?: string;
    };
    if (res.ok && data?.ok) {
      const saved: BunnyBookingRecord = {
        ...draft,
        id: data.id || draft.id,
        source: 'api',
      };
      return { ok: true, mode: 'api', booking: saved, lineUrl };
    }
    throw new Error(data?.error || `HTTP ${res.status}`);
  } catch (err: unknown) {
    const current = readLocal();
    current.unshift(draft);
    writeLocal(current);
    return {
      ok: true,
      mode: 'local_fallback',
      booking: draft,
      lineUrl,
      warning:
        err instanceof Error
          ? err.message
          : 'ส่งหลังบ้านไม่สำเร็จ เก็บคิวสำรองไว้แล้ว',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ฝั่งแอดมิน: ดึงคิว (รวมทั้งจาก API และคิวสำรองในเครื่อง) โดยส่งคีย์ผ่าน Header เท่านั้น
 */
export async function loadBunnyAdminBookings(adminKey: string): Promise<BunnyBookingRecord[]> {
  const localList = readLocal().map((x) => ({ ...x, source: 'local' as const }));
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const cleanKey = adminKey.trim();
    if (cleanKey) {
      headers['x-admin-key'] = cleanKey;
    }
    const res = await fetch('/api/bookings', { headers });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !ct.includes('application/json')) {
      return localList;
    }
    const data = (await res.json().catch(() => ({}))) as {
      bookings?: BunnyBookingRecord[];
      orders?: BunnyBookingRecord[];
    };
    const rawList = Array.isArray(data?.bookings)
      ? data.bookings
      : Array.isArray(data?.orders)
        ? data.orders
        : [];
    const apiList: BunnyBookingRecord[] = rawList.map((x) => ({
      id: x.id,
      cameraModel: x.cameraModel,
      customerName: x.customerName,
      phone: x.phone,
      socialProfile: x.socialProfile,
      rentalType: x.rentalType,
      duration: x.duration,
      pickupSlot: x.pickupSlot,
      totalPrice: x.totalPrice,
      deposit: x.deposit,
      lineOaId: x.lineOaId,
      createdAt: x.createdAt,
      status: x.status,
      source: 'api' as const,
    }));
    return [...apiList, ...localList];
  } catch {
    return localList;
  }
}

/**
 * ฝั่งแอดมิน: กด "รับคิว & ลบออก" จบในฟังก์ชันเดียว (PATCH -> DELETE)
 */
export async function acceptAndDeleteBunnyBooking(
  booking: Pick<BunnyBookingRecord, 'id' | 'source'>,
  adminKey: string,
): Promise<void> {
  if (booking.source === 'local') {
    writeLocal(readLocal().filter((x) => x.id !== booking.id));
    return;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-admin-key': adminKey.trim(),
  };
  const patchRes = await fetch(`/api/bookings/${encodeURIComponent(booking.id)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'approved' }),
  });
  if (!patchRes.ok) {
    throw new Error('อัปเดตสถานะรับคิวไม่สำเร็จ');
  }

  const delRes = await fetch(`/api/bookings/${encodeURIComponent(booking.id)}`, {
    method: 'DELETE',
    headers,
  });
  if (!delRes.ok) {
    throw new Error('ลบคิวออกจากระบบไม่สำเร็จ');
  }
}

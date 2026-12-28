export type RentalType = 'hourly' | 'daily';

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

export interface BunnyBookingFiles {
  idCard: File;
  selfieWithId: File;
  slip: File;
}

export interface BunnyBookingRecord extends BunnyBookingInput {
  id: string;
  createdAt: string;
  status: 'pending_review' | 'approved';
  docsTotalKB: number;
  idCardImg: string;
  selfieImg: string;
  slipImg: string;
  source?: 'api' | 'local';
}

const LOCAL_KEY = 'thebunny_cammy_queue_v2';

function estimateDataUrlBytes(dataUrl: string): number {
  const b64 = dataUrl.split(',')[1] || '';
  return Math.round((b64.length * 3) / 4);
}

async function compressDoc(file: File, targetBytes: number): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const profiles = [
    { maxSide: 840, quality: 0.5 },
    { maxSide: 700, quality: 0.4 },
    { maxSide: 580, quality: 0.32 },
    { maxSide: 460, quality: 0.25 },
  ];

  let out = '';
  try {
    for (const p of profiles) {
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = Math.min(1, p.maxSide / Math.max(1, longest));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas context unavailable');

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      out = canvas.toDataURL('image/jpeg', p.quality);
      if (estimateDataUrlBytes(out) <= targetBytes) break;
    }
  } finally {
    bitmap.close?.();
  }

  return out;
}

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
    // Strip heavy/sensitive ID & selfie base64 images before persisting locally
    const sanitized = list.map((item) => ({
      ...item,
      idCardImg: '',
      selfieImg: '',
      slipImg: '',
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
    'แนบรูป 3 ช่อง (บัตร, เซลฟี่คู่บัตร, สลิป) ในแชทนี้',
  ];
  if (note) lines.push(`หมายเหตุ: ${note}`);
  return `https://line.me/R/oaMessage/${encodeURIComponent(oa)}/?${encodeURIComponent(lines.join('\n'))}`;
}

/**
 * ฝั่งลูกค้า: บีบอัดรูป 3 ช่อง + ส่ง POST /api/bookings + สำรองข้อมูลคิวและลิงก์ LINE อัตโนมัติ
 */
export async function submitBunnyBooking(
  input: BunnyBookingInput,
  files: BunnyBookingFiles,
): Promise<{
  ok: true;
  mode: 'api' | 'local_fallback';
  booking: BunnyBookingRecord;
  lineUrl: string;
  warning?: string;
}> {
  if (!files.idCard || !files.selfieWithId || !files.slip) {
    throw new Error('กรุณาแนบรูปให้ครบทั้ง 3 ช่อง');
  }

  const [idCardImg, selfieImg, slipImg] = await Promise.all([
    compressDoc(files.idCard, 130_000),
    compressDoc(files.selfieWithId, 100_000),
    compressDoc(files.slip, 90_000),
  ]);

  const docsTotalKB = Math.round(
    (estimateDataUrlBytes(idCardImg) +
      estimateDataUrlBytes(selfieImg) +
      estimateDataUrlBytes(slipImg)) /
      1024,
  );

  const draft: BunnyBookingRecord = {
    ...input,
    id: `bk_${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    status: 'pending_review',
    docsTotalKB,
    idCardImg,
    selfieImg,
    slipImg,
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
      booking: { ...draft, idCardImg: '', selfieImg: '', slipImg: '' },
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
      ...x,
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

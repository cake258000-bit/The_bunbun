import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_ADMIN_EMAIL = 'cake.258000@gmail.com';
const DEFAULT_PROJECT_ID = 'potent-edge-4w2pc';

export interface VercelApiRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

export interface VercelApiResponse extends ServerResponse {
  status?: (code: number) => VercelApiResponse;
  json?: (body: unknown) => VercelApiResponse;
}

interface RtdbConfig {
  baseUrl: string;
  secret: string;
}

let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

export function isValidSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

export function isValidDateKey(value: unknown): value is string {
  return typeof value === 'string' && DATE_KEY_RE.test(value);
}

export function sanitizeString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

export function sanitizeImageDataUrl(value: unknown, maxLen = 350000): string {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  if (!clean) return '';
  if (!clean.startsWith('data:image/')) {
    throw new Error('รูปแบบรูปภาพไม่ถูกต้อง (ต้องขึ้นต้นด้วย data:image/)');
  }
  if (clean.length > maxLen) {
    throw new Error(`ขนาดรูปภาพเกินขีดจำกัด (${Math.round(clean.length / 1024)} KB)`);
  }
  return clean;
}

export function setApiHeaders(req: VercelApiRequest, res: VercelApiResponse): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const host = typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host']
    : typeof req.headers.host === 'string'
      ? req.headers.host
      : '';
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
    } catch {
      // Ignore malformed Origin header
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Booking-Key,X-Admin-Key');
}

export function sendJson(res: VercelApiResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  if (typeof res.json === 'function') {
    if (typeof res.status === 'function') {
      res.status(statusCode);
    }
    res.json(payload);
    return;
  }
  res.end(JSON.stringify(payload));
}

export function getRtdbConfig(): RtdbConfig {
  const rawUrl = (process.env.FIREBASE_RTDB_URL || '').trim().replace(/\/+$/, '');
  const secret = (process.env.FIREBASE_RTDB_SECRET || '').trim();
  if (!rawUrl || !secret) {
    throw new Error('Server env missing: กรุณาตั้งค่า FIREBASE_RTDB_URL และ FIREBASE_RTDB_SECRET ใน Vercel');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('FIREBASE_RTDB_URL รูปแบบ URL ไม่ถูกต้อง');
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowedHost =
    hostname.endsWith('.firebaseio.com') || hostname.endsWith('.firebasedatabase.app');
  if (parsed.protocol !== 'https:' || !allowedHost) {
    throw new Error('FIREBASE_RTDB_URL ต้องเป็น https://*.firebaseio.com หรือ https://*.firebasedatabase.app เท่านั้น');
  }
  return {
    baseUrl: `${parsed.origin}`,
    secret,
  };
}

export async function rtdbRequest<T>(
  method: 'GET' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ ok: true; data: T | null } | { ok: false; status: number; message: string }> {
  const { baseUrl, secret } = getRtdbConfig();
  const cleanPath = path.replace(/^\/+/, '').replace(/\.json$/i, '');
  const url = `${baseUrl}/${cleanPath}.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: text ? text.slice(0, 300) : `RTDB HTTP ${res.status}`,
    };
  }
  if (!text || text === 'null') {
    return { ok: true, data: null };
  }
  try {
    return { ok: true, data: JSON.parse(text) as T };
  } catch {
    return { ok: false, status: 502, message: 'RTDB returned invalid JSON' };
  }
}

export async function readJsonBody(
  req: VercelApiRequest,
  maxBytes = 2 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      throw new Error('ขนาดข้อมูลคำขอเกินขีดจำกัด (2 MB)');
    }
    const parsed = JSON.parse(req.body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('รูปแบบ JSON ไม่ถูกต้อง');
    }
    return parsed as Record<string, unknown>;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('ขนาดข้อมูลคำขอเกินขีดจำกัด (2 MB)');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    throw new Error('ไม่พบข้อมูล JSON ในคำขอ');
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('รูปแบบ JSON ไม่ถูกต้อง');
  }
  return parsed as Record<string, unknown>;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function decodeBase64Url(input: string): Buffer {
  const padLen = (4 - (input.length % 4)) % 4;
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(normalized, 'base64');
}

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (certCache && certCache.expiresAt > now) {
    return certCache.certs;
  }
  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new Error('ไม่สามารถตรวจสอบใบรับรอง Firebase Auth ได้');
  }
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlSec = maxAgeMatch ? Math.max(60, Math.min(3600, Number(maxAgeMatch[1]))) : 600;
  certCache = { certs, expiresAt: now + ttlSec * 1000 };
  return certs;
}

async function verifyFirebaseAdminIdToken(token: string): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  };
  try {
    header = JSON.parse(decodeBase64Url(headerB64).toString('utf8'));
    payload = JSON.parse(decodeBase64Url(payloadB64).toString('utf8'));
  } catch {
    return false;
  }
  if (header.alg !== 'RS256' || !header.kid) return false;

  const projectId = (process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  const adminEmail = (process.env.VITE_ADMIN_OWNER_EMAIL || process.env.ADMIN_OWNER_EMAIL || DEFAULT_ADMIN_EMAIL)
    .trim()
    .toLowerCase();

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.aud !== projectId ||
    payload.iss !== `https://securetoken.google.com/${projectId}` ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSec ||
    typeof payload.iat !== 'number' ||
    payload.iat > nowSec + 300
  ) {
    return false;
  }
  if (payload.email_verified !== true || (payload.email || '').trim().toLowerCase() !== adminEmail) {
    return false;
  }

  const certs = await fetchGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) return false;

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  return verifier.verify(certPem, decodeBase64Url(sigB64));
}

export async function verifyAdminRequest(
  req: VercelApiRequest,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const configuredKey = (process.env.ADMIN_BOOKING_KEY || '').trim();
  const headerKey =
    typeof req.headers['x-admin-booking-key'] === 'string'
      ? req.headers['x-admin-booking-key'].trim()
      : typeof req.headers['x-admin-key'] === 'string'
        ? req.headers['x-admin-key'].trim()
        : '';
  const authHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  if (configuredKey) {
    if (headerKey && timingSafeEqualStr(headerKey, configuredKey)) {
      return { ok: true };
    }
    if (bearerToken && timingSafeEqualStr(bearerToken, configuredKey)) {
      return { ok: true };
    }
  }

  if (bearerToken && bearerToken.split('.').length === 3) {
    try {
      const validToken = await verifyFirebaseAdminIdToken(bearerToken);
      if (validToken) return { ok: true };
    } catch {
      return { ok: false, status: 401, message: 'ตรวจสอบสิทธิ์แอดมินไม่สำเร็จ' };
    }
  }

  return { ok: false, status: 401, message: 'Unauthorized: ต้องใช้สิทธิ์แอดมินหรือ ADMIN_BOOKING_KEY ที่ถูกต้อง' };
}

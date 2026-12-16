import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, type User } from 'firebase/auth';
import { ADMIN_OWNER_EMAIL, auth } from '../firebase/config';

// All requested Gmail Workspace scopes (kept in sync with OAuth configuration)
export const SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/gmail.addons.current.action.compose',
  'https://www.googleapis.com/auth/gmail.addons.current.message.action',
  'https://www.googleapis.com/auth/gmail.addons.current.message.metadata',
  'https://www.googleapis.com/auth/gmail.addons.current.message.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/gmail.settings.sharing',
] as const;

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

const gmailProvider = new GoogleAuthProvider();
SCOPES.forEach((scope) => {
  gmailProvider.addScope(scope);
});
gmailProvider.setCustomParameters(
  ADMIN_OWNER_EMAIL
    ? {
        prompt: 'consent select_account',
        login_hint: ADMIN_OWNER_EMAIL,
      }
    : {
        prompt: 'consent select_account',
      },
);

// In-memory token caching ONLY (never store access tokens in localStorage or sessionStorage)
let isSigningIn = false;
let cachedAccessToken: string | null = null;
let cachedGmailEmail: string | null = null;

export interface GmailMessageSummary {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
  bodyText: string;
  labelIds: string[];
  isUnread: boolean;
}

export interface GmailLabelItem {
  id: string;
  name: string;
  type?: string;
}

export function initGmailAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void,
): () => void {
  if (!auth) {
    cachedAccessToken = null;
    cachedGmailEmail = null;
    if (onAuthFailure) onAuthFailure();
    return () => {};
  }
  return onAuthStateChanged(auth, (user) => {
    if (user) {
      if (cachedAccessToken) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        cachedGmailEmail = null;
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      cachedAccessToken = null;
      cachedGmailEmail = null;
      if (onAuthFailure) onAuthFailure();
    }
  });
}

export async function signInWithGoogleForGmail(): Promise<{
  user: User;
  accessToken: string;
}> {
  if (!auth) {
    throw new Error(
      'ยังไม่ได้ตั้งค่า Firebase OAuth สำหรับ Gmail (ระบบ POS หลักใช้งานได้ฟรี 100% โดยไม่ต้องเชื่อม Gmail)',
    );
  }
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, gmailProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('ไม่ได้รับ Access Token สำหรับ Gmail จาก Google กรุณาลองใหม่อีกครั้ง');
    }
    cachedAccessToken = credential.accessToken;
    cachedGmailEmail = result.user.email || null;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getGmailAccessToken(): string | null {
  return cachedAccessToken;
}

export function getGmailConnectedEmail(): string | null {
  return cachedGmailEmail || auth?.currentUser?.email || null;
}

export function clearGmailAccessToken(): void {
  cachedAccessToken = null;
  cachedGmailEmail = null;
}

async function gmailFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = cachedAccessToken;
  if (!token) {
    throw new Error('กรุณาเชื่อมต่อบัญชี Google (Sign in with Google) ก่อนใช้งาน Gmail');
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${GMAIL_API_BASE}${path}`, {
    ...init,
    headers,
  });

  if (res.status === 401) {
    cachedAccessToken = null;
    throw new Error('สิทธิ์การเข้าถึง Gmail หมดอายุ กรุณากดเชื่อมต่อ Google ใหม่อีกครั้ง');
  }

  if (!res.ok) {
    let errDetail = `Gmail API error (${res.status})`;
    try {
      const errJson = (await res.json()) as { error?: { message?: string } };
      if (errJson.error?.message) {
        errDetail = errJson.error.message;
      }
    } catch {
      // Ignore parse failure
    }
    throw new Error(errDetail);
  }

  if (res.status === 204) {
    return {} as T;
  }
  return (await res.json()) as T;
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodeBase64Url(text: string): string {
  return encodeUtf8Base64(text)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

interface RawGmailPayload {
  mimeType?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string };
  parts?: RawGmailPayload[];
}

interface RawGmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  payload?: RawGmailPayload;
}

function extractBodyText(payload?: RawGmailPayload): string {
  if (!payload) return '';

  const findPart = (node: RawGmailPayload, targetMime: string): string | null => {
    if (node.mimeType === targetMime && node.body?.data) {
      return decodeBase64Url(node.body.data);
    }
    if (node.parts && node.parts.length > 0) {
      for (const part of node.parts) {
        const found = findPart(part, targetMime);
        if (found !== null) return found;
      }
    }
    return null;
  };

  const plain = findPart(payload, 'text/plain');
  if (plain) return plain.trim();

  const html = findPart(payload, 'text/html');
  if (html) {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    return (parsed.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  }

  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }
  return '';
}

function mapRawMessage(raw: RawGmailMessage): GmailMessageSummary {
  const headers = raw.payload?.headers || [];
  const getHeader = (name: string) =>
    headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

  const labelIds = raw.labelIds || [];
  const bodyText = extractBodyText(raw.payload) || raw.snippet || '';

  return {
    id: raw.id,
    threadId: raw.threadId,
    subject: getHeader('Subject') || '(ไม่มีหัวข้อ)',
    from: getHeader('From') || '-',
    to: getHeader('To') || '-',
    date: getHeader('Date') || '',
    snippet: raw.snippet || '',
    bodyText,
    labelIds,
    isUnread: labelIds.includes('UNREAD'),
  };
}

export async function listGmailLabels(): Promise<GmailLabelItem[]> {
  const data = await gmailFetch<{ labels?: GmailLabelItem[] }>('/labels');
  return data.labels || [];
}

export async function listGmailMessages(
  queryText = '',
  maxResults = 12,
): Promise<GmailMessageSummary[]> {
  const params = new URLSearchParams();
  params.set('maxResults', String(Math.max(1, Math.min(25, maxResults))));
  if (queryText.trim()) {
    params.set('q', queryText.trim());
  }

  const listData = await gmailFetch<{
    messages?: Array<{ id: string; threadId: string }>;
  }>(`/messages?${params.toString()}`);

  const refs = listData.messages || [];
  if (refs.length === 0) return [];

  const details = await Promise.all(
    refs.map((ref) =>
      gmailFetch<RawGmailMessage>(`/messages/${encodeURIComponent(ref.id)}?format=full`),
    ),
  );
  return details.map(mapRawMessage);
}

function buildRawMimeEmail(to: string, subject: string, bodyText: string): string {
  const cleanTo = to.replace(/[\r\n]+/g, '').trim();
  const cleanSubject = subject.replace(/[\r\n]+/g, ' ').trim();
  const encodedSubject = `=?UTF-8?B?${encodeUtf8Base64(cleanSubject)}?=`;
  const encodedBody = encodeUtf8Base64(bodyText);

  const mimeLines = [
    `To: ${cleanTo}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    encodedBody,
  ];
  return encodeBase64Url(mimeLines.join('\r\n'));
}

export async function sendGmailMessage(
  to: string,
  subject: string,
  bodyText: string,
): Promise<{ id: string; threadId: string }> {
  if (!to.trim() || !to.includes('@')) {
    throw new Error('กรุณากรอกอีเมลผู้รับให้ถูกต้อง');
  }
  if (!subject.trim()) {
    throw new Error('กรุณากรอกหัวข้ออีเมล');
  }
  const raw = buildRawMimeEmail(to, subject, bodyText);
  return gmailFetch<{ id: string; threadId: string }>('/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw }),
  });
}

export async function createGmailDraft(
  to: string,
  subject: string,
  bodyText: string,
): Promise<{ id: string }> {
  if (!to.trim() || !to.includes('@')) {
    throw new Error('กรุณากรอกอีเมลผู้รับให้ถูกต้อง');
  }
  const raw = buildRawMimeEmail(to, subject || '(ฉบับร่าง)', bodyText);
  return gmailFetch<{ id: string }>('/drafts', {
    method: 'POST',
    body: JSON.stringify({ message: { raw } }),
  });
}

export async function setGmailMessageReadState(
  messageId: string,
  markAsRead: boolean,
): Promise<void> {
  await gmailFetch(`/messages/${encodeURIComponent(messageId)}/modify`, {
    method: 'POST',
    body: JSON.stringify(
      markAsRead ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] },
    ),
  });
}

export async function trashGmailMessage(messageId: string): Promise<void> {
  await gmailFetch(`/messages/${encodeURIComponent(messageId)}/trash`, {
    method: 'POST',
  });
}

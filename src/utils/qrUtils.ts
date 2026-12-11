import crypto from 'node:crypto';
import { config } from '@/config';

export interface QRCodeData {
  registrationNumber: number;
  signature: string;
}

export function signQRCode(registrationNumber: number): QRCodeData {
  const hmac = crypto.createHmac('sha256', config.qr.secret);
  hmac.update(registrationNumber.toString());
  const signature = hmac.digest('hex');

  return {
    registrationNumber,
    signature,
  };
}

export function verifyQRCode(data: QRCodeData): boolean {
  if (!data || typeof data.registrationNumber !== 'number' || typeof data.signature !== 'string') {
    return false;
  }

  const hmac = crypto.createHmac('sha256', config.qr.secret);
  hmac.update(data.registrationNumber.toString());
  const expectedSignature = hmac.digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(data.signature), Buffer.from(expectedSignature));
  } catch {
    return false;
  }
}

/** The content of the QR code of a visitor badge (#56). */
export interface VisitorBadgeQRData {
  visitorBadgeId: number;
  signature: string;
}

/**
 * The HMAC of a visitor badge signs the text `visitor:<id>`, not the bare number of a member
 * badge: a visitor signature is never valid as a member signature, and the reverse.
 */
function visitorBadgeSignature(visitorBadgeId: number): string {
  const hmac = crypto.createHmac('sha256', config.qr.secret);
  hmac.update(`visitor:${visitorBadgeId}`);
  return hmac.digest('hex');
}

export function signVisitorBadge(visitorBadgeId: number): VisitorBadgeQRData {
  return { visitorBadgeId, signature: visitorBadgeSignature(visitorBadgeId) };
}

export function verifyVisitorBadge(data: VisitorBadgeQRData): boolean {
  if (!data || typeof data.visitorBadgeId !== 'number' || typeof data.signature !== 'string') {
    return false;
  }
  try {
    return crypto.timingSafeEqual(
      Buffer.from(data.signature),
      Buffer.from(visitorBadgeSignature(data.visitorBadgeId))
    );
  } catch {
    return false;
  }
}

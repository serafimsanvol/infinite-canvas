import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { AppConfig } from '../config.ts';

export const PLAYER_COOKIE_NAME = 'player_id';
export const PLAYER_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

const uuidV4Schema = z.uuid({ version: 'v4' });

function computeSignature(playerId: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(playerId).digest();
}

export function signPlayerId(playerId: string, secret: string): string {
  const sig = computeSignature(playerId, secret).toString('base64url');
  return `${playerId}.${sig}`;
}

export function verifySignedPlayerId(token: string, secret: string): string | null {
  const dotIndex = token.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.')) {
    return null;
  }

  const playerId = token.slice(0, dotIndex);
  const sig = token.slice(dotIndex + 1);
  if (!uuidV4Schema.safeParse(playerId).success || sig.length === 0) {
    return null;
  }

  const provided = Buffer.from(sig, 'base64url');
  if (provided.toString('base64url') !== sig) {
    return null;
  }

  const expected = computeSignature(playerId, secret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }

  return playerId;
}

export function parseCookieValue(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }

  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return undefined;
}

export function formatPlayerCookie(
  playerId: string,
  config: Pick<AppConfig, 'cookieSecret' | 'nodeEnv'>,
): string {
  const value = signPlayerId(playerId, config.cookieSecret);
  const parts = [
    `${PLAYER_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${PLAYER_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (config.nodeEnv === 'production') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

interface CookieRequest {
  headers: Pick<IncomingHttpHeaders, 'cookie'>;
}

interface CookieResponse {
  append(field: string, value: string): unknown;
}

export function getPlayerId(
  req: CookieRequest,
  config: Pick<AppConfig, 'cookieSecret'>,
): string | null {
  const raw = parseCookieValue(req.headers.cookie, PLAYER_COOKIE_NAME);
  if (!raw) {
    return null;
  }
  return verifySignedPlayerId(raw, config.cookieSecret);
}

export function resolvePlayerId(
  req: CookieRequest,
  res: CookieResponse,
  config: Pick<AppConfig, 'cookieSecret' | 'nodeEnv'>,
): string {
  const existing = getPlayerId(req, config);
  if (existing) {
    return existing;
  }

  const playerId = randomUUID();
  res.append('Set-Cookie', formatPlayerCookie(playerId, config));
  return playerId;
}

import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { sendError } from './http.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function isNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  return err.code === 'ENOENT' || err.code === 'ENOTDIR';
}

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  publicDir: string,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    return;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    sendError(res, 400, 'Invalid URL encoding');
    return;
  }

  if (decodedPath.includes('\0')) {
    sendError(res, 400, 'Invalid URL path');
    return;
  }

  const rootDir = path.resolve(publicDir);
  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const filePath = path.resolve(rootDir, relativePath);
  const rel = path.relative(rootDir, filePath);

  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (err: unknown) {
    if (isNotFoundError(err)) {
      sendError(res, 404, 'Not found');
      return;
    }
    throw err;
  }

  if (!fileStat.isFile()) {
    sendError(res, 404, 'Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';

  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileStat.size,
      'Cache-Control': 'no-cache',
    });
    res.end();
    return;
  }

  const content = await readFile(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.byteLength,
    'Cache-Control': 'no-cache',
  });
  res.end(content);
}

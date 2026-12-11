import type { IncomingMessage, ServerResponse } from 'http';
import zlib from 'node:zlib';

const MAX_BODY_BYTES = 1024 * 1024; // 1MB limit

export function parseJsonBody(req: IncomingMessage): Promise<any> {
  if ((req as any).body && typeof (req as any).body === 'object') {
    return Promise.resolve((req as any).body);
  }
  if ((req as any).__jsonBodyPromise) {
    return (req as any).__jsonBodyPromise;
  }

  return new Promise((resolve, reject) => {
    let body = '';
    let bytesReceived = 0;
    req.on('data', (chunk) => {
      bytesReceived += chunk.length;
      if (bytesReceived > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request payload exceeds 1MB limit'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

export function primeJsonBody(req: IncomingMessage): void {
  const method = req.method?.toUpperCase();
  if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT' && method !== 'DELETE') {
    return;
  }
  if ((req as any).body || (req as any).__jsonBodyPromise) {
    return;
  }
  const promise = parseJsonBody(req);
  // Suppress unhandled rejection if auth gate exits early before a route awaits the body
  promise.catch(() => {});
  (req as any).__jsonBodyPromise = promise;
}

export function sendJson(res: ServerResponse, statusCode: number, data: any) {
  const json = JSON.stringify(data);
  const acceptEncoding = String((res as any).req?.headers?.['accept-encoding'] || '');
  if (acceptEncoding.includes('gzip') && Buffer.byteLength(json, 'utf8') > 1536) {
    const compressed = zlib.gzipSync(json);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
    });
    res.end(compressed);
    return true;
  }

  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(json);
  return true;
}

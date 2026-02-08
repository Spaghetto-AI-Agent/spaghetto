import https from 'https';

const RETRY_ERRORS = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN']);
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 1000;

const keepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  minVersion: 'TLSv1.2',
});

function doRequest(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const urlStr = url.toString();
    const urlObj = new URL(urlStr);

    const rawHeaders: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((value, key) => {
          rawHeaders[key] = value;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [key, value] of init.headers) {
          rawHeaders[key] = value;
        }
      } else {
        Object.assign(rawHeaders, init.headers);
      }
    }

    let bodyBuffer: Buffer | undefined;
    if (init?.body) {
      bodyBuffer = Buffer.from(
        typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
      );
      rawHeaders['content-length'] = String(bodyBuffer.byteLength);
    }

    const options: https.RequestOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port || 443,
      path: urlObj.pathname + urlObj.search,
      method: init?.method || 'GET',
      headers: rawHeaders,
      agent: keepAliveAgent,
      servername: urlObj.hostname,
      timeout: 300_000, // 5 minutes — reasoning calls can be slow
    };

    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];

      res.on('data', (chunk) => chunks.push(chunk));

      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');

        resolve(
          new Response(body, {
            status: res.statusCode || 200,
            statusText: res.statusMessage || '',
            headers: new Headers(res.headers as any),
          })
        );
      });

      res.on('error', (err) => {
        console.error('  ❌ Response stream error:', err);
        reject(err);
      });
    });

    req.on('error', (err) => {
      console.error('  ❌ Request error:', err);
      reject(err);
    });

    req.on('timeout', () => {
      console.error('  ❌ Request timeout (5 min)');
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }

    req.end();
  });
}

export const fetchWithTLS12: typeof fetch = async (url, init) => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await doRequest(url, init);
    } catch (err: any) {
      lastError = err;
      const code = err?.code || err?.cause?.code || '';

      if (RETRY_ERRORS.has(code) && attempt < MAX_RETRIES) {
        const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt - 1);
        console.warn(
          `  ⚠️ Transient error (${code}), retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})…`
        );
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      throw err;
    }
  }

  throw lastError;
};

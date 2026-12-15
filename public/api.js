async function readErrorMessage(res) {
  try {
    const body = await res.json();
    if (body && typeof body === 'object' && typeof body.error === 'string') {
      return body.error;
    }
  } catch {
    // Fall back to HTTP status text when response body is not JSON.
  }
  return `HTTP ${res.status}`;
}

async function requestJson(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error('network error');
  }

  if (!res.ok) {
    throw new Error(await readErrorMessage(res));
  }

  return res.json();
}

export async function fetchChunks(bounds) {
  const body = await requestJson('/api/chunks', {
    method: 'QUERY',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bounds),
  });
  return Array.isArray(body.chunks) ? body.chunks : [];
}

export async function postPixel(x, y, color) {
  return requestJson('/api/pixels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x, y, color }),
  });
}

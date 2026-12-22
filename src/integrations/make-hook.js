/**
 * Optional post-MVP Make.com notification webhook.
 * Never blocks or fails the core Node.js/Omega workflow, and never sends secrets.
 */
export async function sendMakeWebhook(
  webhookUrl,
  payload,
  { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {},
) {
  if (!webhookUrl || typeof webhookUrl !== 'string' || webhookUrl.trim() === '') {
    return { sent: false, skipped: true, reason: 'MAKE_WEBHOOK_URL not configured' };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(webhookUrl);
  } catch {
    return { sent: false, skipped: true, reason: 'Invalid MAKE_WEBHOOK_URL' };
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { sent: false, skipped: true, reason: 'Unsupported MAKE_WEBHOOK_URL protocol' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(parsedUrl.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'test-saboteur',
        timestamp: new Date().toISOString(),
        ...payload,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { sent: false, status: response.status, reason: `HTTP ${response.status}` };
    }
    return { sent: true, status: response.status };
  } catch (err) {
    return {
      sent: false,
      reason: err?.name === 'AbortError' ? 'timeout' : err?.message || 'webhook error',
    };
  } finally {
    clearTimeout(timer);
  }
}

// api/airoom.js — AI 회의실: Vercel AI Gateway 로 Claude·GPT·Gemini 답을 받아 그대로 흘려보낸다 (PIN 필요)
//   POST { model, system, messages } → text/event-stream (OpenAI 호환 SSE 그대로)
// 인증: Vercel OIDC 토큰(배포에 자동) → 없으면 AI_GATEWAY_API_KEY 환경변수
const GW = 'https://ai-gateway.vercel.sh/v1/chat/completions';
const OK_MODEL = /^(anthropic|openai|google)\/[a-z0-9.\-]+$/;

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST 만' });
  const pin = (process.env.DASH_PIN || '').trim();
  if (!pin) return res.status(503).json({ ok: false, error: 'DASH_PIN 없음' });
  if (!safeEq(String(req.headers['x-pin'] || ''), pin)) return res.status(401).json({ ok: false, error: 'PIN 이 틀려요' });

  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const model = String(b.model || '');
  if (!OK_MODEL.test(model)) return res.status(400).json({ ok: false, error: '모델 이름이 이상해요' });
  const msgs = Array.isArray(b.messages) ? b.messages.slice(-40) : [];
  const messages = [];
  if (b.system) messages.push({ role: 'system', content: String(b.system).slice(0, 4000) });
  for (const m of msgs) {
    if (!m || !['user', 'assistant'].includes(m.role)) continue;
    messages.push({ role: m.role, content: String(m.content || '').slice(0, 20000) });
  }
  if (!messages.some(m => m.role === 'user')) return res.status(400).json({ ok: false, error: '질문이 없어요' });

  const tok = req.headers['x-vercel-oidc-token'] || process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN;
  if (!tok) return res.status(503).json({ ok: false, error: 'AI Gateway 인증 없음 (OIDC 또는 AI_GATEWAY_API_KEY)' });

  let up;
  try {
    up = await fetch(GW, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
      body: JSON.stringify({ model, messages, stream: true, max_tokens: 2500 }),
    });
  } catch (e) {
    return res.status(502).json({ ok: false, error: '게이트웨이 연결 실패: ' + String(e.message || e).slice(0, 120) });
  }
  if (!up.ok || !up.body) {
    const t = await up.text().catch(() => '');
    return res.status(up.status || 502).json({ ok: false, error: `게이트웨이 ${up.status}: ${t.slice(0, 300)}` });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
  const rd = up.body.getReader();
  try {
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch { /* 끊김 */ }
  res.end();
}

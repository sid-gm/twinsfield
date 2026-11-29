// Phone-number sign-in via Twilio Verify (2 REST calls, zero extra dependencies).
// Env vars: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SID.
// In MOCK_FAL=1 mode without Twilio creds, accepts code "000000" for local testing.
const MOCK = process.env.MOCK_FAL === '1';

function creds() {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const service = (process.env.TWILIO_VERIFY_SID || '').trim();
  return sid && token && service ? { sid, token, service } : null;
}

export function phoneAuthEnabled() {
  return !!creds() || MOCK;
}

/** Normalize a phone number to E.164 (defaults 10-digit US/Canada numbers to +1). */
export function normalizePhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const cleaned = s.replace(/[\s().-]+/g, '');
  let e164 = cleaned;
  if (!e164.startsWith('+')) {
    if (/^\d{10}$/.test(e164)) e164 = `+1${e164}`;
    else if (/^1\d{10}$/.test(e164)) e164 = `+${e164}`;
    else return null;
  }
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}

export function maskPhone(e164) {
  if (!e164) return '';
  return `${e164.slice(0, 2)} ••••${e164.slice(-4)}`;
}

async function twilioVerify(endpoint, params) {
  const c = creds();
  if (!c) throw new Error('Phone sign-in is not configured on this server.');
  const auth = Buffer.from(`${c.sid}:${c.token}`).toString('base64');
  const res = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(c.service)}/${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `SMS verification failed (${res.status})`);
  return data;
}

export async function sendCode(phone) {
  const e164 = normalizePhone(phone);
  if (!e164) throw new Error('Enter a valid phone number (include country code if outside US/Canada).');
  if (!creds() && MOCK) {
    console.log(`[auth:mock] verification code for ${e164} is 000000`);
    return { phone: e164, mock: true };
  }
  await twilioVerify('Verifications', { To: e164, Channel: 'sms' });
  return { phone: e164 };
}

export async function checkCode(phone, code) {
  const e164 = normalizePhone(phone);
  const clean = String(code || '').replace(/\s+/g, '');
  if (!e164) throw new Error('Invalid phone number.');
  if (!/^\d{4,10}$/.test(clean)) throw new Error('Enter the 6-digit code we texted you.');
  if (!creds() && MOCK) {
    if (clean !== '000000') throw new Error('That code didn’t match (mock mode uses 000000).');
    return { phone: e164, approved: true, mock: true };
  }
  const data = await twilioVerify('VerificationCheck', { To: e164, Code: clean });
  if (data.status !== 'approved') throw new Error('That code didn’t match or expired. Try again.');
  return { phone: e164, approved: true };
}

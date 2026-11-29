// User sign-in: Google Sign-In (1 env var: GOOGLE_CLIENT_ID) + optional Twilio Verify phone OTP.
// Zero extra dependencies. In MOCK_FAL=1 mode without creds, both support local mock sign-in.
const MOCK = process.env.MOCK_FAL === '1';

export function googleClientId() {
  return (process.env.GOOGLE_CLIENT_ID || '').trim() || null;
}

export function googleAuthEnabled() {
  return !!googleClientId() || MOCK;
}

/** Verify a Google Identity Services ID token (JWT) via Google's tokeninfo endpoint. */
export async function verifyGoogleCredential(credential) {
  const cid = googleClientId();
  if (!cid && MOCK && credential === 'mock-google') {
    return { sub: 'mock-google-user', email: 'you@example.com', name: 'Test User', picture: null, mock: true };
  }
  if (!cid) throw new Error('Google sign-in is not configured on this server.');
  const tok = String(credential || '').trim();
  if (!tok) throw new Error('Missing Google credential.');
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tok)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error_description || data.error) {
    throw new Error(data.error_description || 'Google sign-in token was rejected.');
  }
  if (data.aud !== cid) throw new Error('Google token audience mismatch.');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(data.iss)) {
    throw new Error('Invalid Google token issuer.');
  }
  if (data.email_verified !== true && data.email_verified !== 'true') {
    throw new Error('Google account email is not verified.');
  }
  return {
    sub: String(data.sub),
    email: String(data.email || '').toLowerCase(),
    name: String(data.name || data.given_name || '').trim().slice(0, 40) || null,
    picture: data.picture || null,
  };
}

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

import nodemailer from 'nodemailer';

const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_PHOTOS = 10;
const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function cleanHeaderValue(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function sendViaResend({ to, from, subject, html, attachments }) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
      attachments: attachments.map(({ filename, base64 }) => ({
        filename,
        content: base64
      }))
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Resend API error (${response.status}): ${detail}`);
  }
}

async function sendViaSmtp({ to, from, subject, html, attachments }) {
  const transporter = process.env.SMTP_HOST
    ? nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      })
    : nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: process.env.GMAIL_USER,
          pass: process.env.GMAIL_APP_PASSWORD
        }
      });

  await transporter.sendMail({
    from,
    to,
    subject,
    html,
    attachments: attachments.map(({ filename, buffer, mimeType }) => ({
      filename,
      content: buffer,
      contentType: mimeType
    }))
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }

  const name = cleanHeaderValue(body?.name ?? '');
  const consent = body?.consent === true;

  if (!consent) {
    return res.status(400).json({ error: 'Photo consent is required' });
  }
  if (!name || name.length > 60) {
    return res.status(400).json({ error: 'A valid name is required' });
  }

  let rawPhotos = [];
  if (Array.isArray(body?.photos)) {
    rawPhotos = body.photos;
  } else if (typeof body?.photo === 'string') {
    rawPhotos = [body.photo];
  }

  if (rawPhotos.length < 1 || rawPhotos.length > MAX_PHOTOS) {
    return res.status(400).json({ error: `Provide between 1 and ${MAX_PHOTOS} photos` });
  }

  const safeSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
  const attachments = [];
  let totalBytes = 0;

  for (let i = 0; i < rawPhotos.length; i++) {
    const entry = typeof rawPhotos[i] === 'string' ? rawPhotos[i].trim() : '';
    const match = DATA_URL_RE.exec(entry);
    if (!match) {
      return res.status(400).json({ error: 'Invalid photo format' });
    }
    const mimeType = match[1];
    const base64 = match[2];
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length < 100 || buffer.length > MAX_PHOTO_BYTES) {
      return res.status(400).json({ error: 'Photo size out of allowed range' });
    }
    totalBytes += buffer.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return res.status(400).json({ error: 'Total photo size exceeds limit' });
    }
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const filename = rawPhotos.length > 1
      ? `christmas-wish-${safeSlug}-${i + 1}.${ext}`
      : `christmas-wish-${safeSlug}.${ext}`;
    attachments.push({ filename, base64, buffer, mimeType });
  }

  const count = attachments.length;
  const subject = count > 1
    ? `Christmas Wish: ${count} photos from ${name}`
    : `Christmas Wish photo from ${name}`;
  const html = `<p><strong>${escapeHtml(name)}</strong> opened your Christmas wish and agreed to send ${count} photo${count > 1 ? 's' : ''}.</p><p>Sent at ${escapeHtml(new Date().toISOString())}.</p>`;

  try {
    if (process.env.RESEND_API_KEY) {
      const to = process.env.TO_EMAIL;
      if (!to) {
        return res.status(500).json({ error: 'Server email recipient is not configured' });
      }
      const from = process.env.FROM_EMAIL || 'Christmas Wish <onboarding@resend.dev>';
      await sendViaResend({ to, from, subject, html, attachments });
      return res.status(200).json({ ok: true, count });
    }

    if ((process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) || (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)) {
      const to = process.env.TO_EMAIL || process.env.GMAIL_USER || process.env.SMTP_USER;
      const from = process.env.FROM_EMAIL || process.env.GMAIL_USER || process.env.SMTP_USER;
      await sendViaSmtp({ to, from, subject, html, attachments });
      return res.status(200).json({ ok: true, count });
    }

    return res.status(500).json({ error: 'Email service is not configured on the server' });
  } catch (err) {
    console.error('Failed to send photo email:', err);
    return res.status(502).json({ error: 'Failed to send email' });
  }
}

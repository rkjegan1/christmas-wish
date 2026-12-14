import nodemailer from 'nodemailer';

const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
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

async function sendViaResend({ to, from, subject, html, filename, base64 }) {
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
      attachments: [
        {
          filename,
          content: base64
        }
      ]
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Resend API error (${response.status}): ${detail}`);
  }
}

async function sendViaSmtp({ to, from, subject, html, filename, buffer, mimeType }) {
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
    attachments: [
      {
        filename,
        content: buffer,
        contentType: mimeType
      }
    ]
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
  const photo = typeof body?.photo === 'string' ? body.photo.trim() : '';

  if (!consent) {
    return res.status(400).json({ error: 'Photo consent is required' });
  }
  if (!name || name.length > 60) {
    return res.status(400).json({ error: 'A valid name is required' });
  }

  const match = DATA_URL_RE.exec(photo);
  if (!match) {
    return res.status(400).json({ error: 'Invalid photo format' });
  }

  const mimeType = match[1];
  const base64 = match[2];
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length < 100 || buffer.length > MAX_PHOTO_BYTES) {
    return res.status(400).json({ error: 'Photo size out of allowed range' });
  }

  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  const safeSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';

  const hasPhotoIndex = body?.photoIndex !== undefined && body?.photoIndex !== null;
  let photoIndex = null;
  let maxPhotos = 10;
  if (hasPhotoIndex) {
    photoIndex = Number(body.photoIndex);
    maxPhotos = body?.maxPhotos !== undefined ? Number(body.maxPhotos) : 10;
    if (!Number.isInteger(photoIndex) || !Number.isInteger(maxPhotos) || photoIndex < 1 || maxPhotos < 1 || maxPhotos > 10 || photoIndex > maxPhotos) {
      return res.status(400).json({ error: 'Photo index out of allowed range' });
    }
  }

  const filename = photoIndex
    ? `christmas-wish-${safeSlug}-${photoIndex}.${ext}`
    : `christmas-wish-${safeSlug}.${ext}`;

  const subject = photoIndex
    ? `Christmas Wish photo ${photoIndex}/${maxPhotos} from ${name}`
    : `Christmas Wish photo from ${name}`;
  const countText = photoIndex ? ` (photo ${photoIndex} of ${maxPhotos})` : '';
  const html = `<p><strong>${escapeHtml(name)}</strong> opened your Christmas wish and agreed to send their photo${escapeHtml(countText)}.</p><p>Captured at ${escapeHtml(new Date().toISOString())}.</p>`;

  try {
    if (process.env.RESEND_API_KEY) {
      const to = process.env.TO_EMAIL;
      if (!to) {
        return res.status(500).json({ error: 'Server email recipient is not configured' });
      }
      const from = process.env.FROM_EMAIL || 'Christmas Wish <onboarding@resend.dev>';
      await sendViaResend({ to, from, subject, html, filename, base64 });
      return res.status(200).json({ ok: true });
    }

    if ((process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) || (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)) {
      const to = process.env.TO_EMAIL || process.env.GMAIL_USER || process.env.SMTP_USER;
      const from = process.env.FROM_EMAIL || process.env.GMAIL_USER || process.env.SMTP_USER;
      await sendViaSmtp({ to, from, subject, html, filename, buffer, mimeType });
      return res.status(200).json({ ok: true });
    }

    return res.status(500).json({ error: 'Email service is not configured on the server' });
  } catch (err) {
    console.error('Failed to send photo email:', err);
    return res.status(502).json({ error: 'Failed to send email' });
  }
}

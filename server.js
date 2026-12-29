const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const webpush = require('web-push');
const { DatabaseSync } = require('node:sqlite');

const root = __dirname;
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const app = express();
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'ur-web.sqlite'));

db.exec(`
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || `mailto:${process.env.ADMIN_EMAIL}`,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

const leadColumns = db.prepare('PRAGMA table_info(leads)').all().map((column) => column.name);
if (!leadColumns.includes('booking_date')) {
  db.exec('ALTER TABLE leads ADD COLUMN booking_date TEXT');
}
if (!leadColumns.includes('booking_time')) {
  db.exec('ALTER TABLE leads ADD COLUMN booking_time TEXT');
}
if (!leadColumns.includes('mobile')) {
  db.exec('ALTER TABLE leads ADD COLUMN mobile TEXT');
}

async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin@urweb.com').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'change-this-password';
  const existing = db.prepare('SELECT id FROM admins WHERE email = ?').get(email);
  if (!existing) {
    db.prepare('INSERT INTO admins (email, password_hash) VALUES (?, ?)')
      .run(email, await bcrypt.hash(password, 12));
  }
}

ensureAdmin().catch((error) => {
  console.error('Unable to initialise admin account:', error);
  process.exit(1);
});

app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(session({
  name: 'ur_web_session',
  secret: process.env.SESSION_SECRET || 'development-only-change-this-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000
  }
}));

const submissions = new Map();
function rateLimit(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const record = submissions.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + 15 * 60 * 1000;
  }
  record.count += 1;
  submissions.set(key, record);
  if (record.count > 10) return res.status(429).json({ error: 'Too many enquiries. Please try again later.' });
  next();
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function requireAuth(req, res, next) {
  if (req.session.adminId) return next();
  res.redirect('/admin/login');
}

async function sendBookingPush(lead) {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
  const subscriptions = db.prepare('SELECT * FROM push_subscriptions').all();
  const payload = JSON.stringify({
    title: 'New call booking',
    body: `${lead.name} booked ${lead.booking_date} at ${lead.booking_time}`,
    url: '/admin',
    tag: `booking-${lead.id}`
  });

  await Promise.allSettled(subscriptions.map(async (subscription) => {
    try {
      await webpush.sendNotification({
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth }
      }, payload);
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(subscription.endpoint);
      } else {
        console.error('Admin push notification failed:', error);
      }
    }
  }));
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'U R WEB' });
});

app.get('/api/push/public-key', requireAuth, (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || '' });
});

app.post('/api/push/subscriptions', requireAuth, (req, res) => {
  const subscription = req.body;
  if (!subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return res.status(400).json({ error: 'Invalid push subscription.' });
  }
  try {
    db.prepare(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth)
      VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
    `).run(subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Push subscription failed:', error);
    res.status(500).json({ error: 'Unable to enable notifications.' });
  }
});

app.delete('/api/push/subscriptions', requireAuth, (req, res) => {
  const endpoint = String(req.body.endpoint || '');
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  res.json({ ok: true });
});

app.post('/api/leads', rateLimit, async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  const bookingDate = typeof req.body.booking_date === 'string' ? req.body.booking_date : '';
  const bookingTime = typeof req.body.booking_time === 'string' ? req.body.booking_time : '';
  const mobile = typeof req.body.mobile === 'string' ? req.body.mobile.trim() : '';

  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (!/^[+\d][\d\s().-]{6,19}$/.test(mobile)) {
    return res.status(400).json({ error: 'Please enter a valid mobile number.' });
  }
  if (message.length < 10 || message.length > 3000) {
    return res.status(400).json({ error: 'Please add at least 10 characters of project details.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) {
    return res.status(400).json({ error: 'Please choose a call date.' });
  }
  const allowedTimes = ['09:00', '10:30', '12:00', '14:00', '15:30', '17:00'];
  if (!allowedTimes.includes(bookingTime)) {
    return res.status(400).json({ error: 'Please choose an available call time.' });
  }
  const today = new Date().toISOString().slice(0, 10);
  if (bookingDate < today) {
    return res.status(400).json({ error: 'Please choose today or a future call date.' });
  }
  const existingBooking = db.prepare(
    'SELECT id FROM leads WHERE booking_date = ? AND booking_time = ?'
  ).get(bookingDate, bookingTime);
  if (existingBooking) {
    return res.status(409).json({ error: 'That call slot is already booked. Please choose another time.' });
  }

  try {
    const lead = db.prepare(
      'INSERT INTO leads (name, email, message, booking_date, booking_time, mobile) VALUES (?, ?, ?, ?, ?, ?) RETURNING id, name, email, message, booking_date, booking_time, mobile, created_at'
    ).get(name, email, message, bookingDate, bookingTime, mobile);
    await sendBookingPush(lead);

    let notificationSent = false;
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: Number(process.env.SMTP_PORT || 587),
          secure: Number(process.env.SMTP_PORT) === 465,
          auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });
        await transporter.sendMail({
          from: process.env.MAIL_FROM || `U R WEB <${process.env.ADMIN_EMAIL}>`,
          to: process.env.MAIL_TO || process.env.ADMIN_EMAIL || 'urwebcreate@gmail.com',
          replyTo: email,
          subject: `New U R WEB call booking: ${bookingDate} at ${bookingTime}`,
          text: `Name: ${name}\nEmail: ${email}\nMobile: ${mobile}\nCall: ${bookingDate} at ${bookingTime}\n\n${message}`,
          html: `<p><strong>New call booking</strong></p><p><strong>Name:</strong> ${escapeHtml(name)}</p><p><strong>Email:</strong> ${escapeHtml(email)}</p><p><strong>Mobile:</strong> ${escapeHtml(mobile)}</p><p><strong>Call:</strong> ${escapeHtml(bookingDate)} at ${escapeHtml(bookingTime)}</p><p>${escapeHtml(message).replaceAll('\n', '<br>')}</p>`
        });
        notificationSent = true;
      } catch (mailError) {
        console.error('Admin booking notification failed:', mailError);
      }
    } else {
      console.warn('SMTP is not configured; booking saved but admin notification was not sent.');
    }

    res.status(201).json({ ok: true, id: lead.id, notificationSent });
  } catch (error) {
    console.error('Lead submission failed:', error);
    res.status(500).json({ error: 'We could not save your enquiry. Please try again.' });
  }
});

app.get('/admin/login', (req, res) => {
  if (req.session.adminId) return res.redirect('/admin');
  res.type('html').send(loginPage(req.query.error === '1'));
});

app.post('/admin/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const admin = db.prepare('SELECT * FROM admins WHERE email = ?').get(email);
  if (!admin || !(await bcrypt.compare(password, admin.password_hash))) {
    return res.redirect('/admin/login?error=1');
  }
  req.session.regenerate((error) => {
    if (error) return res.redirect('/admin/login?error=1');
    req.session.adminId = admin.id;
    req.session.adminEmail = admin.email;
    req.session.save(() => res.redirect('/admin'));
  });
});

app.post('/admin/logout', requireAuth, (req, res) => {
  req.session.destroy(() => res.redirect('/admin/login'));
});

app.post('/admin/leads/:id/status', requireAuth, (req, res) => {
  const status = ['new', 'contacted', 'closed'].includes(req.body.status) ? req.body.status : 'new';
  db.prepare('UPDATE leads SET status = ? WHERE id = ?').run(status, Number(req.params.id));
  res.redirect('/admin');
});

app.post('/admin/leads/:id/delete', requireAuth, (req, res) => {
  db.prepare('DELETE FROM leads WHERE id = ?').run(Number(req.params.id));
  res.redirect('/admin');
});

app.get('/admin', requireAuth, (req, res) => {
  const leads = db.prepare('SELECT * FROM leads ORDER BY created_at DESC, id DESC').all();
  res.type('html').send(dashboardPage(leads, req.session.adminEmail));
});

app.use(express.static(root, {
  extensions: ['html'],
  maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0
}));

app.use((req, res) => {
  res.status(404).send('Not found');
});

function loginPage(showError) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>U R WEB Admin</title><style>
  :root{--ink:#10211c;--lime:#c8df72}*{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;background:#f4f1e8;display:grid;place-items:center;min-height:100vh;color:var(--ink)}main{width:min(380px,calc(100% - 32px));background:white;padding:32px;border-radius:10px;box-shadow:0 20px 60px rgba(16,33,28,.12)}h1{margin:0 0 8px}.logo{width:40px;height:40px;background:var(--ink);color:var(--lime);border-radius:12px;display:grid;place-items:center;font-weight:bold;margin-bottom:18px}label{display:block;font-size:13px;font-weight:bold;margin-top:16px}input{width:100%;margin-top:7px;border:1px solid #ccd3ce;border-radius:5px;padding:12px;font:inherit}button{width:100%;border:0;border-radius:5px;background:var(--ink);color:white;padding:13px;font-weight:bold;margin-top:20px;cursor:pointer}.error{color:#b33a22;font-size:13px;margin:14px 0 0}</style></head>
  <body><main><div class="logo">UR</div><h1>Admin login</h1><p>Manage U R WEB enquiries.</p>${showError ? '<p class="error">Invalid email or password.</p>' : ''}
  <form method="post" action="/admin/login"><label>Email<input type="email" name="email" required autocomplete="username"></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button type="submit">Sign in</button></form></main></body></html>`;
}

function dashboardPage(leads, email) {
  const rows = leads.map((lead) => `
    <tr>
      <td><strong>${escapeHtml(lead.name)}</strong><br><a href="mailto:${escapeHtml(lead.email)}">${escapeHtml(lead.email)}</a></td>
      <td class="message">${escapeHtml(lead.message)}</td>
      <td><a href="tel:${escapeHtml(lead.mobile || '')}">${escapeHtml(lead.mobile || '-')}</a></td>
      <td><strong>${lead.booking_date ? escapeHtml(lead.booking_date) : '-'}</strong><br>${lead.booking_time ? escapeHtml(lead.booking_time) : 'Enquiry only'}</td>
      <td>${escapeHtml(lead.created_at)}</td>
      <td><form method="post" action="/admin/leads/${lead.id}/status"><select name="status" onchange="this.form.submit()">
        ${['new', 'contacted', 'closed'].map((status) => `<option${lead.status === status ? ' selected' : ''}>${status}</option>`).join('')}
      </select></form></td>
      <td><form method="post" action="/admin/leads/${lead.id}/delete" onsubmit="return confirm('Delete this enquiry?')"><button class="delete">Delete</button></form></td>
    </tr>`).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>U R WEB Leads</title><style>
  :root{--ink:#10211c;--lime:#c8df72;--paper:#f4f1e8}*{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;background:var(--paper);color:var(--ink)}header{height:72px;background:white;border-bottom:1px solid #dfe4df;display:flex;align-items:center;justify-content:space-between;padding:0 32px}.brand{font-weight:bold}.brand b{color:#647168}.actions{display:flex;align-items:center;gap:14px;font-size:13px}.actions button{border:1px solid #ccd3ce;background:white;border-radius:5px;padding:8px 12px;cursor:pointer}main{max-width:1180px;margin:auto;padding:40px 32px}h1{margin:0 0 24px}.table-wrap{overflow-x:auto;background:white;border-radius:8px;box-shadow:0 10px 30px rgba(16,33,28,.08)}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:16px;border-bottom:1px solid #edf0ed;vertical-align:top;font-size:13px}th{text-transform:uppercase;font-size:10px;color:#78827d}td a{color:inherit}.message{max-width:420px;white-space:pre-wrap}select{border:1px solid #ccd3ce;border-radius:4px;padding:7px}.delete{border:0;background:none;color:#a33d28;cursor:pointer}.empty{text-align:center;padding:60px;color:#78827d}</style></head>
  <body><header><div class="brand">U R <b>WEB</b></div><div class="actions"><span>${escapeHtml(email)}</span><button id="push-button" type="button">Enable notifications</button><form method="post" action="/admin/logout"><button>Log out</button></form></div></header>
  <main><h1>Project enquiries & call bookings</h1><div class="table-wrap"><table><thead><tr><th>Contact</th><th>Project</th><th>Mobile</th><th>Call</th><th>Received</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td class="empty" colspan="7">No enquiries or bookings yet.</td></tr>'}</tbody></table></div></main>
  <script>
    const pushButton = document.querySelector('#push-button');
    const urlBase64ToUint8Array = (base64String) => {
      const padding = '='.repeat((4 - base64String.length % 4) % 4);
      const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
      const raw = atob(base64);
      return Uint8Array.from([...raw].map((character) => character.charCodeAt(0)));
    };

    async function enableNotifications() {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        pushButton.textContent = 'Push not supported';
        pushButton.disabled = true;
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        pushButton.textContent = 'Permission blocked';
        return;
      }
      const registration = await navigator.serviceWorker.register('/sw.js');
      const keyResponse = await fetch('/api/push/public-key');
      const { publicKey } = await keyResponse.json();
      if (!publicKey) throw new Error('VAPID public key is unavailable.');
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
      await fetch('/api/push/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(subscription)
      });
      pushButton.textContent = 'Notifications enabled';
      pushButton.disabled = true;
    }

    pushButton.addEventListener('click', () => enableNotifications().catch((error) => {
      console.error(error);
      pushButton.textContent = 'Try again';
    }));

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription) {
          pushButton.textContent = 'Notifications enabled';
          pushButton.disabled = true;
        }
      });
    }
  </script></body></html>`;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`U R WEB running at http://127.0.0.1:${port}`));
}

module.exports = { app, db };

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { google } = require('googleapis');
const Stripe = require('stripe');
const { Pool } = require('pg');

const roots = [__dirname, path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..')];
const candidates = roots.flatMap(root => [
  path.join(root, 'outputs', 'client.html'),
  path.join(root, 'client.html'),
  path.join(root, 'outputs', 'climainsta-mvp.html'),
  path.join(root, 'climainsta-mvp.html')
]);
const DATA_FILE = path.join(__dirname, 'climainsta-data.json');
const NO_TECHNICIAN_FOLLOW_UP_MS = 15 * 60 * 1000;
let notices = [];
let technicians = [];
let reviews = [];
const processedStripeEvents = new Set();
const technicianResponses = new Map();
try {
  if (fs.existsSync(DATA_FILE)) {
    const localData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    notices = localData.notices || [];
    technicians = localData.technicians || [];
    reviews = localData.reviews || [];
  }
} catch (error) { console.error('[data] No se pudo cargar el almacenamiento local:', error.message); }
function persistData() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify({ notices, technicians, reviews }, null, 2)); }
  catch (error) { console.error('[data] No se pudo guardar el aviso:', error.message); }
}
const databasePool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
let databaseReady = Promise.resolve();
async function initializeDatabase() {
  if (!databasePool) return;
  await databasePool.query("CREATE TABLE IF NOT EXISTS climainsta_state (id INTEGER PRIMARY KEY, notices JSONB NOT NULL DEFAULT '[]')");
  await databasePool.query("CREATE TABLE IF NOT EXISTS climainsta_technicians (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
  await databasePool.query("CREATE TABLE IF NOT EXISTS climainsta_reviews (id BIGSERIAL PRIMARY KEY, notice_id TEXT UNIQUE NOT NULL, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await databasePool.query("CREATE TABLE IF NOT EXISTS climainsta_stripe_events (event_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  const result = await databasePool.query('SELECT notices FROM climainsta_state WHERE id = 1');
  if (result.rows[0]?.notices) notices = result.rows[0].notices;
  const technicianResult = await databasePool.query('SELECT data FROM climainsta_technicians ORDER BY data->>\'createdAt\' DESC');
  technicians = technicianResult.rows.map(row => row.data);
  const reviewResult = await databasePool.query('SELECT data FROM climainsta_reviews ORDER BY created_at DESC');
  reviews = reviewResult.rows.map(row => row.data);
  const stripeEventResult = await databasePool.query('SELECT event_id FROM climainsta_stripe_events');
  stripeEventResult.rows.forEach(row => processedStripeEvents.add(row.event_id));
  console.log('[data] Base de datos Neon conectada');
}
async function persistDatabase() {
  if (!databasePool) return;
  await databasePool.query('INSERT INTO climainsta_state (id, notices) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET notices = EXCLUDED.notices', [JSON.stringify(notices)]);
  for (const technician of technicians) {
    await databasePool.query('INSERT INTO climainsta_technicians (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [technician.id, JSON.stringify(technician)]);
  }
  const technicianIds = technicians.map(technician => technician.id);
  await databasePool.query('DELETE FROM climainsta_technicians WHERE NOT (id = ANY($1::text[]))', [technicianIds]);
  for (const review of reviews) {
    await databasePool.query('INSERT INTO climainsta_reviews (notice_id, data) VALUES ($1, $2::jsonb) ON CONFLICT (notice_id) DO UPDATE SET data = EXCLUDED.data', [review.noticeId, JSON.stringify(review)]);
  }
}
function saveAllData() {
  persistData();
  persistDatabase().catch(error => console.error('[data] No se pudo guardar en Neon:', error.message));
}
function recordNoticeEvent(notice, type, label, details = '') {
  if (!notice) return;
  if (!Array.isArray(notice.events)) notice.events = [];
  notice.events.push({ id: `EV-${Date.now()}-${notice.events.length}`, type, label, details: String(details || ''), createdAt: new Date().toISOString() });
  if (notice.events.length > 100) notice.events.splice(0, notice.events.length - 100);
}
databaseReady = initializeDatabase().catch(error => console.error('[data] No se pudo conectar a Neon:', error.message));
const PORT = Number(process.env.PORT || 3000);

function gmailClient() {
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN } = process.env;
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN) return null;
  const oauth2 = new google.auth.OAuth2(GMAIL_CLIENT_ID.trim(), GMAIL_CLIENT_SECRET.trim());
  oauth2.setCredentials({ refresh_token: GMAIL_REFRESH_TOKEN.trim() });
  return google.gmail({ version: 'v1', auth: oauth2 });
}

function encodeMessage(message) {
  return Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeMimeWord(value) {
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function reviewTokenSecret() {
  return process.env.REVIEW_TOKEN_SECRET || process.env.ADMIN_PANEL_TOKEN || process.env.STRIPE_WEBHOOK_SECRET || 'climainsta-review-secret-change-me';
}

function createReviewToken(noticeId) {
  const payload = String(noticeId);
  const signature = crypto.createHmac('sha256', reviewTokenSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function noticeIdFromReviewToken(token) {
  const [noticeId, signature] = String(token || '').split('.');
  if (!noticeId || !signature) return '';
  const expected = crypto.createHmac('sha256', reviewTokenSecret()).update(noticeId).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return '';
  return noticeId;
}

function normalizedText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

function technicianEligibility(notice, telegramId) {
  const technician = technicians.find(item => String(item.telegramId || '').trim() === String(telegramId || '').trim());
  if (!technician) return { ok: false, message: 'No estás registrado como técnico en Climainsta.' };
  if (technician.active === false) return { ok: false, message: 'Tu ficha de técnico está inactiva.' };
  if (technician.operational === false) return { ok: false, message: 'Ahora mismo figuras como no operativo.' };
  const services = String(technician.services || '').split(',').map(normalizedText).filter(Boolean);
  if (!services.includes(normalizedText(notice.service))) return { ok: false, message: `No tienes registrada la especialidad de ${notice.service}.` };
  return { ok: true, technician };
}

async function claimStripeEvent(eventId) {
  if (!eventId) return true;
  if (!databasePool) {
    if (processedStripeEvents.has(eventId)) return false;
    processedStripeEvents.add(eventId);
    return true;
  }
  const result = await databasePool.query('INSERT INTO climainsta_stripe_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING RETURNING event_id', [eventId]);
  return result.rowCount === 1;
}

async function sendCustomerAssignmentEmail(notice, winner) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Gmail API no configurada o el aviso no tiene email de cliente');
    return { sent: false, reason: 'gmail_api_not_configured' };
  }
  const subject = `Climainsta · Técnico encontrado para tu aviso ${notice.id}`;
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const logoUrl = `${baseUrl}/LogoClimainsta2.png`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const safeService = String(notice.service || '').replace(/[<>&]/g, '');
  const safeTown = String(notice.town || '').replace(/[<>&]/g, '');
  const paymentBlock = notice.paymentUrl ? `<p style="text-align:center;margin:28px 0"><a href="${notice.paymentUrl}" style="display:inline-block;background:#f39a3d;color:#fff;text-decoration:none;font-weight:700;padding:14px 24px;border-radius:9px">Pagar y confirmar reserva</a></p><p style="text-align:center;font-size:12px;color:#688096">Dispones de 7 minutos para confirmar el aviso.</p>` : '<p style="color:#a9681f">El enlace de pago se generará cuando Stripe esté configurado.</p>';
  const text = `Hola ${safeName},\n\nHemos encontrado un técnico para tu aviso de ${safeService} en ${safeTown}.\nTiempo estimado: ${winner.eta} minutos.\n\n${notice.paymentUrl ? `Paga y confirma aquí: ${notice.paymentUrl}` : 'En breve recibirás el enlace de pago para confirmar la reserva.'}\n\nLa tarifa de Climainsta cubre la gestión urgente del aviso, la localización y el envío del técnico y la primera inspección/diagnóstico inicial. Cualquier reparación, mantenimiento o pieza adicional será presupuestada y facturada directamente por el técnico o empresa colaboradora.\n\nClimainsta`;
  const html = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:22px;text-align:center;background:#fff"><img src="${logoUrl}" alt="Climainsta" style="width:280px;max-width:85%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Aviso actualizado</div><h1 style="font-size:25px;margin:8px 0 0">¡Técnico encontrado!</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>Hemos encontrado un técnico para tu aviso de <strong>${safeService}</strong> en <strong>${safeTown}</strong>.</p><div style="background:#eef8f7;border-radius:12px;padding:16px;margin:22px 0"><div style="font-size:12px;color:#688096">TIEMPO ESTIMADO DE LLEGADA</div><div style="font-size:26px;font-weight:700;color:#087f8c;margin-top:4px">${winner.eta} minutos</div></div>${paymentBlock}<p style="color:#526d80">La tarifa de Climainsta cubre únicamente la gestión urgente del aviso, la localización y el envío del técnico y la primera inspección/diagnóstico inicial. Cualquier reparación, mantenimiento o pieza adicional será presupuestada, contratada y facturada directamente por el técnico o empresa colaboradora.</p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Aviso ${notice.id}<br>Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${notice.email}`,
    `Subject: ${encodeMimeWord(subject)}`,
    'Content-Type: multipart/alternative; boundary="climainsta_boundary"',
    'MIME-Version: 1.0', '',
    '--climainsta_boundary', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text,
    '--climainsta_boundary', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html,
    '--climainsta_boundary--'
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  console.log('[gmail] Email enviado a', notice.email);
  return { sent: true };
}

async function sendCustomerReceivedEmail(notice) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Confirmación inicial no configurada');
    return;
  }
  console.log('[gmail] Enviando confirmación inicial a', notice.email);
  const subject = `Climainsta · Hemos recibido tu aviso ${notice.id}`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const safeService = String(notice.service || '').replace(/[<>&]/g, '');
  const safeTown = String(notice.town || '').replace(/[<>&]/g, '');
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const logoUrl = `${baseUrl}/LogoClimainsta2.png`;
  const text = `Hola ${safeName},\n\nHemos recibido tu aviso de ${safeService} en ${safeTown}. Estamos gestionando tu solicitud y buscando técnico.\n\nClimainsta`;
  const html = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:22px;text-align:center;background:#fff"><img src="${logoUrl}" alt="Climainsta" style="width:280px;max-width:85%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Aviso recibido</div><h1 style="font-size:25px;margin:8px 0 0">Estamos gestionando tu solicitud</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>Hemos recibido correctamente tu aviso de <strong>${safeService}</strong> en <strong>${safeTown}</strong>.</p><div style="background:#eef8f7;border-radius:12px;padding:16px;margin:22px 0;color:#087f8c;font-weight:700">Estamos buscando un técnico disponible para atenderte lo antes posible.</div><p style="color:#526d80">En cuanto encontremos un técnico, recibirás un segundo correo con el tiempo estimado y el enlace para confirmar y pagar la reserva.</p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Aviso ${notice.id}<br>Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${notice.email}`,
    `Subject: ${encodeMimeWord(subject)}`,
    'Content-Type: multipart/alternative; boundary="climainsta_initial"',
    'MIME-Version: 1.0', '',
    '--climainsta_initial', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text,
    '--climainsta_initial', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html,
    '--climainsta_initial--'
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  console.log('[gmail] Confirmación inicial enviada a', notice.email);
}

async function sendNoTechnicianFollowUpEmail(notice) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Seguimiento sin técnico no configurado');
    return { sent: false, reason: 'gmail_api_not_configured' };
  }
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const continueUrl = `${baseUrl}/aviso/seguir-buscando?notice_id=${encodeURIComponent(notice.id)}`;
  const cancelUrl = `${baseUrl}/aviso/cancelar?notice_id=${encodeURIComponent(notice.id)}`;
  const subject = `Climainsta · Seguimos buscando técnico para tu aviso ${notice.id}`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const safeService = String(notice.service || '').replace(/[<>&]/g, '');
  const safeTown = String(notice.town || '').replace(/[<>&]/g, '');
  const baseText = `Hola ${safeName},\n\nTodavía no hemos recibido la confirmación de ningún técnico para tu aviso ${notice.id} de ${safeService} en ${safeTown}.\n\nSi todavía necesitas asistencia, continúa buscando aquí: ${continueUrl}\n\nSi ya no necesitas el servicio, cancela el aviso aquí: ${cancelUrl}\n\nClimainsta`;
  const baseHtml = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:18px;text-align:center;background:#fff"><img src="${baseUrl}/LogoClimainsta2.png" alt="Climainsta" style="width:360px;max-width:95%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Aviso pendiente</div><h1 style="font-size:25px;margin:8px 0 0">Seguimos buscando técnico</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>Todavía no hemos recibido la confirmación de ningún técnico para tu aviso de <strong>${safeService}</strong> en <strong>${safeTown}</strong>.</p><p>¿Quieres que mantengamos activa la búsqueda?</p><p style="text-align:center;margin:26px 0"><a href="${continueUrl}" style="display:inline-block;background:#087f8c;color:#fff;text-decoration:none;font-weight:700;padding:14px 20px;border-radius:9px;margin:5px">Seguir buscando técnico</a><a href="${cancelUrl}" style="display:inline-block;background:#eef2f4;color:#17324d;text-decoration:none;font-weight:700;padding:14px 20px;border-radius:9px;margin:5px">Cancelar aviso</a></p><p style="color:#688096;font-size:13px">Si no eliges ninguna opción, el aviso quedará pausado y no se enviarán nuevos avisos a los técnicos.</p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Aviso ${notice.id}<br>Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${notice.email}`,
    `Subject: ${encodeMimeWord(subject)}`,
    'Content-Type: multipart/alternative; boundary="climainsta_follow_up"',
    'MIME-Version: 1.0', '',
    '--climainsta_follow_up', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', baseText,
    '--climainsta_follow_up', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', baseHtml,
    '--climainsta_follow_up--'
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  console.log('[gmail] Seguimiento sin técnico enviado a', notice.email);
  return { sent: true };
}

async function sendCancellationConfirmationEmail(notice) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Confirmación de cancelación no configurada');
    return { sent: false, reason: 'gmail_api_not_configured' };
  }
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const reactivateUrl = `${baseUrl}/aviso/reactivar?notice_id=${encodeURIComponent(notice.id)}`;
  const closeUrl = `${baseUrl}/aviso/cerrar-definitivamente?notice_id=${encodeURIComponent(notice.id)}`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const subject = `Climainsta · Confirma el cierre de tu aviso ${notice.id}`;
  const text = `Hola ${safeName},\n\nHemos recibido una solicitud para cancelar tu aviso ${notice.id}. Si fue un error y todavía necesitas un técnico, reactiva el aviso aquí: ${reactivateUrl}\n\nSi quieres cerrarlo definitivamente, confirma aquí: ${closeUrl}\n\nClimainsta`;
  const html = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:18px;text-align:center;background:#fff"><img src="${baseUrl}/LogoClimainsta2.png" alt="Climainsta" style="width:360px;max-width:95%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Confirmación necesaria</div><h1 style="font-size:25px;margin:8px 0 0">¿Quieres cerrar tu aviso?</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>Hemos recibido una solicitud para cancelar tu aviso <strong>${notice.id}</strong>.</p><p>Si fue un error y todavía necesitas un técnico, puedes reactivar la búsqueda:</p><p style="text-align:center;margin:26px 0"><a href="${reactivateUrl}" style="display:inline-block;background:#087f8c;color:#fff;text-decoration:none;font-weight:700;padding:14px 20px;border-radius:9px">Reactivar aviso</a></p><p style="text-align:center"><a href="${closeUrl}" style="color:#688096">Cerrar definitivamente el aviso</a></p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Aviso ${notice.id}<br>Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [`From: ${process.env.GMAIL_USER}`, `To: ${notice.email}`, `Subject: ${encodeMimeWord(subject)}`, 'Content-Type: multipart/alternative; boundary="climainsta_cancel"', 'MIME-Version: 1.0', '', '--climainsta_cancel', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text, '--climainsta_cancel', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html, '--climainsta_cancel--'].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  console.log('[gmail] Confirmación de cancelación enviada a', notice.email);
  return { sent: true };
}

async function sendCustomerPaymentConfirmationEmail(notice) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Confirmación de pago no configurada');
    return;
  }
  const subject = `Climainsta · Pago confirmado para tu aviso ${notice.id}`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const safeService = String(notice.service || '').replace(/[<>&]/g, '');
  const safeTown = String(notice.town || '').replace(/[<>&]/g, '');
  const safeTechnician = String(notice.technician?.name || 'nuestro técnico asignado').replace(/[<>&]/g, '');
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const logoUrl = `${baseUrl}/LogoClimainsta2.png`;
  const text = `Hola ${safeName},\n\nHemos confirmado el pago de tu aviso ${notice.id}. El técnico ${safeTechnician} ya ha recibido los datos completos y se pondrá en contacto contigo.\n\nServicio: ${safeService}\nZona: ${safeTown}\nTécnico asignado: ${safeTechnician}\n\nClimainsta`;
  const html = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:18px;text-align:center;background:#fff"><img src="${logoUrl}" alt="Climainsta" style="width:360px;max-width:95%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Pago confirmado</div><h1 style="font-size:25px;margin:8px 0 0">¡Reserva confirmada!</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>Hemos confirmado correctamente el pago de tu aviso.</p><div style="background:#eef8f7;border-radius:12px;padding:16px;margin:22px 0"><div style="font-size:12px;color:#688096">AVISO</div><div style="font-size:22px;font-weight:700;color:#087f8c;margin-top:4px">${notice.id}</div><div style="margin-top:10px">${safeService} · ${safeTown}</div></div><div style="background:#fff7e8;border-left:4px solid #f39a3d;border-radius:8px;padding:14px 16px;margin:20px 0"><div style="font-size:12px;color:#688096;text-transform:uppercase">Técnico asignado</div><div style="font-size:20px;font-weight:700;color:#17324d;margin-top:5px">${safeTechnician}</div></div><p style="color:#526d80">El técnico ya ha recibido los datos completos y se pondrá en contacto contigo para coordinar el servicio.</p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${notice.email}`,
    `Subject: ${encodeMimeWord(subject)}`,
    'Content-Type: multipart/alternative; boundary="climainsta_payment"',
    'MIME-Version: 1.0', '',
    '--climainsta_payment', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text,
    '--climainsta_payment', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html,
    '--climainsta_payment--'
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  console.log('[gmail] Confirmación de pago enviada a', notice.email);
}

async function sendCustomerSatisfactionEmail(notice) {
  const gmail = gmailClient();
  if (!gmail || !notice.email) {
    console.error('[gmail] Encuesta de satisfacción no configurada');
    return;
  }
  const subject = `Climainsta · ¿Qué tal ha sido tu servicio? ${notice.id}`;
  const safeName = String(notice.name || '').replace(/[<>&]/g, '');
  const safeService = String(notice.service || '').replace(/[<>&]/g, '');
  const safeTechnician = String(notice.technician?.name || 'el técnico').replace(/[<>&]/g, '');
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const logoUrl = `${baseUrl}/LogoClimainsta2.png`;
  const reviewToken = createReviewToken(notice.id);
  const internalReviewUrl = `${baseUrl}/valoracion?token=${encodeURIComponent(reviewToken)}`;
  const stars = [1, 2, 3, 4, 5].map(rating => `<a href="${baseUrl}/valoracion?token=${encodeURIComponent(reviewToken)}&rating=${rating}" style="display:inline-block;font-size:28px;text-decoration:none;color:#f39a3d;margin:0 3px">★</a>`).join('');
  const text = `Hola ${safeName},\n\nEl trabajo de ${safeTechnician} para tu aviso ${notice.id} figura como terminado. Nos gustaría conocer tu experiencia: ${internalReviewUrl}\n\nGracias por confiar en Climainsta.`;
  const html = `<!doctype html><html><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><div style="max-width:600px;margin:24px auto;background:#fff;border:1px solid #dce8ef;border-radius:16px;overflow:hidden"><div style="padding:18px;text-align:center;background:#fff"><img src="${logoUrl}" alt="Climainsta" style="width:360px;max-width:95%;height:auto"></div><div style="background:#087f8c;color:#fff;padding:24px 28px"><div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.85">Servicio finalizado</div><h1 style="font-size:25px;margin:8px 0 0">¿Qué tal ha ido?</h1></div><div style="padding:28px"><p>Hola ${safeName},</p><p>El técnico <strong>${safeTechnician}</strong> ha indicado que ha terminado el servicio de <strong>${safeService}</strong>.</p><p>Tu opinión nos ayuda a mejorar y a reconocer el trabajo de nuestros técnicos.</p><div style="text-align:center;margin:24px 0">${stars}</div><p style="text-align:center;margin:0 0 24px;color:#688096;font-size:13px">Selecciona una valoración de 1 a 5 estrellas</p><p style="text-align:center"><a href="${internalReviewUrl}" style="display:inline-block;background:#f39a3d;color:#fff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:9px">Completar valoración</a></p><div style="margin-top:26px;padding-top:18px;border-top:1px solid #dce8ef;font-size:12px;color:#688096">Aviso ${notice.id}<br>Climainsta · Tu técnico de clima, al instante.</div></div></div></body></html>`;
  const raw = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${notice.email}`,
    `Subject: ${encodeMimeWord(subject)}`,
    'Content-Type: multipart/alternative; boundary="climainsta_satisfaction"',
    'MIME-Version: 1.0', '',
    '--climainsta_satisfaction', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text,
    '--climainsta_satisfaction', 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html,
    '--climainsta_satisfaction--'
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(raw) } });
  notice.satisfactionSentAt = new Date().toISOString();
  saveAllData();
  console.log('[gmail] Encuesta de satisfacción enviada a', notice.email);
}

async function createStripeCheckout(notice) {
  if (!process.env.STRIPE_SECRET_KEY) {
    console.log('[stripe] STRIPE_SECRET_KEY no configurada');
    return null;
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY.trim());
  const amount = String(notice.price || '').includes('75') ? 7500 : 6900;
  const baseUrl = process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com';
  const session = await stripe.checkout.sessions.create({
    mode: 'payment', customer_email: notice.email,
    line_items: [{ price_data: { currency: 'eur', product_data: { name: `Aviso Climainsta · ${notice.service}` }, unit_amount: amount }, quantity: 1 }],
    metadata: { notice_id: notice.id },
    success_url: `${baseUrl}/pago-confirmado?notice_id=${notice.id}`,
    cancel_url: `${baseUrl}/pago-cancelado?notice_id=${notice.id}`
  });
  console.log('[stripe] Checkout creado para', notice.id);
  return session.url;
}

async function sendTelegramNotice(notice) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_TECHNICIANS_CHAT_ID;
  if (!token || !chatId) return { sent: false, reason: 'telegram_not_configured' };
  const text = [
    '🚨 NUEVO AVISO DE TRABAJO 🚨',
    `📍 Zona: ${notice.town}`,
    `🔧 Servicio: ${notice.service}`,
    `📝 Avería / Detalles: ${notice.details}`,
    '',
    'Elige el tiempo estimado para gestionar el aviso. Durante 30 segundos se compararán las respuestas.'
  ].join('\n');
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, reply_markup: { inline_keyboard: [[
      { text: '15 min', callback_data: `eta:${notice.id}:15` },
      { text: '30 min', callback_data: `eta:${notice.id}:30` },
      { text: '45 min', callback_data: `eta:${notice.id}:45` },
      { text: '60 min', callback_data: `eta:${notice.id}:60` }
    ]] } })
  });
  const result = await response.json();
  if (!result.ok) console.error('[telegram aviso]', notice.id, result.description || 'respuesta no válida');
  return { sent: Boolean(result.ok), messageId: result.result?.message_id || null, error: result.ok ? null : result.description || 'Telegram rechazó el mensaje' };
}

async function telegramApi(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  return response.json();
}

async function configureTelegramWebhook() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const baseUrl = String(process.env.PUBLIC_BASE_URL || 'https://climainsta-mvp.onrender.com').replace(/\/$/, '');
  if (!token) return;
  try {
    const result = await telegramApi('setWebhook', { url: `${baseUrl}/api/telegram/webhook` });
    console.log('[telegram] Webhook configurado:', result?.ok === true);
  } catch (error) {
    console.error('[telegram] No se pudo configurar el webhook:', error.message);
  }
}

function technicianRecordForNotice(notice) {
  const technicianId = notice.technician?.id;
  const telegramId = notice.technician?.telegramId || technicianId;
  if (technicianId === undefined && telegramId === undefined) return null;
  return technicians.find(item => String(item.id) === String(technicianId) || String(item.telegramId || '').trim() === String(telegramId).trim()) || null;
}

async function sendPaidNoticeToTechnician(notice, { notifyGroup = true } = {}) {
  const technician = technicianRecordForNotice(notice);
  const groupId = process.env.TELEGRAM_TECHNICIANS_CHAT_ID;
  const privateChatId = String(technician?.telegramId || '').trim();
  const privateText = [
    '💳 PAGO CONFIRMADO',
    `Aviso: ${notice.id}`,
    `Cliente: ${notice.name}`,
    `Teléfono: ${notice.phone}`,
    `Zona: ${notice.town}`,
    `Dirección: ${notice.address || 'No indicada'}`,
    `Servicio: ${notice.service}`,
    `Detalles: ${notice.details}`,
    '',
    'Estos datos son privados y corresponden únicamente al aviso que has aceptado.'
  ].join('\n');
  let privateResult = null;
  if (privateChatId) {
    privateResult = await telegramApi('sendMessage', {
      chat_id: privateChatId,
      text: privateText,
      reply_markup: { inline_keyboard: [[{ text: '✅ Marcar trabajo terminado', callback_data: `finish:${notice.id}` }]] }
    });
  }
  if (groupId && notifyGroup) {
    const groupText = privateChatId
      ? `💳 Pago confirmado para ${notice.id}. Los datos completos se han enviado por privado al técnico asignado.`
      : `⚠️ Pago confirmado para ${notice.id}, pero falta el Telegram privado del técnico asignado. Completa su ficha en Administración.`;
    await telegramApi('sendMessage', { chat_id: groupId, text: groupText });
  }
  return { privateSent: privateResult?.ok === true, technicianTelegramConfigured: Boolean(privateChatId) };
}

function closeTechnicianWindow(noticeId) {
  const notice = notices.find(item => item.id === noticeId);
  const responses = technicianResponses.get(noticeId) || [];
  if (!notice) { console.error('[selection] Aviso no encontrado:', noticeId); return; }
  if (notice.status !== 'searching') { console.log('[selection] Aviso ya procesado:', noticeId, notice.status); return; }
  if (!responses.length) {
    notice.etaWindowClosed = true;
    saveAllData();
    console.log('[selection] Sin respuestas iniciales para', noticeId, '; se mantiene activo hasta el seguimiento');
    return;
  }
  responses.sort((a, b) => a.eta - b.eta || a.createdAt.localeCompare(b.createdAt));
  const winner = responses[0];
  notice.status = 'technician_selected';
  notice.technician = winner.technician;
  notice.eta = winner.eta;
  recordNoticeEvent(notice, 'technician_selected', 'Técnico seleccionado', `${winner.technician.name} · ${winner.eta} min`);
  saveAllData();
  console.log('[selection] Técnico seleccionado:', noticeId, winner.eta, 'min');
  console.log('[gmail] Preparando email a:', notice.email || '(sin email)');
  (async()=>{
    notice.paymentUrl = await createStripeCheckout(notice);
    recordNoticeEvent(notice, 'checkout_created', 'Enlace de pago creado');
    saveAllData();
    await sendCustomerAssignmentEmail(notice, winner);
  })()
    .then(result => { notice.customerEmail = result; })
    .catch(error => { notice.customerEmail = { sent: false, reason: 'gmail_error' }; console.error('[gmail]', error.message); });
  telegramApi('sendMessage', {
    chat_id: process.env.TELEGRAM_TECHNICIANS_CHAT_ID,
    text: `✅ Técnico seleccionado para ${notice.id}\nTiempo estimado: ${winner.eta} min\nEl cliente puede continuar con el pago.`
  }).catch(error => console.error('[telegram selection]', error.message));
}

function scheduleNoTechnicianFollowUp(notice) {
  if (!notice || notice.status !== 'searching' || notice.noResponseNotifiedAt) return;
  const storedDueAt = notice.followUpDueAt;
  const parsedDueAt = typeof storedDueAt === 'number' ? storedDueAt : Date.parse(String(storedDueAt || ''));
  const dueAt = Number.isFinite(parsedDueAt) ? parsedDueAt : Date.now() + NO_TECHNICIAN_FOLLOW_UP_MS;
  notice.followUpDueAt = new Date(dueAt).toISOString();
  const delay = Math.max(0, dueAt - Date.now());
  setTimeout(async () => {
    const current = notices.find(item => item.id === notice.id);
    if (!current || current.status !== 'searching' || current.noResponseNotifiedAt) return;
    current.status = 'awaiting_customer_decision';
    current.noResponseNotifiedAt = new Date().toISOString();
    recordNoticeEvent(current, 'no_technician_response', 'Sin respuesta de técnicos', 'Se envió email de seguimiento al cliente');
    saveAllData();
    try { await sendNoTechnicianFollowUpEmail(current); }
    catch (error) { console.error('[gmail seguimiento]', error.message); }
  }, delay);
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function bodyOf(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (error) { reject(error); } });
    req.on('error', reject);
  });
}

function rawBodyOf(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function page(title, message) {
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d"><main style="max-width:560px;margin:70px auto;background:#fff;border:1px solid #dce8ef;border-radius:18px;padding:36px;text-align:center"><h1 style="color:#087f8c">${title}</h1><p style="font-size:16px;line-height:1.6">${message}</p></main></body></html>`;
}

function adminAuthorized(req) {
  const configured = String(process.env.ADMIN_PANEL_TOKEN || '').trim();
  const provided = String(req.headers['x-admin-token'] || '').trim();
  return Boolean(configured && provided && provided === configured);
}

function buildAdminDashboard() {
  const statusCounts = notices.reduce((result, notice) => {
    result[notice.status || 'unknown'] = (result[notice.status || 'unknown'] || 0) + 1;
    return result;
  }, {});
  const technicianStats = new Map(technicians.map(technician => [String(technician.id), { ...technician, jobs: 0, paid: 0, completed: 0, totalEta: 0 }]));
  for (const notice of notices) {
    const technician = notice.technician;
    if (!technician?.id) continue;
    const registeredTechnician = technicianRecordForNotice(notice);
    const key = String(registeredTechnician?.id || technician.id);
    const current = technicianStats.get(key) || { id: key, name: registeredTechnician?.name || technician.name || 'Técnico', jobs: 0, paid: 0, completed: 0, totalEta: 0 };
    current.jobs += 1;
    if (notice.status === 'paid' || notice.status === 'completed') current.paid += 1;
    if (notice.status === 'completed') current.completed += 1;
    if (Number(notice.eta)) current.totalEta += Number(notice.eta);
    technicianStats.set(key, current);
  }
  const etaValues = notices.map(item => Number(item.eta)).filter(Boolean);
  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalNotices: notices.length,
      searching: statusCounts.searching || 0,
      assigned: statusCounts.technician_selected || 0,
      paid: statusCounts.paid || 0,
      completed: statusCounts.completed || 0,
      noResponse: statusCounts.no_technician_response || 0,
      averageEta: etaValues.length ? Math.round(etaValues.reduce((a, b) => a + b, 0) / etaValues.length) : 0
    },
    technicians: [...technicianStats.values()].map(item => ({ ...item, averageEta: item.jobs ? Math.round(item.totalEta / item.jobs) : 0 })),
    notices: notices.map(notice => ({ ...notice, paymentUrl: undefined })),
    reviews
  };
}

const server = http.createServer(async (req, res) => {
  await databaseReady;
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/') {
    const file = candidates.find(fs.existsSync);
    if (!file) return reply(res, 404, { error: 'Interfaz no encontrada' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(file));
  }
  if (req.method === 'GET' && url.pathname === '/admin') {
    const adminFile = roots.map(root => path.join(root, 'admin.html')).find(fs.existsSync) || roots.map(root => path.join(root, 'outputs', 'admin.html')).find(fs.existsSync);
    if (!adminFile) return reply(res, 404, { error: 'Panel de administración no encontrado' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(adminFile));
  }
  if (req.method === 'GET' && url.pathname === '/LogoClimainsta2.png') {
    const logo = roots.map(root => path.join(root, 'LogoClimainsta2.png')).find(fs.existsSync);
    if (!logo) return reply(res, 404, { error: 'Logo no encontrado' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
    return res.end(fs.readFileSync(logo));
  }
  if (req.method === 'GET' && url.pathname === '/valoracion') {
    const token = String(url.searchParams.get('token') || '').trim();
    const noticeId = token ? noticeIdFromReviewToken(token) : String(url.searchParams.get('notice_id') || '').trim();
    const notice = notices.find(item => item.id === noticeId);
    if (!notice) return page('Valoración no disponible', 'No hemos encontrado el aviso asociado a este enlace.');
    const existing = reviews.find(item => item.noticeId === noticeId);
    const safe = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
    if (existing) return page('Valoración recibida', 'Gracias. Ya hemos guardado tu valoración de este servicio.');
    const selected = Number(url.searchParams.get('rating'));
    const stars = [1, 2, 3, 4, 5].map(value => `<button type="button" class="star ${value === selected ? 'selected' : ''}" data-rating="${value}" aria-label="${value} estrellas">★</button>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Valoración · Climainsta</title><style>body{margin:0;background:#f3f8fa;font-family:Arial,sans-serif;color:#17324d}.card{max-width:560px;margin:35px auto;padding:28px;background:#fff;border:1px solid #dce8ef;border-radius:16px}.logo{display:block;width:300px;max-width:90%;margin:0 auto 15px}.hero{background:#087f8c;color:#fff;padding:22px;border-radius:12px;text-align:center}.stars{text-align:center;margin:20px 0}.star{border:0;background:transparent;color:#cbd5da;font-size:42px;cursor:pointer;padding:2px}.star.selected,.star:hover{color:#f39a3d}.field{display:block;margin:15px 0;font-weight:700}.field span{display:block;margin-bottom:7px}.field select,.field textarea{width:100%;padding:11px;border:1px solid #cbdde6;border-radius:9px;font:inherit;box-sizing:border-box}.button{width:100%;border:0;border-radius:9px;background:#f39a3d;color:#fff;font-weight:700;padding:14px;font-size:16px;cursor:pointer}.muted{color:#688096;font-size:13px}</style></head><body><main class="card"><img class="logo" src="/LogoClimainsta2.png" alt="Climainsta"><div class="hero"><div style="font-size:12px;letter-spacing:1px">SERVICIO FINALIZADO</div><h1 style="margin:8px 0">¿Qué tal ha ido?</h1></div><p>Hola ${safe(notice.name)},</p><p>Valora el servicio del técnico <strong>${safe(notice.technician?.name || 'asignado')}</strong>.</p><form id="reviewForm"><input type="hidden" name="notice_id" value="${safe(noticeId)}"><input type="hidden" name="review_token" value="${safe(token)}"><input type="hidden" id="rating" name="rating" value="${selected >= 1 && selected <= 5 ? selected : ''}"><div class="stars">${stars}</div><label class="field"><span>Puntualidad</span><select name="punctuality" required><option value="">Selecciona una valoración</option><option>Muy mala</option><option>Mala</option><option>Correcta</option><option>Buena</option><option>Muy buena</option></select></label><label class="field"><span>Trato y comunicación</span><select name="communication" required><option value="">Selecciona una valoración</option><option>Muy mala</option><option>Mala</option><option>Correcta</option><option>Buena</option><option>Muy buena</option></select></label><label class="field"><span>Comentario</span><textarea name="comment" rows="4" maxlength="1000" placeholder="Cuéntanos brevemente cómo ha ido el servicio"></textarea></label><button class="button" type="submit">Enviar valoración</button><p id="message" class="muted"></p></form><p class="muted">Aviso ${safe(noticeId)} · Climainsta</p></main><script>const form=document.getElementById('reviewForm');const rating=document.getElementById('rating');document.querySelectorAll('.star').forEach(button=>button.addEventListener('click',()=>{rating.value=button.dataset.rating;document.querySelectorAll('.star').forEach(item=>item.classList.toggle('selected',Number(item.dataset.rating)<=Number(rating.value)))}));form.addEventListener('submit',async event=>{event.preventDefault();const message=document.getElementById('message');if(!rating.value){message.textContent='Selecciona entre 1 y 5 estrellas.';return}const response=await fetch('/api/reviews',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(form)))});const result=await response.json();if(!response.ok){message.textContent=result.error||'No se pudo guardar la valoración.';return}form.innerHTML='<h2>¡Gracias por tu valoración!</h2><p>La hemos guardado correctamente y nos ayuda a mejorar Climainsta.</p>'})</script></body></html>`);
  }
  if (req.method === 'POST' && url.pathname === '/api/reviews') {
    try {
      const data = await bodyOf(req);
      const noticeId = String(data.notice_id || '').trim();
      if (data.review_token && noticeIdFromReviewToken(data.review_token) !== noticeId) return reply(res, 403, { ok: false, error: 'Enlace de valoración no válido' });
      const notice = notices.find(item => item.id === noticeId);
      const rating = Number(data.rating);
      if (!notice) return reply(res, 404, { ok: false, error: 'Aviso no encontrado' });
      if (notice.status !== 'completed') return reply(res, 409, { ok: false, error: 'El aviso todavía no está finalizado' });
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return reply(res, 400, { ok: false, error: 'La valoración debe ser de 1 a 5 estrellas' });
      if (reviews.some(item => item.noticeId === noticeId)) return reply(res, 409, { ok: false, error: 'Este aviso ya tiene una valoración' });
      const review = { id: `REV-${Date.now().toString().slice(-8)}`, noticeId, rating, punctuality: String(data.punctuality || '').trim(), communication: String(data.communication || '').trim(), comment: String(data.comment || '').trim().slice(0, 1000), technicianId: notice.technician?.id ?? null, technicianName: notice.technician?.name || 'Técnico', customerName: notice.name || '', createdAt: new Date().toISOString() };
      reviews.push(review);
      recordNoticeEvent(notice, 'review_received', 'Valoración recibida', `${rating}/5 estrellas`);
      saveAllData();
      return reply(res, 201, { ok: true, review });
    } catch (error) { console.error('[api reviews]', error.message); return reply(res, 400, { ok: false, error: 'Datos de valoración no válidos' }); }
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    return reply(res, 200, { ok: true, service: 'climainsta-mvp', telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN) });
  }
  if (req.method === 'GET' && url.pathname === '/pago-confirmado') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Pago recibido', 'Hemos recibido tu pago. El técnico se pondrá en contacto contigo para coordinar el servicio.'));
  }
  if (req.method === 'GET' && url.pathname === '/pago-cancelado') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Pago no completado', 'No se ha confirmado ningún cargo. Puedes volver al enlace de pago cuando estés preparado.'));
  }
  if (req.method === 'GET' && url.pathname === '/aviso/seguir-buscando') {
    const notice = notices.find(item => item.id === url.searchParams.get('notice_id'));
    if (!notice) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page('Aviso no encontrado', 'No hemos encontrado ese aviso.'));
    }
    if (['cancelled', 'paid', 'completed', 'technician_selected'].includes(notice.status)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page('Aviso ya gestionado', 'Este aviso ya no está pendiente de búsqueda.'));
    }
    notice.status = 'searching';
    notice.etaWindowClosed = false;
    notice.noResponseNotifiedAt = null;
    notice.followUpDueAt = new Date(Date.now() + NO_TECHNICIAN_FOLLOW_UP_MS).toISOString();
    technicianResponses.delete(notice.id);
    saveAllData();
    try { await sendTelegramNotice(notice); } catch (error) { console.error('[telegram seguimiento]', error.message); }
    scheduleNoTechnicianFollowUp(notice);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Búsqueda reactivada', 'Hemos reactivado tu aviso y seguimos buscando un técnico disponible.'));
  }
  if (req.method === 'GET' && url.pathname === '/aviso/cancelar') {
    const notice = notices.find(item => item.id === url.searchParams.get('notice_id'));
    if (!notice) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page('Aviso no encontrado', 'No hemos encontrado ese aviso.'));
    }
    notice.status = 'awaiting_cancel_confirmation';
    notice.cancelRequestedAt = new Date().toISOString();
    recordNoticeEvent(notice, 'cancel_requested', 'Solicitud de cancelación', 'Pendiente de confirmación por email');
    saveAllData();
    try { await sendCancellationConfirmationEmail(notice); } catch (error) { console.error('[gmail cancelación]', error.message); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Comprueba tu email', 'Te hemos enviado un correo para confirmar si quieres cerrar definitivamente el aviso o reactivar la búsqueda.'));
  }
  if (req.method === 'GET' && url.pathname === '/aviso/reactivar') {
    const notice = notices.find(item => item.id === url.searchParams.get('notice_id'));
    if (!notice) return res.end(page('Aviso no encontrado', 'No hemos encontrado ese aviso.'));
    if (!['awaiting_cancel_confirmation', 'cancelled'].includes(notice.status)) return res.end(page('Aviso activo', 'Este aviso ya está siendo gestionado.'));
    notice.status = 'searching';
    notice.cancelRequestedAt = null;
    notice.cancelledAt = null;
    notice.noResponseNotifiedAt = null;
    notice.etaWindowClosed = false;
    notice.followUpDueAt = new Date(Date.now() + NO_TECHNICIAN_FOLLOW_UP_MS).toISOString();
    recordNoticeEvent(notice, 'notice_reactivated', 'Aviso reactivado');
    technicianResponses.delete(notice.id);
    saveAllData();
    try { await sendTelegramNotice(notice); } catch (error) { console.error('[telegram reactivación]', error.message); }
    scheduleNoTechnicianFollowUp(notice);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Aviso reactivado', 'Hemos reactivado tu aviso y seguimos buscando un técnico disponible.'));
  }
  if (req.method === 'GET' && url.pathname === '/aviso/cerrar-definitivamente') {
    const notice = notices.find(item => item.id === url.searchParams.get('notice_id'));
    if (!notice) return res.end(page('Aviso no encontrado', 'No hemos encontrado ese aviso.'));
    notice.status = 'cancelled';
    notice.cancelledAt = new Date().toISOString();
    recordNoticeEvent(notice, 'notice_cancelled', 'Aviso cerrado definitivamente');
    saveAllData();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page('Aviso cerrado', 'Tu aviso se ha cerrado definitivamente. Si necesitas ayuda más adelante, puedes crear uno nuevo.'));
  }
  if (req.method === 'GET' && url.pathname === '/api/notices') {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    return reply(res, 200, { notices });
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/dashboard') {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    return reply(res, 200, { ok: true, dashboard: buildAdminDashboard() });
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/admin/notices/') && url.pathname.endsWith('/resend-telegram')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const noticeId = decodeURIComponent(url.pathname.split('/')[4]);
    const notice = notices.find(item => item.id === noticeId);
    if (!notice) return reply(res, 404, { ok: false, error: 'Aviso no encontrado' });
    if (notice.status !== 'paid') return reply(res, 409, { ok: false, error: 'Solo se puede reenviar un aviso pagado y aún no finalizado' });
    try {
      const result = await sendPaidNoticeToTechnician(notice, { notifyGroup: false });
      if (!result.privateSent) return reply(res, 409, { ok: false, error: 'No se pudo enviar el mensaje privado. Revisa el ID de Telegram del técnico.' });
      return reply(res, 200, { ok: true, message: 'Mensaje privado reenviado al técnico' });
    } catch (error) {
      console.error('[telegram resend]', error.message);
      return reply(res, 502, { ok: false, error: 'Telegram no pudo enviar el mensaje' });
    }
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/admin/notices/') && url.pathname.endsWith('/resend-new-telegram')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const noticeId = decodeURIComponent(url.pathname.split('/')[4]);
    const notice = notices.find(item => item.id === noticeId);
    if (!notice) return reply(res, 404, { ok: false, error: 'Aviso no encontrado' });
    if (!['searching', 'no_technician_response'].includes(notice.status)) return reply(res, 409, { ok: false, error: 'Este aviso ya no está en búsqueda de técnico' });
    try {
      const result = await sendTelegramNotice(notice);
      if (!result.sent) return reply(res, 502, { ok: false, error: result.error || 'Telegram no pudo enviar el aviso' });
      return reply(res, 200, { ok: true, message: 'Aviso reenviado al grupo de técnicos' });
    } catch (error) {
      console.error('[telegram aviso resend]', error.message);
      return reply(res, 502, { ok: false, error: 'Telegram no pudo enviar el aviso' });
    }
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/admin/notices/') && url.pathname.endsWith('/send-cancel-confirmation')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const noticeId = decodeURIComponent(url.pathname.split('/')[4]);
    const notice = notices.find(item => item.id === noticeId);
    if (!notice) return reply(res, 404, { ok: false, error: 'Aviso no encontrado' });
    if (notice.status !== 'cancelled') return reply(res, 409, { ok: false, error: 'Este aviso no está cancelado' });
    notice.status = 'awaiting_cancel_confirmation';
    notice.cancelRequestedAt = new Date().toISOString();
    saveAllData();
    try { await sendCancellationConfirmationEmail(notice); return reply(res, 200, { ok: true, message: 'Email de confirmación enviado' }); }
    catch (error) { console.error('[gmail cancelación resend]', error.message); return reply(res, 502, { ok: false, error: 'No se pudo enviar el email' }); }
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/admin/notices/') && url.pathname.endsWith('/resend-satisfaction')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const noticeId = decodeURIComponent(url.pathname.split('/')[4]);
    const notice = notices.find(item => item.id === noticeId);
    if (!notice) return reply(res, 404, { ok: false, error: 'Aviso no encontrado' });
    if (notice.status !== 'completed') return reply(res, 409, { ok: false, error: 'El aviso todavía no está finalizado' });
    try {
      await sendCustomerSatisfactionEmail(notice);
      return reply(res, 200, { ok: true, message: 'Email de valoración enviado' });
    } catch (error) {
      console.error('[gmail satisfaction resend]', error.message);
      return reply(res, 502, { ok: false, error: `No se pudo enviar el email: ${error.message}` });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/technicians') {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    try {
      const data = await bodyOf(req);
      const technician = {
        id: `TEC-${Date.now().toString().slice(-6)}`,
        type: data.type === 'empresa' ? 'empresa' : 'autonomo',
        name: String(data.name || '').trim(),
        company: String(data.company || '').trim(),
        taxId: String(data.taxId || '').trim(),
        phone: String(data.phone || '').trim(),
        email: String(data.email || '').trim().toLowerCase(),
        towns: String(data.towns || '').trim(),
        services: String(data.services || '').trim(),
        telegramId: String(data.telegramId || '').trim(),
        active: data.active !== false,
        operational: data.operational === true,
        createdAt: new Date().toISOString()
      };
      if (!technician.name || !technician.phone || !technician.email) return reply(res, 400, { ok: false, error: 'Nombre, teléfono y email son obligatorios' });
      technicians.push(technician);
      saveAllData();
      return reply(res, 201, { ok: true, technician });
    } catch { return reply(res, 400, { ok: false, error: 'Datos no válidos' }); }
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/technicians/')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const technicianId = decodeURIComponent(url.pathname.split('/').pop());
    const index = technicians.findIndex(item => item.id === technicianId);
    if (index === -1) return reply(res, 404, { ok: false, error: 'Técnico no encontrado' });
    const [removed] = technicians.splice(index, 1);
    saveAllData();
    return reply(res, 200, { ok: true, technician: removed });
  }
  if (req.method === 'PATCH' && url.pathname.startsWith('/api/admin/technicians/')) {
    if (!adminAuthorized(req)) return reply(res, 401, { ok: false, error: 'No autorizado' });
    const technicianId = decodeURIComponent(url.pathname.split('/').pop());
    const technician = technicians.find(item => item.id === technicianId);
    if (!technician) return reply(res, 404, { ok: false, error: 'Técnico no encontrado' });
    try {
      const data = await bodyOf(req);
      for (const key of ['type', 'name', 'company', 'taxId', 'phone', 'email', 'towns', 'services', 'telegramId']) {
        if (data[key] !== undefined) technician[key] = String(data[key]).trim();
      }
      if (data.active !== undefined) technician.active = Boolean(data.active);
      saveAllData();
      return reply(res, 200, { ok: true, technician });
    } catch { return reply(res, 400, { ok: false, error: 'Datos no válidos' }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/notices') {
    try {
      const data = await bodyOf(req);
      const allowedServices = ['Aire acondicionado', 'Calefacción'];
      const selectedService = String(data.service || '').trim();
      const selectedDay = String(data.day || '').trim();
      if (!allowedServices.includes(selectedService)) return reply(res, 400, { ok: false, error: 'Selecciona Aire acondicionado o Calefacción' });
      if (!['weekday', 'weekend'].includes(selectedDay)) return reply(res, 400, { ok: false, error: 'Selecciona si el aviso es entre semana o fin de semana' });
      data.service = selectedService;
      data.day = selectedDay;
      data.price = selectedDay === 'weekend' ? '75 €' : '69 €';
      const notice = { id: `CL-${Date.now().toString().slice(-6)}`, ...data, status: 'searching', createdAt: new Date().toISOString() };
    recordNoticeEvent(notice, 'notice_created', 'Aviso creado', `${notice.service} · ${notice.town}`);
    notice.followUpDueAt = new Date(Date.now() + NO_TECHNICIAN_FOLLOW_UP_MS).toISOString();
    notices.push(notice);
    saveAllData();
    scheduleNoTechnicianFollowUp(notice);
    try {
      await sendCustomerReceivedEmail(notice);
    } catch (error) {
      console.error('[gmail inicial]', error.message);
    }
      let telegram = { sent: false, reason: 'not_attempted' };
      try { telegram = await sendTelegramNotice(notice); } catch (error) { telegram = { sent: false, reason: 'telegram_error' }; console.error('[telegram]', error.message); }
      recordNoticeEvent(notice, telegram.sent ? 'telegram_notice_sent' : 'telegram_notice_failed', telegram.sent ? 'Aviso enviado a Telegram' : 'Error al enviar aviso a Telegram', telegram.error || telegram.reason || '');
      saveAllData();
      return reply(res, 201, { ok: true, notice, telegram });
    } catch (error) { console.error('[api notices]', error.stack || error.message); return reply(res, 500, { ok: false, error: error.message || 'No se pudo crear el aviso' }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') {
    try {
      const payload = await rawBodyOf(req);
      const signature = req.headers['stripe-signature'];
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!secret) return reply(res, 500, { ok: false, error: 'STRIPE_WEBHOOK_SECRET no configurado' });
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY.trim());
      const event = stripe.webhooks.constructEvent(payload, signature, secret);
      if (!(await claimStripeEvent(event.id))) {
        console.log('[stripe] Evento repetido ignorado:', event.id);
        return reply(res, 200, { received: true, duplicate: true });
      }
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const notice = notices.find(item => item.id === session.metadata?.notice_id);
        if (notice) {
          notice.status = 'paid';
          notice.paidAt = new Date().toISOString();
          recordNoticeEvent(notice, 'payment_confirmed', 'Pago confirmado');
          saveAllData();
          const telegramResult = await sendPaidNoticeToTechnician(notice);
          console.log('[telegram] Datos completos enviados por privado al técnico:', telegramResult.privateSent);
          await sendCustomerPaymentConfirmationEmail(notice);
          console.log('[stripe] Pago confirmado para', notice.id);
        }
      }
      return reply(res, 200, { received: true });
    } catch (error) {
      console.error('[stripe webhook]', error.message);
      return reply(res, 400, { ok: false, error: 'Webhook Stripe no válido' });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/telegram/webhook') {
    try {
      const update = await bodyOf(req);
      const message = update.message;
      if (message?.chat?.type === 'private' && message.from?.id) {
        const technician = technicians.find(item => String(item.telegramId || '').trim() === String(message.from.id).trim());
        if (!technician) {
          await telegramApi('sendMessage', { chat_id: message.chat.id, text: 'Tu cuenta de Telegram todavía no está vinculada a un técnico de Climainsta. Contacta con administración para registrar tu ID.' });
          return reply(res, 200, { ok: true });
        }
        const command = String(message.text || '').trim().toLowerCase();
        if (command === '/start' || command === '/operativo' || command === '/no_operativo' || command.includes('estoy operativo') || command.includes('no estoy operativo')) {
          if (command === '/no_operativo' || command.includes('no estoy operativo')) {
            technician.operational = false;
            technician.operationalAt = new Date().toISOString();
            saveAllData();
            await telegramApi('sendMessage', { chat_id: message.chat.id, text: '⏸️ Estado actualizado: ahora figuras como no operativo. No podrás responder a nuevos avisos.', reply_markup: { keyboard: [['✅ Estoy operativo']], resize_keyboard: true } });
          } else if (command === '/operativo' || command.includes('estoy operativo')) {
            technician.operational = true;
            technician.operationalAt = new Date().toISOString();
            saveAllData();
            await telegramApi('sendMessage', { chat_id: message.chat.id, text: '✅ Estado actualizado: estás operativo y puedes responder a avisos de tus especialidades.', reply_markup: { keyboard: [['⏸️ No estoy operativo']], resize_keyboard: true } });
          } else {
            await telegramApi('sendMessage', { chat_id: message.chat.id, text: technician.operational === false ? 'Ahora figuras como no operativo.' : 'Ahora figuras como operativo.', reply_markup: { keyboard: technician.operational === false ? [['✅ Estoy operativo']] : [['⏸️ No estoy operativo']], resize_keyboard: true } });
          }
          return reply(res, 200, { ok: true });
        }
      }
      const callback = update.callback_query;
      if (callback?.data?.startsWith('finish:')) {
        const [, noticeId] = callback.data.split(':');
        const notice = notices.find(item => item.id === noticeId);
        if (notice && notice.status === 'paid') {
          notice.status = 'completed';
          notice.completedAt = new Date().toISOString();
          recordNoticeEvent(notice, 'work_completed', 'Trabajo finalizado', `Finalizado por ${notice.technician?.name || 'técnico'}`);
          saveAllData();
          await telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text: 'Trabajo marcado como terminado' });
          await telegramApi('editMessageReplyMarkup', { chat_id: callback.message?.chat?.id, message_id: callback.message?.message_id, reply_markup: { inline_keyboard: [] } });
          try { await sendCustomerSatisfactionEmail(notice); } catch (error) { console.error('[gmail satisfacción]', error.message); }
          console.log('[completion] Trabajo terminado:', noticeId);
        } else {
          await telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text: 'Este aviso no está pendiente de finalizar.' });
        }
      } else if (callback?.data?.startsWith('eta:')) {
        const [, noticeId, etaText] = callback.data.split(':');
        const eta = Number(etaText);
        const notice = notices.find(item => item.id === noticeId);
        console.log('[telegram webhook] Respuesta recibida para', noticeId, eta, 'min; aviso encontrado:', Boolean(notice));
        if (notice && notice.status === 'searching' && !notice.etaWindowClosed && [15, 30, 45, 60].includes(eta)) {
          const eligibility = technicianEligibility(notice, callback.from?.id);
          if (!eligibility.ok) {
            await telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text: eligibility.message, show_alert: true });
            console.log('[telegram] Respuesta rechazada para', noticeId, ':', eligibility.message);
            return reply(res, 200, { ok: true, rejected: true });
          }
          const responses = technicianResponses.get(noticeId) || [];
          if (!responses.some(item => item.technician.id === callback.from?.id)) {
            const responseRecord = { eta, createdAt: new Date().toISOString(), technician: {
              id: eligibility.technician.id, telegramId: callback.from?.id, name: eligibility.technician.name || [callback.from?.first_name, callback.from?.last_name].filter(Boolean).join(' ') || 'Técnico'
            }};
            responses.push(responseRecord);
            recordNoticeEvent(notice, 'technician_response', 'Respuesta de técnico', `${eligibility.technician.name} · ${eta} min`);
            notice.technicianResponses = responses;
            saveAllData();
            technicianResponses.set(noticeId, responses);
            setTimeout(() => closeTechnicianWindow(noticeId), 30000);
          }
          await telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text: `Respuesta registrada: ${eta} minutos` });
        } else {
          await telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text: 'Este aviso ya no está disponible.' });
        }
      }
      console.log('[telegram webhook]', callback ? 'callback recibido' : 'actualización recibida');
      return reply(res, 200, { ok: true });
    }
    catch { return reply(res, 400, { ok: false, error: 'Actualización no válida' }); }
  }
  return reply(res, 404, { error: 'Ruta no encontrada' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Climainsta MVP escuchando en el puerto ${PORT}`);
  configureTelegramWebhook();
  for (const notice of notices) scheduleNoTechnicianFollowUp(notice);
});

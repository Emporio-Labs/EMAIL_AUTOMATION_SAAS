import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { TEST_CONTACTS } from '../config/test-context';
import { requireAuth } from '../middleware/require-auth';
import { requireTenant } from '../middleware/require-tenant';
import { requireAuthOrApiKey } from '../middleware/require-scope';
import { supabaseAdmin } from '../lib/supabase';
import { normalizeEmail } from '../utils/normalize-email';
import {
  ChannelVerifyRefused,
  confirmChannelVerification,
  lookupContactByChannel,
  startChannelVerification,
} from '../lib/contact-channels';

export const contactsRouter = Router();

const channelEnum = z.enum(['whatsapp', 'website']);

const byChannelQuerySchema = z.object({
  channel: channelEnum.default('whatsapp'),
  address: z.string().trim().min(2).max(160),
});

const verifyStartSchema = z.object({
  channel: channelEnum.default('whatsapp'),
  address: z.string().trim().min(2).max(160),
  email: z.string().trim().email(),
  from: z.string().trim().email().optional(),
});

const verifyConfirmSchema = z.object({
  channel: channelEnum.default('whatsapp'),
  address: z.string().trim().min(2).max(160),
  code: z.string().trim().min(4).max(16),
});

const contactSchema = z.object({
  email: z.string().trim().email(),
  // Treat empty strings as missing — transform empty -> undefined then optional
  firstName: z.string().trim().max(120).transform((s) => (s === "" ? undefined : s)).optional(),
  lastName: z.string().trim().max(120).transform((s) => (s === "" ? undefined : s)).optional(),
});

const importSchema = z.object({
  contacts: z.array(contactSchema).min(1),
});

// ── Channel-to-Email Lookup & Verification (API key or dashboard) ────────────

contactsRouter.get('/by-channel', requireAuthOrApiKey('contacts:read'), async (request, response) => {
  const parsed = byChannelQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid query', issues: parsed.error.flatten() });
    return;
  }

  try {
    const record = await lookupContactByChannel(request.tenant!.id, parsed.data.channel, parsed.data.address);
    if (!record) {
      response.status(404).json({ error: 'Contact channel not found' });
      return;
    }
    response.json(record);
  } catch (err) {
    console.error('[contacts/by-channel] error:', err);
    response.status(500).json({ error: 'Failed to look up channel contact' });
  }
});

contactsRouter.post('/verify/start', requireAuthOrApiKey('contacts:verify'), async (request, response) => {
  const parsed = verifyStartSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }

  try {
    const result = await startChannelVerification({
      tenantId: request.tenant!.id,
      tenantName: request.tenant!.name,
      channel: parsed.data.channel,
      address: parsed.data.address,
      email: parsed.data.email,
      from: parsed.data.from,
      tenantRateLimit: request.tenant!.rateLimit ?? null,
    });
    response.status(202).json(result);
  } catch (err) {
    if (err instanceof ChannelVerifyRefused) {
      if (err.retryAfterSeconds) response.setHeader('Retry-After', String(err.retryAfterSeconds));
      response.status(err.status).json({
        error: err.message,
        reason: err.reason,
        ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}),
      });
      return;
    }
    console.error('[contacts/verify/start] error:', err);
    response.status(500).json({ error: 'Failed to start email verification' });
  }
});

contactsRouter.post('/verify/confirm', requireAuthOrApiKey('contacts:verify'), async (request, response) => {
  const parsed = verifyConfirmSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }

  try {
    const outcome = await confirmChannelVerification({
      tenantId: request.tenant!.id,
      channel: parsed.data.channel,
      address: parsed.data.address,
      code: parsed.data.code,
    });

    if (!outcome.ok) {
      const status = outcome.reason === 'too_many_attempts' ? 429 : 400;
      response.status(status).json({
        verified: false,
        reason: outcome.reason,
        attemptsRemaining: outcome.attemptsRemaining,
      });
      return;
    }

    response.json({
      verified: true,
      email: outcome.email,
      contact_id: outcome.contactId,
    });
  } catch (err) {
    console.error('[contacts/verify/confirm] error:', err);
    response.status(500).json({ error: 'Failed to confirm verification code' });
  }
});

// ── Dashboard Contact Routes (JWT only) ──────────────────────────────────────

contactsRouter.use(requireAuth, requireTenant);

contactsRouter.get('/', async (request, response) => {
  const tenantId = request.tenant?.id;

  const { data, error } = await supabaseAdmin
    .from('contacts')
    .select('id, email, first_name, last_name, created_at, updated_at')
    .eq('tenant_id', tenantId as string)
    .order('created_at', { ascending: false });

  if (error) {
    if (env.AUTH_BYPASS) {
      response.json({ contacts: TEST_CONTACTS });
      return;
    }

    response.status(500).json({ error: 'Failed to load contacts' });
    return;
  }

  response.json({ contacts: data ?? [] });
});

contactsRouter.post('/', async (request, response) => {
  const parsed = contactSchema.safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }

  const tenantId = request.tenant?.id;
  const email = normalizeEmail(parsed.data.email);

  const { data, error } = await supabaseAdmin
    .from('contacts')
    .upsert(
      {
        tenant_id: tenantId as string,
        email,
        first_name: parsed.data.firstName && parsed.data.firstName.trim() ? parsed.data.firstName.trim() : null,
        last_name: parsed.data.lastName && parsed.data.lastName.trim() ? parsed.data.lastName.trim() : null,
        updated_at: new Date().toISOString(),
      },
      {
        onConflict: 'tenant_id,email',
      },
    )
    .select('id, email, first_name, last_name, created_at, updated_at')
    .single();

  if (error || !data) {
    if (env.AUTH_BYPASS) {
      response.status(201).json({
        contact: {
          id: crypto.randomUUID(),
          email,
          first_name: parsed.data.firstName ?? null,
          last_name: parsed.data.lastName ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
      return;
    }

    response.status(500).json({ error: 'Failed to save contact' });
    return;
  }

  response.status(201).json({ contact: data });
});

contactsRouter.post('/import', async (request, response) => {
  const parsed = importSchema.safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }

  const tenantId = request.tenant?.id;
  const rows = parsed.data.contacts.map((contact) => ({
    tenant_id: tenantId as string,
    email: normalizeEmail(contact.email),
    first_name: contact.firstName && contact.firstName.trim() ? contact.firstName.trim() : null,
    last_name: contact.lastName && contact.lastName.trim() ? contact.lastName.trim() : null,
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabaseAdmin.from('contacts').upsert(rows, {
    onConflict: 'tenant_id,email',
  });

  if (error) {
    if (env.AUTH_BYPASS) {
      response.status(201).json({ imported: rows.length });
      return;
    }

    response.status(500).json({ error: 'Failed to import contacts' });
    return;
  }

  response.status(201).json({ imported: rows.length });
});

contactsRouter.delete('/:contactId', async (request, response) => {
  const tenantId = request.tenant?.id;

  const { error } = await supabaseAdmin
    .from('contacts')
    .delete()
    .eq('tenant_id', tenantId as string)
    .eq('id', request.params.contactId);

  if (error) {
    response.status(500).json({ error: 'Failed to delete contact' });
    return;
  }

  response.status(204).send();
});
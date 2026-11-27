import { randomUUID } from 'crypto';
import { env } from '../config/env';
import { supabaseAdmin } from './supabase';
import { buildEmailJobMessage, publishEmailJobMessage } from './sqs';
import { OTP_LIMITS, generateOtpCode, hashOtpCode, normalizeOtpInput, renderOtpEmail } from './otp';
import { normalizeEmail } from '../utils/normalize-email';
import { computeHtmlHash } from '../utils/hash';

export type SupportedChannel = 'whatsapp' | 'website';

/** Normalizes WhatsApp phone numbers to digits; trims website identifiers. */
export function normalizeChannelAddress(channel: SupportedChannel, raw: string): string {
  const trimmed = raw.trim();
  if (channel === 'whatsapp') {
    const digits = trimmed.replace(/\D+/g, '');
    return digits || trimmed;
  }
  return trimmed.toLowerCase();
}

export function maskEmailAddress(email: string): string {
  const [local, domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

export function channelVerifyPurpose(channel: SupportedChannel, normalizedAddress: string): string {
  return `channel_verify:${channel}:${normalizedAddress}`;
}

/**
 * Caps on verification codes started from a chat channel. Anyone can type any email address into
 * WhatsApp, so without these one number (or a few) could flood a stranger's inbox with codes.
 * Channel codes live in otp_codes, so they also count towards the /v1/otp per-email limits.
 */
export const CHANNEL_VERIFY_LIMITS = {
  perAddressPerHour: 3, // one WhatsApp number, any email addresses
  perEmailPerMinute: OTP_LIMITS.perEmailPerMinute,
  perEmailPerHour: 3, // one email address, any WhatsApp numbers
  perTenantPerMinuteDefault: OTP_LIMITS.perTenantPerMinuteDefault,
};

export type ChannelVerifyRefusalReason = 'suppressed' | 'address_rate_limited' | 'email_rate_limited' | 'tenant_rate_limited';

/** Thrown by startChannelVerification when no code may be sent; the route maps it to 422/429. */
export class ChannelVerifyRefused extends Error {
  constructor(
    public readonly status: 422 | 429,
    public readonly reason: ChannelVerifyRefusalReason,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ChannelVerifyRefused';
  }
}

/** Pure check of the recent-send counts against CHANNEL_VERIFY_LIMITS; null means a code may be sent. */
export function channelVerifyRefusal(
  counts: { addressLastHour: number; emailLastMinute: number; emailLastHour: number; tenantLastMinute: number },
  tenantPerMinute: number = CHANNEL_VERIFY_LIMITS.perTenantPerMinuteDefault,
): ChannelVerifyRefused | null {
  if (counts.addressLastHour >= CHANNEL_VERIFY_LIMITS.perAddressPerHour) {
    return new ChannelVerifyRefused(429, 'address_rate_limited',
      `At most ${CHANNEL_VERIFY_LIMITS.perAddressPerHour} verification codes per chat number per hour.`, 3600);
  }
  if (counts.emailLastMinute >= CHANNEL_VERIFY_LIMITS.perEmailPerMinute) {
    return new ChannelVerifyRefused(429, 'email_rate_limited',
      'A code was just sent to this address. Wait a minute before asking for another.', 60);
  }
  if (counts.emailLastHour >= CHANNEL_VERIFY_LIMITS.perEmailPerHour) {
    return new ChannelVerifyRefused(429, 'email_rate_limited',
      `At most ${CHANNEL_VERIFY_LIMITS.perEmailPerHour} verification codes per email address per hour.`, 3600);
  }
  if (counts.tenantLastMinute >= tenantPerMinute) {
    return new ChannelVerifyRefused(429, 'tenant_rate_limited', `This account allows ${tenantPerMinute} codes per minute.`, 60);
  }
  return null;
}

async function assertChannelVerifyAllowed(tenantId: string, purpose: string, email: string, tenantRateLimit?: number | null): Promise<void> {
  const { data: suppressedRow } = await supabaseAdmin
    .from('suppressed')
    .select('email')
    .eq('email', email)
    .or(`tenant_id.eq.${tenantId},tenant_id.is.null`)
    .limit(1)
    .maybeSingle();
  if (suppressedRow) {
    throw new ChannelVerifyRefused(422, 'suppressed', 'This address previously bounced or marked mail as spam, so no code was sent.');
  }

  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  const [{ data: counts, error: countsError }, { count: addressLastHour, error: addressError }] = await Promise.all([
    supabaseAdmin.rpc('otp_rate_counts', { p_tenant_id: tenantId, p_email: email, p_client_ip: null }),
    supabaseAdmin
      .from('otp_codes')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId)
      .eq('purpose', purpose)
      .gt('created_at', since),
  ]);
  if (countsError || addressError) {
    throw new Error('Failed to check verification rate limits');
  }

  const c = (Array.isArray(counts) ? counts[0] : counts) as Record<string, number>;
  const refusal = channelVerifyRefusal(
    {
      addressLastHour: addressLastHour ?? 0,
      emailLastMinute: c?.email_last_minute ?? 0,
      emailLastHour: c?.email_last_hour ?? 0,
      tenantLastMinute: c?.tenant_last_minute ?? 0,
    },
    tenantRateLimit && tenantRateLimit > 0 ? tenantRateLimit : CHANNEL_VERIFY_LIMITS.perTenantPerMinuteDefault,
  );
  if (refusal) {
    throw refusal;
  }
}

async function resolveVerificationSender(tenantId: string, preferredFrom?: string): Promise<string> {
  if (preferredFrom) {
    return normalizeEmail(preferredFrom);
  }
  const { data } = await supabaseAdmin
    .from('sending_addresses')
    .select('address')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  return data?.address ? normalizeEmail(data.address) : env.PLATFORM_FROM_EMAIL;
}

export async function lookupContactByChannel(
  tenantId: string,
  channel: SupportedChannel,
  rawAddress: string,
): Promise<{ contact_id: string | null; channel: SupportedChannel; address: string; email: string; verified: boolean } | null> {
  const address = normalizeChannelAddress(channel, rawAddress);
  const { data, error } = await supabaseAdmin
    .from('contact_channels')
    .select('contact_id, channel, address, email, verified')
    .eq('tenant_id', tenantId)
    .eq('channel', channel)
    .eq('address', address)
    .maybeSingle();

  if (error) {
    throw new Error('Failed to lookup channel contact');
  }

  return data as { contact_id: string | null; channel: SupportedChannel; address: string; email: string; verified: boolean } | null;
}

export async function startChannelVerification(input: {
  tenantId: string;
  tenantName: string;
  channel: SupportedChannel;
  address: string;
  email: string;
  from?: string;
  tenantRateLimit?: number | null;
}): Promise<{ codeId: string; maskedEmail: string; expiresIn: number }> {
  const address = normalizeChannelAddress(input.channel, input.address);
  const email = normalizeEmail(input.email);
  const purpose = channelVerifyPurpose(input.channel, address);
  const ttlSeconds = 600;
  const maxAttempts = 5;

  // Before anything is written: suppression list and send caps (throws ChannelVerifyRefused).
  await assertChannelVerifyAllowed(input.tenantId, purpose, email, input.tenantRateLimit);

  // Supersede older pending verification codes for the same channel address.
  await supabaseAdmin
    .from('otp_codes')
    .update({ status: 'superseded', consumed_at: new Date().toISOString() })
    .eq('tenant_id', input.tenantId)
    .eq('purpose', purpose)
    .eq('status', 'pending');

  const codeId = randomUUID();
  const code = generateOtpCode(6);
  const codeHash = hashOtpCode(codeId, code);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const { error: insertOtpError } = await supabaseAdmin.from('otp_codes').insert({
    id: codeId,
    tenant_id: input.tenantId,
    email,
    purpose,
    code_hash: codeHash,
    max_attempts: maxAttempts,
    expires_at: expiresAt,
    status: 'pending',
  });

  if (insertOtpError) {
    throw new Error(`Failed to create verification code: ${insertOtpError.message}`);
  }

  const fromEmail = await resolveVerificationSender(input.tenantId, input.from);
  const rendered = renderOtpEmail({
    code,
    appName: input.tenantName || 'SwayamMail',
    ttlMinutes: Math.round(ttlSeconds / 60),
  });

  const jobId = randomUUID();
  const htmlHash = computeHtmlHash(rendered.html);
  await supabaseAdmin.from('email_html_contents').upsert({ hash: htmlHash, html: rendered.html }, { onConflict: 'hash' });

  const { error: jobError } = await supabaseAdmin.from('email_jobs').insert({
    job_id: jobId,
    tenant_id: input.tenantId,
    from_email: fromEmail,
    to_email: email,
    subject: rendered.subject,
    html_hash: htmlHash,
    status: 'queued',
    email_type: 'transactional',
    source: 'api',
    send_reason: 'on_request',
  });

  if (jobError) {
    throw new Error(`Failed to queue verification email: ${jobError.message}`);
  }

  await supabaseAdmin.from('otp_codes').update({ job_id: jobId }).eq('id', codeId);

  const sqsQueue = env.OTP_SQS_QUEUE_URL ?? env.SQS_QUEUE_URL;
  await publishEmailJobMessage(
    buildEmailJobMessage({
      jobId,
      tenantId: input.tenantId,
      from: fromEmail,
      fromName: input.tenantName || env.PLATFORM_FROM_NAME,
      to: email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      configurationSetName: env.SES_CONFIGURATION_SET,
    }),
    sqsQueue,
  );

  return {
    codeId,
    maskedEmail: maskEmailAddress(email),
    expiresIn: ttlSeconds,
  };
}

export async function confirmChannelVerification(input: {
  tenantId: string;
  channel: SupportedChannel;
  address: string;
  code: string;
}): Promise<
  | { ok: true; email: string; contactId: string | null }
  | { ok: false; reason: 'not_found' | 'invalid_code' | 'expired' | 'too_many_attempts'; attemptsRemaining: number }
> {
  const address = normalizeChannelAddress(input.channel, input.address);
  const purpose = channelVerifyPurpose(input.channel, address);
  const cleanCode = normalizeOtpInput(input.code);

  const { data: pendingCode, error: findError } = await supabaseAdmin
    .from('otp_codes')
    .select('id, email')
    .eq('tenant_id', input.tenantId)
    .eq('purpose', purpose)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (findError || !pendingCode) {
    return { ok: false, reason: 'not_found', attemptsRemaining: 0 };
  }

  const candidateHash = hashOtpCode(pendingCode.id, cleanCode);
  const { data: verifyRows, error: rpcError } = await supabaseAdmin.rpc('otp_verify_attempt', {
    p_tenant_id: input.tenantId,
    p_email: pendingCode.email,
    p_code_id: pendingCode.id,
    p_candidate_hash: candidateHash,
  });

  if (rpcError || !Array.isArray(verifyRows) || verifyRows.length === 0) {
    throw new Error('Failed to verify OTP code');
  }

  const outcome = verifyRows[0] as { result: string; attempts_remaining: number };
  if (outcome.result !== 'verified') {
    const mapped =
      outcome.result === 'expired'
        ? 'expired'
        : outcome.result === 'too_many_attempts'
          ? 'too_many_attempts'
          : 'invalid_code';
    return { ok: false, reason: mapped, attemptsRemaining: outcome.attempts_remaining ?? 0 };
  }

  const email = normalizeEmail(pendingCode.email);
  const now = new Date().toISOString();

  const { data: contactRow } = await supabaseAdmin
    .from('contacts')
    .upsert(
      { tenant_id: input.tenantId, email, updated_at: now },
      { onConflict: 'tenant_id,email' },
    )
    .select('id')
    .single();

  const contactId = contactRow?.id ?? null;

  const { error: channelError } = await supabaseAdmin
    .from('contact_channels')
    .upsert(
      {
        tenant_id: input.tenantId,
        contact_id: contactId,
        channel: input.channel,
        address,
        email,
        verified: true,
        verified_at: now,
        updated_at: now,
      },
      { onConflict: 'tenant_id,channel,address' },
    );

  if (channelError) {
    throw new Error(`Failed to store verified channel contact: ${channelError.message}`);
  }

  return { ok: true, email, contactId };
}

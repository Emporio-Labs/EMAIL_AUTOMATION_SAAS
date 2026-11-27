// Unit tests for scoped API keys and channel-contact helpers.
Object.assign(process.env, {
  SUPABASE_URL: 'http://localhost:54321',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  SQS_QUEUE_URL: 'http://localhost:9324/queue/test',
  INTERNAL_KEY: 'x'.repeat(32),
  PLATFORM_FROM_EMAIL: 'noreply@example.com',
  PLATFORM_FROM_NAME: 'Test',
  BASE_URL: 'http://localhost:3000',
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

test('hasScope preserves legacy full-access keys and enforces explicit scopes', async () => {
  const { hasScope } = await import('../src/middleware/require-scope');
  assert.equal(hasScope(null, 'emails:send_on_request'), true);
  assert.equal(hasScope(undefined, 'contacts:read'), true);
  assert.equal(hasScope(['*'], 'campaigns:read'), true);
  assert.equal(hasScope(['contacts:read', 'emails:send_on_request'], 'contacts:read'), true);
  assert.equal(hasScope(['contacts:read', 'emails:send_on_request'], 'campaigns:read'), false);
  assert.equal(hasScope([], 'contacts:read'), false);
});

test('requireScope returns 403 when an API key lacks the required scope', async () => {
  const { requireScope } = await import('../src/middleware/require-scope');
  const guard = requireScope('campaigns:read');

  let nextCalled = false;
  let statusCode = 0;
  let body: unknown = null;
  const response = {
    status(code: number) {
      statusCode = code;
      return {
        json(payload: unknown) {
          body = payload;
        },
      };
    },
  } as any;

  guard({ apiKey: { id: '1', tenantId: 't', name: 'k', type: 'production', keyPreview: '...1234', scopes: ['contacts:read'] } } as any, response, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
  assert.deepEqual((body as any).requiredScope, 'campaigns:read');

  guard({ apiKey: { id: '1', tenantId: 't', name: 'k', type: 'production', keyPreview: '...1234', scopes: ['campaigns:read'] } } as any, response, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
});

test('normalizeChannelAddress strips WhatsApp formatting and masks email', async () => {
  const { normalizeChannelAddress, maskEmailAddress, channelVerifyPurpose } = await import('../src/lib/contact-channels');
  assert.equal(normalizeChannelAddress('whatsapp', '+91 98765-43210'), '919876543210');
  assert.equal(normalizeChannelAddress('website', '  Visitor_ABC  '), 'visitor_abc');
  assert.equal(maskEmailAddress('priya@example.com'), 'p***@example.com');
  assert.equal(channelVerifyPurpose('whatsapp', '919876543210'), 'channel_verify:whatsapp:919876543210');
});

test('channelVerifyRefusal caps codes per chat number, per email and per tenant', async () => {
  const { channelVerifyRefusal, CHANNEL_VERIFY_LIMITS } = await import('../src/lib/contact-channels');
  const quiet = { addressLastHour: 0, emailLastMinute: 0, emailLastHour: 0, tenantLastMinute: 0 };

  assert.equal(channelVerifyRefusal(quiet), null);
  assert.equal(channelVerifyRefusal({ ...quiet, addressLastHour: CHANNEL_VERIFY_LIMITS.perAddressPerHour - 1 }), null);

  const byNumber = channelVerifyRefusal({ ...quiet, addressLastHour: CHANNEL_VERIFY_LIMITS.perAddressPerHour });
  assert.equal(byNumber?.status, 429);
  assert.equal(byNumber?.reason, 'address_rate_limited');
  assert.equal(byNumber?.retryAfterSeconds, 3600);

  // Many WhatsApp numbers targeting one inbox are stopped by the per-email caps.
  assert.equal(channelVerifyRefusal({ ...quiet, emailLastMinute: 1 })?.reason, 'email_rate_limited');
  assert.equal(channelVerifyRefusal({ ...quiet, emailLastMinute: 1 })?.retryAfterSeconds, 60);
  assert.equal(channelVerifyRefusal({ ...quiet, emailLastHour: CHANNEL_VERIFY_LIMITS.perEmailPerHour })?.reason, 'email_rate_limited');

  assert.equal(channelVerifyRefusal({ ...quiet, tenantLastMinute: 10 }, 10)?.reason, 'tenant_rate_limited');
  assert.equal(channelVerifyRefusal({ ...quiet, tenantLastMinute: 9 }, 10), null);
});

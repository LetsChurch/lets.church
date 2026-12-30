/**
 * Atomic token bucket for Valkey, shared by every app that charges one: refill
 * from Valkey's clock, spend only when enough tokens remain, and expire idle
 * buckets once they would be full again. KEYS[1] is the bucket; ARGV is
 * capacity, refill tokens per second, and cost. Returns allowed (1 or 0), the
 * remaining tokens as a string, and the whole seconds to wait.
 *
 * It follows the same rules as createMemoryTokenBucketStore in rate-limit.ts:
 * change them together.
 */
export const TOKEN_BUCKET_SCRIPT = `
local time = redis.call('TIME')
local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local values = redis.call('HMGET', KEYS[1], 'tokens', 'updated')
local tokens = tonumber(values[1]) or capacity
local updated = tonumber(values[2]) or now
local elapsed = math.max(0, now - updated)
tokens = tokens + ((elapsed / 1000) * refill)
-- Whole to nine decimals is a whole token plus floating-point noise, not a
-- real shortfall (see snapToWholeTokens in rate-limit.ts).
local whole = math.floor(tokens + 0.5)
if math.floor(tokens * 1e9 + 0.5) == whole * 1e9 then tokens = whole end
tokens = math.min(capacity, tokens)

local allowed = 0
local retry = 0
if tokens >= cost then
  allowed = 1
  -- Clamp after spend/refund: negative cost (refund) must not exceed capacity.
  tokens = math.min(capacity, tokens - cost)
else
  -- Within a microsecond of a whole second is floating-point noise at the
  -- rates we use, not a wait into the next second (see rate-limit.ts).
  retry = math.max(1, math.ceil(((cost - tokens) / refill) - 0.000001))
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated', now)
redis.call('EXPIRE', KEYS[1], math.max(1, math.ceil(capacity / refill)))
return { allowed, tostring(tokens), retry }
`;

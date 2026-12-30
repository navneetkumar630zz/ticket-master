import { intEnv, keys } from '@tm/shared';

// Runs atomically: expire old admissions, optionally join the line, then admit from the front while there is room.
const ENTER = `
local waiting, admitted, sequence = KEYS[1], KEYS[2], KEYS[3]
local user, capacity, ttl, join = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
local now = tonumber(redis.call('TIME')[1])

redis.call('ZREMRANGEBYSCORE', admitted, '-inf', now)
if join == '1' and not redis.call('ZSCORE', admitted, user) and not redis.call('ZSCORE', waiting, user) then
  redis.call('ZADD', waiting, redis.call('INCR', sequence), user)
end

local free = capacity - redis.call('ZCARD', admitted)
if free > 0 then
  local front = redis.call('ZPOPMIN', waiting, free)
  for i = 1, #front, 2 do redis.call('ZADD', admitted, now + ttl, front[i]) end
end
-- Keep keys only as long as they matter, so made-up event ids cannot fill Redis.
redis.call('EXPIRE', admitted, ttl)
if redis.call('ZCARD', waiting) == 0 then
  redis.call('DEL', sequence)
else
  redis.call('EXPIRE', waiting, 86400)
  redis.call('EXPIRE', sequence, 86400)
end

local expires = redis.call('ZSCORE', admitted, user)
if expires then return {'admitted', tonumber(expires) - now} end
local rank = redis.call('ZRANK', waiting, user)
if rank then return {'waiting', rank + 1} end
return {'not_joined', 0}`;

/** First come, first served line per event. At most `capacity` people can be buying at once. */
export function createWaitingRoom(redis) {
  const capacity = intEnv('WAITING_ROOM_CAPACITY', 500);
  const admissionSeconds = intEnv('WAITING_ROOM_ADMISSION_SECONDS', 300);

  return {
    async enter(eventId, userId, { join }) {
      const [status, value] = await redis.eval(
        ENTER, 3, keys.waiting(eventId), keys.admitted(eventId), keys.sequence(eventId),
        userId, capacity, admissionSeconds, join ? 1 : 0,
      );
      if (status === 'admitted') return { status, expiresInSeconds: value };
      if (status === 'waiting') return { status, position: value };
      return { status };
    },
  };
}

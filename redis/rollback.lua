-- Only a new deployment's random namespace is eligible for cleanup.
-- A lost commit response must never cause a committed policy to be removed.
if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then return 0 end
redis.call('DEL', KEYS[3], KEYS[4])
return 1

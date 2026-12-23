-- Atomically bind the verified Box to the deployment. All keys share its hash tag.
-- KEYS: deployment, owner, policy, update lock, staged catalog
-- ARGV: lock, previous owner/plan/box/runtime, new plan/box/runtime/session/owner/team
if redis.call('HEXISTS', KEYS[3], 'server') ~= 1 then return 0 end
if ARGV[1] == '' then
  if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then return 0 end
else
  if redis.call('GET', KEYS[4]) ~= ARGV[1] or
     redis.call('HGET', KEYS[2], 'owner') ~= ARGV[2] or
     redis.call('HGET', KEYS[1], 'plan') ~= ARGV[3] or
     redis.call('HGET', KEYS[1], 'box') ~= ARGV[4] or
     redis.call('HGET', KEYS[1], 'runtime') ~= ARGV[5] then return 0 end
end
redis.call('PERSIST', KEYS[3])
local catalog = redis.call('GET', KEYS[5])
if catalog then
  redis.call('HSET', KEYS[3], 'catalog', catalog)
  redis.call('DEL', KEYS[5])
end
redis.call('HSET', KEYS[1], 'plan', ARGV[6], 'box', ARGV[7], 'runtime', ARGV[8], 'session', ARGV[9])
redis.call('HSET', KEYS[2], 'owner', ARGV[10])
if ARGV[11] ~= '' then
  redis.call('HSET', KEYS[2], 'team', ARGV[11])
else
  redis.call('HDEL', KEYS[2], 'team')
end
return 1

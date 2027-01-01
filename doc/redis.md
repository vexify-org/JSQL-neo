# Redis Protocol Support

> Corresponding version **v6.11.7**.

JSQL-NEO has a complete built-in Redis RESP2 protocol compatibility layer, supporting direct connections from mainstream Redis clients; data is shared with the other protocols (MySQL / PostgreSQL / MongoDB) within the same engine instance.

---

## Supported clients

| Client | Type | Status |
|---|---|---|
| `ioredis` | Node.js driver | ✅ full support |
| `node-redis` (v4) | Node.js driver | ✅ full support |
| `redis-cli` | CLI | ✅ full support |
| `redis-benchmark` | benchmarking tool | ✅ full support |
| RedisInsight / Another Redis Desktop Manager | GUI tool | ✅ full support |

> JSQL-NEO's Redis compatibility is based on RESP2; all standard Redis clients can connect directly without any modification.

**Quick example:**

```js
const Redis = require('ioredis');
const redis = new Redis({ host: '127.0.0.1', port: 6379 });

await redis.set('k', 'v');
await redis.hset('h', 'field', 'value');
await redis.zadd('rank', 100, 'alice', 90, 'bob');
const top = await redis.zrevrange('rank', 0, 1, 'WITHSCORES');
console.log(top);
// [ 'alice', '100', 'bob', '90' ]

await redis.quit();
```

---

## Supported data types

| Type | Internal implementation | Supported commands |
|---|---|---|
| **String** | internal string | `SET GET MSET MGET SETNX INCR DECR INCRBY DECRBY APPEND STRLEN` |
| **Hash** | field-value map | `HSET HGET HGETALL HKEYS HVALS HLEN HEXISTS HDEL` |
| **List** | ordered array | `LPUSH RPUSH LPOP RPOP LRANGE LLEN LREM LINDEX` |
| **Set** | unordered deduplicated set | `SADD SREM SMEMBERS SISMEMBER SCARD` |
| **Sorted Set** | sorted by score | `ZADD ZRANGE ZREVRANGE ZSCORE ZCARD ZREM ZINCRBY` |

All data types share a single key namespace — running `SET a 1` followed by `LPUSH a x` returns a `WRONGTYPE` error (consistent with standard Redis behavior).

---

## Command reference

### General commands

`PING [msg]`, `SELECT idx`, `AUTH user pass`, `ECHO msg`, `QUIT`, `INFO [section]` (an unknown section returns an empty bulk; the keyspace `expires` stat counts keys with a TTL), `KEYS pattern`, `DBSIZE`, `FLUSHDB`/`FLUSHALL`, `TYPE key`, `EXPIRE key sec` (validates that seconds is a strict positive integer first: an invalid number of seconds reports `ERR value is not an integer or out of range` even when the key does not exist), `TTL key`, `PERSIST key`.

### String

```bash
SET key value [EX seconds] [PX milliseconds] [NX] [XX]
GET key
MSET k1 v1 [k2 v2 ...]
MGET k1 [k2 ...]
SETNX key value
INCR / INCRBY key [n]
DECR / DECRBY key [n]
APPEND key value
STRLEN key
```

### Hash

```bash
HSET key field value [field value ...]
HGET key field
HGETALL key          # returns a flat array [field, value, ...]
HKEYS key
HVALS key
HLEN key
HEXISTS key field
HDEL key field [field ...]
```

### List

```bash
LPUSH key value [value ...]
RPUSH key value [value ...]
LPOP key
RPOP key
LRANGE key start stop      # supports negative indices, e.g. LRANGE key 0 -1
LLEN key
LINDEX key index
LREM key count value
```

### Set

```bash
SADD key member [member ...]
SREM key member [member ...]
SMEMBERS key
SISMEMBER key member
SCARD key
```

### Sorted Set

```bash
ZADD key score member [score member ...]
ZRANGE key start stop [WITHSCORES]     # ascending
ZREVRANGE key start stop [WITHSCORES]  # descending
ZSCORE key member
ZCARD key
ZREM key member [member ...]
ZINCRBY key increment member
```

**Example — leaderboard:**

```bash
redis-cli -p 6379 ZADD leaderboard 100 alice 90 bob 110 carol
redis-cli -p 6379 ZREVRANGE leaderboard 0 2 WITHSCORES
# 1) "carol" 2) "110" 3) "alice" 4) "100" 5) "bob" 6) "90"
```

---

## TTL and persistence

- Both `SET ... EX/PX` and `EXPIRE` are supported; expired keys use lazy deletion (cleaned up on access)
- The inline (telnet/nc) text protocol supports backslash escaping consistently with `redis-cli`: `SET k a\ b` writes `a b`, and `\"` and `\\` behave the same way
- Client/GUI compatibility commands: `CONFIG GET` (placeholder settings such as maxmemory/timeout/databases/save), `COMMAND` / `COMMAND COUNT` / `COMMAND DOCS`, `ROLE` (returns a placeholder `master`); `HELLO`/`CLIENT SETINFO` are provided by #804
- `TTL key` returns the remaining seconds; `-1` = no expiration, `-2` = key does not exist
- The Redis namespace is persisted together with engine snapshots (saved on `stop()`, fully restored after restart)
- Multi-argument commands (`MSET`, `ZADD`, etc.) commit atomically

---

## FAQ

**Q: `redis-cli` reports a `NOAUTH` error?**

A: The server does **not** require authentication by default (the `password` option is null, so clients can connect directly without sending `AUTH`); when authentication is needed, configure it in `createRedisServer({ password })`, in which case unauthenticated connections receive `NOAUTH` for all commands except `AUTH` / `QUIT`. There is no `--no-auth` startup option.

**Q: Are Redis Cluster or Sentinel supported?**

A: No. JSQL-NEO is a single-instance database, and all standard commands are fully compatible. If you need distribution, implement sharding at the layer above yourself.

**Q: Is pub/sub (`SUBSCRIBE`) supported?**

A: No; `SUBSCRIBE` returns an explicit error message. Regular read/write commands all work normally.

**Q: Is Redis data isolated from MySQL/PostgreSQL/MongoDB data?**

A: Redis keys (such as `app:users:count`) and SQL tables (`CREATE TABLE users`) use separate namespaces and will not overwrite each other, but both are stored in the same data file.

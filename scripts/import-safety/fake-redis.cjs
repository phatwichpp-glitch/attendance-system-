// Stand-in for @/lib/redis that counts every getRedis() call, so the test can
// prove the import path never touches Redis (returns null = "no Redis").
const s = (globalThis.__fakeRedis ??= { calls: 0 });
module.exports = { getRedis: () => { s.calls++; return null; } };

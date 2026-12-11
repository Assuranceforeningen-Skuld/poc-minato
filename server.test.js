const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("./server");

function fakeDatabase() {
  const rows = [];
  let id = 0;
  return async (parts, ...values) => {
    const query = parts.join("?");
    if (query.startsWith("INSERT INTO quotes")) {
      rows.unshift({ id: String(++id), owner: values[0], body: values[1] });
      return [];
    }
    if (query.startsWith("SELECT id, body FROM quotes")) {
      return rows.filter(row => row.owner === values[0] && (values.length < 2 || BigInt(row.id) < BigInt(values[1]))).slice(0, 101);
    }
    throw new Error("Unexpected query");
  };
}

async function serve(sql, run) {
  const server = createServer(sql).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

test("quote create/list is account-scoped and survives server recreation", async () => {
  const sql = fakeDatabase();
  const post = (url, owner, quote) => fetch(`${url}/api/quotes`, {
    method: "POST",
    headers: { "x-auth-oid": owner, "Content-Type": "application/json" },
    body: JSON.stringify({ quote })
  });
  await serve(sql, async url => {
    assert.equal((await post(url, "user-1", " First quote ")).status, 201);
    assert.equal((await post(url, "user-2", "Private quote")).status, 201);
    assert.equal((await post(url, "user-1", "Second quote")).status, 201);
  });
  await serve(sql, async url => {
    const result = await fetch(`${url}/api/quotes`, { headers: { "x-auth-oid": "user-1" } });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { quotes: ["Second quote", "First quote"], nextBefore: null });
    assert.equal((await fetch(`${url}/api/quotes`)).status, 401);
  });
});

test("invalid inputs do not reach the database", async () => {
  const sql = fakeDatabase();
  await serve(sql, async url => {
    const send = (body, contentType = "application/json") => fetch(`${url}/api/quotes`, {
      method: "POST",
      headers: { "x-auth-subject": "user", "Content-Type": contentType }, body
    });
    assert.equal((await send("{broken")).status, 400);
    assert.equal((await send(JSON.stringify({ quote: " ".repeat(4) }))).status, 400);
    assert.equal((await send(JSON.stringify({ quote: "a".repeat(501) }))).status, 400);
    assert.equal((await send(JSON.stringify({ quote: "ok" }), "text/plain")).status, 415);
    assert.equal((await send(JSON.stringify({ quote: "ok" })).then(r => r.status)), 201);
    const result = await fetch(`${url}/api/quotes`, { headers: { "x-auth-subject": "user" } });
    assert.deepEqual(await result.json(), { quotes: ["ok"], nextBefore: null });
  });
});

test("paginated quotes expose older rows without crossing accounts or repeating new inserts", async () => {
  const sql = fakeDatabase();
  await serve(sql, async url => {
    const save = (owner, quote) => fetch(`${url}/api/quotes`, {
      method: "POST", headers: { "x-auth-oid": owner, "Content-Type": "application/json" },
      body: JSON.stringify({ quote })
    });
    for (let i = 0; i < 205; i++) assert.equal((await save("alice", `quote-${i}`)).status, 201);
    await save("bob", "bob-private");
    const list = before => fetch(`${url}/api/quotes${before ? `?before=${before}` : ""}`, { headers: { "x-auth-oid": "alice" } }).then(r => r.json());
    const first = await list();
    assert.equal(first.quotes.length, 100);
    assert.equal(first.quotes[0], "quote-204");
    await save("alice", "newest-after-first-page");
    const second = await list(first.nextBefore);
    const third = await list(second.nextBefore);
    assert.equal(second.quotes.length, 100);
    assert.equal(third.quotes.length, 5);
    assert.equal(third.nextBefore, null);
    assert.deepEqual([...first.quotes, ...second.quotes, ...third.quotes], Array.from({ length: 205 }, (_, i) => `quote-${204 - i}`));
    for (const cursor of ["0", "-1", "abc", "1.5", "9223372036854775808", "1&before=2"]) {
      const result = await fetch(`${url}/api/quotes?before=${cursor}`, { headers: { "x-auth-oid": "alice" } });
      assert.equal(result.status, 400, cursor);
    }
  });
});

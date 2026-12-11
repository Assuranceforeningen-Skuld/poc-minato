const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const net = require("node:net");
const { createServer } = require("./server");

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

const auth = { "x-auth-oid": "owner-1" };
const json = { ...auth, "Content-Type": "application/json" };

test("malformed HTTP request targets return 400 without killing the server", async () => {
  let queries = 0;
  const sql = async () => { queries++; return []; };
  await serve(sql, async url => {
    const port = new URL(url).port;
    // fetch normalizes targets; send a raw HTTP request to exercise the server's URL parser.
    const socket = net.connect(Number(port), "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET http://[ HTTP/1.1\r\nHost: app.invalid\r\nConnection: close\r\n\r\n");
    let response = "";
    for await (const chunk of socket) response += chunk.toString();
    assert.match(response, /^HTTP\/1\.1 400 /);
    assert.equal(queries, 0);

    const healthy = await fetch(`${url}/api/quotes`, { headers: auth });
    assert.equal(healthy.status, 200);
    assert.equal(queries, 1);
  });
});

test("quote API rejects unauthenticated requests and unsupported methods before querying", async () => {
  let queries = 0;
  const sql = async () => { queries++; return []; };
  await serve(sql, async url => {
    for (const [method, headers] of [["GET", {}], ["POST", { "Content-Type": "application/json" }]]) {
      const response = await fetch(`${url}/api/quotes`, {
        method, headers, ...(method === "POST" && { body: JSON.stringify({ quote: "secret" }) })
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Sign in required." });
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    const unsupported = await fetch(`${url}/api/quotes`, { method: "DELETE", headers: auth });
    assert.equal(unsupported.status, 405);
    assert.equal(unsupported.headers.get("allow"), "GET, POST");
    assert.equal(queries, 0);
  });
});

test("quote API trims values, accepts length boundary, and isolates the preferred owner header", async () => {
  const rows = [];
  const sql = async (parts, ...values) => {
    if (parts.join("?").startsWith("INSERT INTO quotes")) {
      rows.unshift({ owner: values[0], body: values[1] });
      return [];
    }
    return rows.filter(row => row.owner === values[0]).map(row => ({ body: row.body }));
  };
  await serve(sql, async url => {
    const response = await fetch(`${url}/api/quotes`, {
      method: "POST", headers: { ...json, "x-auth-subject": "other-owner" },
      body: JSON.stringify({ quote: `  ${"é".repeat(500)}  ` })
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { quote: "é".repeat(500) });
    assert.deepEqual(await (await fetch(`${url}/api/quotes`, { headers: auth })).json(), { quotes: ["é".repeat(500)], nextBefore: null });
    assert.deepEqual(await (await fetch(`${url}/api/quotes`, { headers: { "x-auth-subject": "other-owner" } })).json(), { quotes: [], nextBefore: null });
  });
});

test("invalid data and oversized UTF-8 payload never reach the database", async () => {
  let queries = 0;
  const sql = async () => { queries++; return []; };
  await serve(sql, async url => {
    for (const body of ["null", "[]", JSON.stringify({ quote: 42 }), JSON.stringify({ quote: " \t\n " })]) {
      const response = await fetch(`${url}/api/quotes`, { method: "POST", headers: json, body });
      assert.equal(response.status, 400, body);
    }
    const oversized = await fetch(`${url}/api/quotes`, {
      method: "POST", headers: json,
      body: JSON.stringify({ quote: "é".repeat(1020) })
    });
    assert.equal(oversized.status, 413);
    assert.equal(queries, 0);
  });
});

test("database failures return a generic unavailable response without leaking details", async () => {
  const sql = async () => { throw new Error("password=private host=internal.example"); };
  await serve(sql, async url => {
    for (const options of [{ headers: auth }, { method: "POST", headers: json, body: JSON.stringify({ quote: "hello" }) }]) {
      const response = await fetch(`${url}/api/quotes`, options);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "Quotes are temporarily unavailable. Please try again." });
    }
  });
});

test("cursor boundaries and duplicate cursors are checked before querying", async () => {
  const calls = [];
  const sql = async (parts, ...values) => {
    calls.push({ query: parts.join("?"), values });
    return [];
  };
  await serve(sql, async url => {
    for (const cursor of ["", "00", "01", "+1", " 1", "1 ", "1e2", "9223372036854775808", "1&before=2"]) {
      const encoded = cursor === "1&before=2" ? cursor : encodeURIComponent(cursor);
      const response = await fetch(`${url}/api/quotes?before=${encoded}`, { headers: auth });
      assert.equal(response.status, 400, cursor);
    }
    assert.equal(calls.length, 0);
    for (const cursor of ["1", "9223372036854775807"]) {
      const response = await fetch(`${url}/api/quotes?before=${cursor}`, { headers: auth });
      assert.equal(response.status, 200, cursor);
      assert.equal(calls.at(-1).values[0], "owner-1");
      assert.equal(calls.at(-1).values[1], cursor);
      assert.match(calls.at(-1).query, /owner_id = \? AND id < \? ORDER BY id DESC LIMIT 101/);
    }
  });
});

test("exactly 100 quotes end pagination; a 101st row exposes a cursor tied to its owner", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: String(100 - i), owner: "alice", body: `alice-${100 - i}` }));
  const sql = async (parts, ...values) => rows.filter(row => row.owner === values[0] && (values.length < 2 || BigInt(row.id) < BigInt(values[1]))).slice(0, 101);
  await serve(sql, async url => {
    const list = (owner, before) => fetch(`${url}/api/quotes${before ? `?before=${before}` : ""}`, { headers: { "x-auth-oid": owner } }).then(r => r.json());
    assert.equal((await list("alice")).nextBefore, null);
    rows.push({ id: "102", owner: "bob", body: "bob-private" });
    assert.equal((await list("alice")).nextBefore, null, "another owner's row cannot force an extra page");
    rows.splice(0, 0, { id: "101", owner: "alice", body: "alice-101" });
    const first = await list("alice");
    assert.equal(first.quotes.length, 100);
    assert.equal(first.nextBefore, "2");
    assert.deepEqual(await list("bob"), { quotes: ["bob-private"], nextBefore: null });
    assert.deepEqual(await list("bob", first.nextBefore), { quotes: [], nextBefore: null });
    assert.deepEqual(await list("alice", first.nextBefore), { quotes: ["alice-1"], nextBefore: null });
  });
});

test("home page retains existing third quote and serves the quote form", async () => {
  await serve(async () => [], async url => {
    const home = await fetch(url);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /I will take the Ring, though I do not know the way/);
    assert.match(html, /<form id="quote-form">/);
    assert.match(html, /<section id="saved-quotes"/);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });
});

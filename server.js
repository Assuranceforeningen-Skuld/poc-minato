const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "public");
const types = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml" };

function sendJson(res, code, value) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > 2048) {
      const error = new Error("Request too large");
      error.status = 413;
      throw error;
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("Invalid JSON");
    error.status = 400;
    throw error;
  }
}

function createServer(sql) {
  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://app.invalid");
    } catch {
      return sendJson(res, 400, { error: "Invalid request target." });
    }
    const pathname = url.pathname;
    if (pathname === "/api/quotes") {
      if (req.method !== "GET" && req.method !== "POST") {
        res.writeHead(405, { Allow: "GET, POST" });
        return res.end();
      }
      // These headers are stripped and re-stamped by Minato's SSO gateway.
      const owner = req.headers["x-auth-oid"] || req.headers["x-auth-subject"];
      if (typeof owner !== "string" || !owner) return sendJson(res, 401, { error: "Sign in required." });

      try {
        if (req.method === "GET") {
          const cursors = url.searchParams.getAll("before");
          if (cursors.length > 1 || (cursors.length && (!/^[1-9][0-9]{0,18}$/.test(cursors[0]) || BigInt(cursors[0]) > 9223372036854775807n))) {
            return sendJson(res, 400, { error: "Invalid quote cursor." });
          }
          const before = cursors[0];
          const rows = before
            ? await sql`SELECT id, body FROM quotes WHERE owner_id = ${owner} AND id < ${before} ORDER BY id DESC LIMIT 101`
            : await sql`SELECT id, body FROM quotes WHERE owner_id = ${owner} ORDER BY id DESC LIMIT 101`;
          const page = rows.slice(0, 100);
          return sendJson(res, 200, {
            quotes: page.map(row => row.body),
            nextBefore: rows.length > 100 ? String(page[page.length - 1].id) : null
          });
        }
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
          return sendJson(res, 415, { error: "Expected JSON." });
        }
        const data = await readJson(req);
        const quote = typeof data?.quote === "string" ? data.quote.trim() : "";
        if (!quote || quote.length > 500) return sendJson(res, 400, { error: "Quote must be 1–500 characters." });
        await sql`INSERT INTO quotes (owner_id, body) VALUES (${owner}, ${quote})`;
        return sendJson(res, 201, { quote });
      } catch (error) {
        if (error.status) return sendJson(res, error.status, { error: error.message });
        // Never log DB driver errors: they can include connection details or query values.
        return sendJson(res, 503, { error: "Quotes are temporarily unavailable. Please try again." });
      }
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end();
    }
    const name = pathname === "/" ? "index.html" : path.basename(pathname);
    if (name !== "index.html" && name !== "ring.svg") {
      res.writeHead(404);
      return res.end("Not found");
    }
    fs.readFile(path.join(root, name), (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end("Not found");
      }
      res.writeHead(200, { "Content-Type": types[path.extname(name)], "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  });
}

async function start() {
  if (!process.env.DATABASE_URL) throw new Error("Managed database is not configured");
  const postgres = require("postgres");
  const url = new URL(process.env.DATABASE_URL);
  const caFile = url.searchParams.get("sslrootcert") || process.env.PGSSLROOTCERT;
  if (!caFile) throw new Error("Managed database CA is not configured");
  url.searchParams.delete("sslrootcert");
  url.searchParams.delete("sslmode");
  const sql = postgres(url.toString(), {
    ssl: { ca: fs.readFileSync(caFile), rejectUnauthorized: true },
    max: 2,
    connect_timeout: 5,
    idle_timeout: 10,
    max_lifetime: 60,
    keep_alive: 30,
    onnotice: () => {},
    connection: { options: "-c statement_timeout=5000" }
  });
  try {
    // Idempotent schema migration; run before accepting any requests.
    await sql`CREATE TABLE IF NOT EXISTS quotes (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      owner_id text NOT NULL,
      body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
      created_at timestamptz NOT NULL DEFAULT now()
    )`;
    await sql`CREATE INDEX IF NOT EXISTS quotes_owner_id_idx ON quotes (owner_id, id DESC)`;
    const server = createServer(sql).listen(process.env.PORT || 8080);
    process.on("SIGTERM", () => server.close(() => sql.end({ timeout: 5 })));
  } catch {
    await sql.end({ timeout: 5 });
    throw new Error("Database initialization failed");
  }
}

if (require.main === module) {
  start().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createServer };

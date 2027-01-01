import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";

const MAX_PAGE_SIZE = 200;
const MAX_VERIFY_IDS = 100;
const MAX_LATEST_POST_IDS = 50;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_POSTGRES_BIGINT = 9223372036854775807n;

function isPostgresBigintId(value, allowZero = false) {
  if (typeof value !== "string") return false;
  if (!(allowZero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/).test(value)) return false;

  try {
    return BigInt(value) <= MAX_POSTGRES_BIGINT;
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function hasValidInternalToken(req, expectedToken) {
  const suppliedToken = req.headers["x-ai-search-token"];

  if (typeof suppliedToken !== "string") return false;

  const suppliedBytes = Buffer.from(suppliedToken, "utf8");
  const expectedBytes = Buffer.from(expectedToken, "utf8");

  if (suppliedBytes.length !== expectedBytes.length) return false;

  return timingSafeEqual(suppliedBytes, expectedBytes);
}

function getBearerToken(req) {
  const authorization = req.headers.authorization;

  if (typeof authorization !== "string") return null;

  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;

    if (totalBytes > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large");
      error.statusCode = 413;
      throw error;
    }

    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Invalid JSON body");
    error.statusCode = 400;
    throw error;
  }
}

function mapPost(row) {
  return {
    id: String(row.id),
    title: row.title,
    category: row.category,
    description: row.description,
    imageUrl: row.imageUrl,
    location: row.location,
    isDeleted: row.isDeleted,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function startAiSearchInternalApi({
  pool,
  port = 4005,
  host = "0.0.0.0",
} = {}) {
  if (!pool) throw new Error("Posts database pool is required");

  const internalToken = process.env.AI_SEARCH_INTERNAL_TOKEN;

  if (!internalToken) {
    console.warn(
      "AI Search internal API is disabled: AI_SEARCH_INTERNAL_TOKEN is not configured"
    );
    return null;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

      if (!hasValidInternalToken(req, internalToken)) {
        return sendJson(res, 401, { error: "Unauthorized" });
      }

      if (
        req.method === "GET" &&
        url.pathname === "/internal/ai-search/posts"
      ) {
        const cursor = url.searchParams.get("cursor") ?? "0";
        const requestedLimit = url.searchParams.get("limit") ?? "100";

        if (
          !isPostgresBigintId(cursor, true) ||
          !/^[1-9]\d*$/.test(requestedLimit)
        ) {
          return sendJson(res, 400, { error: "Invalid cursor or limit" });
        }

        const limit = Number(requestedLimit);

        if (!Number.isSafeInteger(limit) || limit > MAX_PAGE_SIZE) {
          return sendJson(res, 400, {
            error: `Limit must be between 1 and ${MAX_PAGE_SIZE}`,
          });
        }

        const result = await pool.query(
          `SELECT
             id::text AS id,
             title,
             category,
             description,
             image_url AS "imageUrl",
             location,
             is_deleted AS "isDeleted",
             created_at AS "createdAt",
             updated_at AS "updatedAt"
           FROM posts
           WHERE id > $1::bigint
           ORDER BY id ASC
           LIMIT $2`,
          [cursor, limit + 1]
        );

        const hasMore = result.rows.length > limit;
        const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
        const posts = rows.map(mapPost);
        const nextCursor = hasMore ? posts.at(-1).id : null;

        return sendJson(res, 200, {
          posts,
          nextCursor,
          hasMore,
        });
      }

      if (
        req.method === "GET" &&
        url.pathname === "/internal/ai-search/posts/latest"
      ) {
        const result = await pool.query(
          `SELECT id::text AS id
           FROM posts
           WHERE is_deleted IS FALSE
           ORDER BY created_at DESC, id DESC
           LIMIT $1`,
          [MAX_LATEST_POST_IDS]
        );

        if (
          !Array.isArray(result.rows) ||
          result.rows.length > MAX_LATEST_POST_IDS ||
          !result.rows.every((row) => isPostgresBigintId(String(row.id)))
        ) {
          throw new Error("Posts database returned invalid latest post IDs");
        }

        return sendJson(res, 200, {
          postIds: result.rows.map((row) => String(row.id)),
        });
      }

      if (
        req.method === "POST" &&
        url.pathname === "/internal/ai-search/posts/verify"
      ) {
        const bearerToken = getBearerToken(req);

        if (!bearerToken || !process.env.JWT_SECRET) {
          return sendJson(res, 401, { error: "Unauthorized" });
        }

        let requester;

        try {
          requester = jwt.verify(bearerToken, process.env.JWT_SECRET);
        } catch {
          return sendJson(res, 401, { error: "Unauthorized" });
        }

        if (
          !requester ||
          typeof requester !== "object" ||
          !isPostgresBigintId(requester.id)
        ) {
          return sendJson(res, 401, { error: "Unauthorized" });
        }

        const body = await readJsonBody(req);

        if (
          !body ||
          !Array.isArray(body.postIds) ||
          body.postIds.length === 0 ||
          body.postIds.length > MAX_VERIFY_IDS ||
          body.postIds.some(
            (id) =>
              !(typeof id === "string" || typeof id === "number") ||
              !isPostgresBigintId(String(id))
          )
        ) {
          return sendJson(res, 400, {
            error: `postIds must contain 1 to ${MAX_VERIFY_IDS} valid positive IDs`,
          });
        }

        const postIds = [...new Set(body.postIds.map(String))];

        const result = await pool.query(
          `SELECT
             id::text AS id,
             title,
             category,
             description,
             image_url AS "imageUrl",
             location,
             is_deleted AS "isDeleted",
             created_at AS "createdAt",
             updated_at AS "updatedAt"
           FROM posts
           WHERE id = ANY($1::bigint[])
             AND is_deleted IS FALSE
           ORDER BY id ASC`,
          [postIds]
        );

        return sendJson(res, 200, {
          posts: result.rows.map(mapPost),
        });
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (error.statusCode) {
        return sendJson(res, error.statusCode, { error: error.message });
      }

      console.error("AI Search internal API request failed:", error.message);
      return sendJson(res, 500, { error: "Internal server error" });
    }
  });

  server.listen(port, host, () => {
    console.log(`AI Search internal API listening on ${host}:${server.address().port}`);
  });

  return server;
}

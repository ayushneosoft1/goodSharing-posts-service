import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

import { startAiSearchInternalApi } from "../services/aiSearchInternalApi.js";

const INTERNAL_TOKEN = "test-ai-search-internal-token";
const JWT_SECRET = "test-posts-jwt-secret";

async function withApi(pool, run, internalToken = INTERNAL_TOKEN) {
  const originalToken = process.env.AI_SEARCH_INTERNAL_TOKEN;
  const originalJwtSecret = process.env.JWT_SECRET;

  process.env.AI_SEARCH_INTERNAL_TOKEN = internalToken;
  process.env.JWT_SECRET = JWT_SECRET;

  const server = startAiSearchInternalApi({
    pool,
    port: 0,
    host: "127.0.0.1",
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });

    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    await run(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));

    if (originalToken === undefined) {
      delete process.env.AI_SEARCH_INTERNAL_TOKEN;
    } else {
      process.env.AI_SEARCH_INTERNAL_TOKEN = originalToken;
    }

    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
  }
}

function headers(extra = {}) {
  return {
    "x-ai-search-token": INTERNAL_TOKEN,
    ...extra,
  };
}

test("requires the dedicated internal token", async () => {
  await withApi(
    { query: async () => ({ rows: [] }) },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts`,
      );

      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        error: "Unauthorized",
      });
    },
  );
});

test("returns a bounded ID-ordered sync page and next cursor", async () => {
  let queryCall;

  await withApi(
    {
      query: async (...args) => {
        queryCall = args;

        return {
          rows: [
            {
              id: "9007199254740993",
              title: "Book",
              category: "BOOK",
              description: "A book",
              imageUrl: null,
              location: null,
              isDeleted: false,
              createdAt: null,
              updatedAt: null,
            },
            {
              id: "9007199254740994",
              title: "Cloth",
              category: "CLOTH",
              description: "A cloth",
              imageUrl: null,
              location: null,
              isDeleted: false,
              createdAt: null,
              updatedAt: null,
            },
          ],
        };
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts?cursor=9007199254740992&limit=1`,
        { headers: headers() },
      );

      assert.equal(response.status, 200);

      const body = await response.json();

      assert.equal(body.posts.length, 1);
      assert.equal(body.posts[0].id, "9007199254740993");
      assert.equal(body.nextCursor, "9007199254740993");
      assert.equal(body.hasMore, true);

      assert.match(queryCall[0], /WHERE id > \$1::bigint/);
      assert.match(queryCall[0], /ORDER BY id ASC/);
      assert.deepEqual(queryCall[1], ["9007199254740992", 2]);
    },
  );
});

test("rejects invalid sync cursors and excessive page limits", async () => {
  await withApi(
    { query: async () => ({ rows: [] }) },
    async (baseUrl) => {
      const invalidCursor = await fetch(
        `${baseUrl}/internal/ai-search/posts?cursor=-1`,
        { headers: headers() },
      );

      assert.equal(invalidCursor.status, 400);

      const excessiveLimit = await fetch(
        `${baseUrl}/internal/ai-search/posts?limit=201`,
        { headers: headers() },
      );

      assert.equal(excessiveLimit.status, 400);
    },
  );
});

test("requires a valid requester JWT for authoritative verification", async () => {
  await withApi(
    { query: async () => ({ rows: [] }) },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/verify`,
        {
          method: "POST",
          headers: headers({
            "content-type": "application/json",
          }),
          body: JSON.stringify({ postIds: ["501"] }),
        },
      );

      assert.equal(response.status, 401);
    },
  );
});

test("rejects JWTs without a valid positive string requester ID", async () => {
  let queryCount = 0;

  await withApi(
    {
      query: async () => {
        queryCount += 1;
        return { rows: [] };
      },
    },
    async (baseUrl) => {
      const invalidPayloads = [
        {},
        { id: 162 },
        { id: "0" },
        { id: "abc" },
        { id: "9223372036854775808" },
      ];

      for (const payload of invalidPayloads) {
        const token = jwt.sign(payload, JWT_SECRET);

        const response = await fetch(
          `${baseUrl}/internal/ai-search/posts/verify`,
          {
            method: "POST",
            headers: headers({
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            }),
            body: JSON.stringify({ postIds: ["501"] }),
          },
        );

        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), {
          error: "Unauthorized",
        });
      }

      assert.equal(queryCount, 0);
    },
  );
});

test("verifies candidate IDs using a fresh database query", async () => {
  let queryCall;

  await withApi(
    {
      query: async (...args) => {
        queryCall = args;

        return {
          rows: [
            {
              id: "501",
              title: "Current book title",
              category: "BOOK",
              description: "Current description",
              imageUrl: null,
              location: null,
              isDeleted: false,
              createdAt: null,
              updatedAt: null,
            },
          ],
        };
      },
    },
    async (baseUrl) => {
      const token = jwt.sign({ id: "162" }, JWT_SECRET);

      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/verify`,
        {
          method: "POST",
          headers: headers({
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          }),
          body: JSON.stringify({ postIds: ["501", "502", "501"] }),
        },
      );

      assert.equal(response.status, 200);

      const body = await response.json();

      assert.equal(body.posts.length, 1);
      assert.equal(body.posts[0].title, "Current book title");
      assert.match(queryCall[0], /is_deleted IS FALSE/);
      assert.deepEqual(queryCall[1], [["501", "502"]]);
    },
  );
});

test("rejects malformed and oversized candidate ID lists", async () => {
  await withApi(
    { query: async () => ({ rows: [] }) },
    async (baseUrl) => {
      const token = jwt.sign({ id: "162" }, JWT_SECRET);

      for (const postIds of [[], ["0"], ["1;DROP TABLE posts"], Array.from(
        { length: 101 },
        (_, index) => String(index + 1),
      )]) {
        const response = await fetch(
          `${baseUrl}/internal/ai-search/posts/verify`,
          {
            method: "POST",
            headers: headers({
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            }),
            body: JSON.stringify({ postIds }),
          },
        );

        assert.equal(response.status, 400);
      }
    },
  );
});


test("accepts PostgreSQL BIGINT maximum cursor and rejects overflow", async () => {
  let queryCall;

  await withApi(
    {
      query: async (...args) => {
        queryCall = args;
        return { rows: [] };
      },
    },
    async (baseUrl) => {
      const maximum = "9223372036854775807";
      const valid = await fetch(
        `${baseUrl}/internal/ai-search/posts?cursor=${maximum}`,
        { headers: headers() },
      );

      assert.equal(valid.status, 200);
      assert.deepEqual(queryCall[1], [maximum, 101]);

      const overflow = await fetch(
        `${baseUrl}/internal/ai-search/posts?cursor=9223372036854775808`,
        { headers: headers() },
      );

      assert.equal(overflow.status, 400);
    },
  );
});

test("accepts PostgreSQL BIGINT maximum candidate ID", async () => {
  let queryCall;

  await withApi(
    {
      query: async (...args) => {
        queryCall = args;
        return { rows: [] };
      },
    },
    async (baseUrl) => {
      const token = jwt.sign({ id: "162" }, JWT_SECRET);
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/verify`,
        {
          method: "POST",
          headers: headers({
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            postIds: ["9223372036854775807"],
          }),
        },
      );

      assert.equal(response.status, 200);
      assert.deepEqual(queryCall[1], [["9223372036854775807"]]);
    },
  );
});

test("rejects unequal UTF-8 token byte lengths without server error", async () => {
  await withApi(
    { query: async () => ({ rows: [] }) },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts`,
        {
          headers: { "x-ai-search-token": "a" },
        },
      );

      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        error: "Unauthorized",
      });
    },
    "é",
  );
});


test("returns at most 50 latest active post IDs in deterministic order", async () => {
  let queryCall;

  await withApi(
    {
      query: async (...args) => {
        queryCall = args;
        return {
          rows: [
            { id: "9007199254740994" },
            { id: "9007199254740993" },
            { id: "501" },
          ],
        };
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/latest`,
        { headers: headers() },
      );

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        postIds: ["9007199254740994", "9007199254740993", "501"],
      });

      assert.match(queryCall[0], /WHERE is_deleted IS FALSE/);
      assert.match(queryCall[0], /ORDER BY created_at DESC, id DESC/);
      assert.match(queryCall[0], /LIMIT \$1/);
      assert.deepEqual(queryCall[1], [50]);
    },
  );
});

test("latest active post IDs endpoint requires the internal token", async () => {
  let queryCount = 0;

  await withApi(
    {
      query: async () => {
        queryCount += 1;
        return { rows: [] };
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/latest`,
      );

      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        error: "Unauthorized",
      });
      assert.equal(queryCount, 0);
    },
  );
});

test("latest active post IDs endpoint rejects more than 50 database rows", async () => {
  await withApi(
    {
      query: async () => ({
        rows: Array.from({ length: 51 }, (_, index) => ({
          id: String(index + 1),
        })),
      }),
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/latest`,
        { headers: headers() },
      );

      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        error: "Internal server error",
      });
    },
  );
});

test("rejects an incorrect internal token with the expected byte length", async () => {
  let queryCount = 0;

  await withApi(
    {
      query: async () => {
        queryCount += 1;
        return { rows: [] };
      },
    },
    async (baseUrl) => {
      const incorrectToken = "xxxx-ai-search-internal-token";
      assert.equal(
        Buffer.byteLength(incorrectToken),
        Buffer.byteLength(INTERNAL_TOKEN),
      );

      const response = await fetch(
        `${baseUrl}/internal/ai-search/posts/latest`,
        {
          headers: { "x-ai-search-token": incorrectToken },
        },
      );

      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        error: "Unauthorized",
      });
      assert.equal(queryCount, 0);
    },
  );
});

test("returns a safe 500 response when the posts database query fails", async () => {
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    await withApi(
      {
        query: async () => {
          throw new Error("sensitive database connection details");
        },
      },
      async (baseUrl) => {
        const response = await fetch(
          `${baseUrl}/internal/ai-search/posts/latest`,
          { headers: headers() },
        );

        assert.equal(response.status, 500);

        const body = await response.json();
        assert.deepEqual(body, {
          error: "Internal server error",
        });
        assert.equal(
          JSON.stringify(body).includes("sensitive database connection details"),
          false,
        );
      },
    );
  } finally {
    console.error = originalConsoleError;
  }
});

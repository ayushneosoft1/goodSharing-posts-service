import { ApolloServer } from "@apollo/server";
import { startStandaloneServer } from "@apollo/server/standalone";
import { buildSubgraphSchema } from "@apollo/subgraph";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";

import { typeDefs } from "./schema.js";
import { resolvers } from "./resolvers.js";
import { pool, runStartupMigrations } from "./db.js";
import { startOutboxPublisher } from "./services/outboxPublisher.js";
import { startAiSearchInternalApi } from "./services/aiSearchInternalApi.js";

dotenv.config();


const server = new ApolloServer({
  schema: buildSubgraphSchema([{ typeDefs, resolvers }]),
});

async function startServer() {
  try {
    // Run DB migrations
    await runStartupMigrations();

    // Start Apollo Server
    await startStandaloneServer(server, {
      listen: {
        port: 4002,
        host: "0.0.0.0",
      },

      context: async ({ req }) => {

        // ----------------------------
        // Case 1: Request comes from Gateway
        // ----------------------------
        const xUser = req.headers["x-user"];

        if (xUser) {
          try {
            const user = JSON.parse(xUser);


            return { user };
          } catch (err) {
            console.log("Invalid x-user header:", err.message);
          }
        }

        // ----------------------------
        // Case 2: Direct request to Posts Service
        // ----------------------------
        const authHeader = req.headers.authorization;

        if (!authHeader) {
          console.log("No Authorization header found");

          return {
            user: null,
          };
        }

        try {
          const token = authHeader.startsWith("Bearer ")
            ? authHeader.substring(7)
            : authHeader;

          const user = jwt.verify(token, process.env.JWT_SECRET);


          return {
            user,
          };
        } catch (err) {
          console.log("JWT Verification Failed:", err.message);

          return {
            user: null,
          };
        }
      },
    });

    console.log("Posts Service running at http://0.0.0.0:4002/graphql");

    // Start the separately authenticated AI Search internal API.
    startAiSearchInternalApi({ pool, port: 4005, host: "0.0.0.0" });

    const { rows } = await pool.query(
      "SELECT to_regclass('public.outbox_events') AS table_name",
    );

    if (rows[0]?.table_name) {
      startOutboxPublisher();
      console.log("Outbox Publisher started");
    } else {
      console.warn(
        "Outbox Publisher not started: public.outbox_events table is missing",
      );
    }
  } catch (err) {
    console.error("Failed to start Posts Service:", err);
    process.exit(1);
  }
}

startServer();

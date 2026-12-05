// Must stay first: refuses to boot a misconfigured production instance.
import './preflight.ts';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApolloServer } from '@apollo/server';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import { expressMiddleware } from '@as-integrations/express4';
import { db } from '@cubicecho/notes-db';
import cors from 'cors';
import express from 'express';
import { magicLinkRequired } from './config.ts';
import { type Context, createContext } from './context.ts';
import { createMcpHttpHandler } from './mcp.ts';
import { buildAppSchema } from './schema/index.ts';

const schema = buildAppSchema(db);

const PORT = Number(process.env.PORT ?? 4000);

if (!magicLinkRequired()) {
  console.warn(
    '[auth] AUTH_MAGIC_LINK=false — anyone who can reach this server can sign in as any email address. Secure local networks only.',
  );
}

const app = express();
const httpServer = http.createServer(app);

const server = new ApolloServer<Context>({
  schema,
  plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
});

await server.start();

app.use(
  '/graphql',
  cors<cors.CorsRequest>({
    origin: process.env.APP_URL ?? 'http://localhost:8081',
  }),
  express.json(),
  expressMiddleware(server, {
    context: ({ req }) =>
      createContext({
        db,
        authHeader: req.headers.authorization,
      }),
  }),
);

// MCP endpoint: the GraphQL API exposed as Model Context Protocol tools (see
// ./mcp.ts — it runs against the permission-wrapped schema with the same
// createContext as /graphql, so dual auth and every CASL rule apply identically).
//
// Mounted with app.all (not app.post) so the cors middleware also handles the
// CORS preflight OPTIONS request and, in production, GET and DELETE reach the
// MCP door rather than the SPA catch-all below.
const mcp = createMcpHttpHandler({ db });
app.all(
  '/mcp',
  cors<cors.CorsRequest>({
    origin: process.env.APP_URL ?? 'http://localhost:8081',
  }),
  express.json(),
  mcp,
);

// Serve the built Expo web client (app/dist) in production so the API and the
// web app are delivered from a single container. Skipped in dev, where the
// client runs under `expo start`.
if (process.env.NODE_ENV === 'production') {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const clientDist = path.resolve(__dirname, '../../app/dist');
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

await new Promise<void>((resolve) =>
  httpServer.listen({ port: PORT }, resolve),
);
console.log(`GraphQL server ready at http://localhost:${PORT}/graphql`);
if (process.env.NODE_ENV === 'production') {
  console.log(`Web app served at http://localhost:${PORT}`);
}

/**
 * Closes the MCP door's open streams, then Apollo
 * (whose drain plugin closes the HTTP server), and exits.
 *
 * @returns Nothing; the process exits when it is done.
 */
async function shutdown(): Promise<void> {
  await mcp.close();
  await server.stop();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown();
  });
}

// 1. Load environment variables synchronously before static imports read process.env
/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");
/* eslint-enable @typescript-eslint/no-require-imports */

const envPaths = [
  path.resolve(__dirname, "../../.env"),
  path.resolve(process.cwd(), ".env"),
  path.resolve(process.cwd(), "server/.env"),
];

for (const envPath of envPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    console.log(`Loaded environment variables from: ${envPath}`);
    break;
  }
}

// 2. Import other modules
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import cookieParser from "cookie-parser";
import { AppError, extractClientIp } from "@zebra/core/server";
import {
  createCorsDelegate,
  isCorsOriginAllowed,
  parseAllowedOrigins,
} from "./middleware/cors";

import db, { cleanupOldOnlineRooms } from "./db";
import { getEngineState, startKataGo, stopKataGo } from "./katago/engine";
import aiRouter from "./routes/ai";
import matchesRouter from "./routes/matches";
import settingsRouter from "./routes/settings";
import onlineRouter from "./routes/online";
import {
  disposeOnlineRateLimiters,
  handleOnlineConnection,
} from "./ws/onlineHandler";

const app = express();
const PORT = process.env.PORT || 3001;

app.set("trust proxy", 1);

// Enforce explicit Helmet CSP allowlists for web fonts, inline Tailwind styles, and WS connections
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://fonts.googleapis.com",
          "https://cdn.jsdelivr.net",
          "https://hangeul.pstatic.net",
        ],
        fontSrc: [
          "'self'",
          "https://fonts.gstatic.com",
          "https://cdn.jsdelivr.net",
          "https://hangeul.pstatic.net",
        ],
        connectSrc: ["'self'", "ws:", "wss:"],
        imgSrc: ["'self'", "data:"],
      },
    },
  }),
);

// Allow same-origin requests automatically behind reverse proxies while restricting cross-origin via allowlist
const parsedEnvOrigins = parseAllowedOrigins(process.env.CORS_ORIGIN);
const allowedOrigins =
  parsedEnvOrigins.length > 0
    ? parsedEnvOrigins
    : [
        `http://localhost:${process.env.VITE_PORT || 5550}`,
        `http://localhost:${PORT}`,
        `http://127.0.0.1:${process.env.VITE_PORT || 5550}`,
        `http://127.0.0.1:${PORT}`,
      ];

app.use(cors(createCorsDelegate(allowedOrigins)));

app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());

app.use(
  express.static(path.join(__dirname, "../../client/dist"), {
    setHeaders: (res, filePath) => {
      if (
        filePath.endsWith(".html") ||
        filePath.endsWith(".webmanifest") ||
        filePath.endsWith("sw.js") ||
        filePath.endsWith("registerSW.js")
      ) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      } else {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    },
  }),
);

// Health endpoint verifying SQLite connectivity and KataGo readiness
app.get("/api/health", (_req: Request, res: Response) => {
  let dbOk = false;
  try {
    db.prepare("SELECT 1").get();
    dbOk = true;
  } catch {
    dbOk = false;
  }
  const katagoReady = getEngineState().isReady;
  const ok = dbOk && katagoReady;
  res.status(ok ? 200 : 503).json({
    status: ok ? "ok" : "degraded",
    db: dbOk,
    katagoReady,
  });
});

app.use("/api/ai", aiRouter);
app.use("/api/matches", matchesRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/online", onlineRouter);

app.get(/^(?!\/api).+/, (req, res) => {
  if (req.path.includes(".")) {
    return res.status(404).type("text/plain").send("Not Found");
  }
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.sendFile(path.join(__dirname, "../../client/dist/index.html"));
});

// Global Express 5 error handler prevents stack trace leaks
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  console.error("[Server Error]", err);
  return res.status(500).json({ error: "Internal server error" });
});

try {
  startKataGo();
} catch (err) {
  console.error("Failed to start KataGo on startup:", err);
}

// Run periodic DB retention cleanup (24h waiting rooms, 30d finished/stale rooms)
try {
  cleanupOldOnlineRooms();
} catch (err) {
  console.warn("Initial online room cleanup failed:", err);
}
const dbCleanupInterval = setInterval(
  () => {
    try {
      cleanupOldOnlineRooms();
    } catch (err) {
      console.warn("Periodic online room cleanup failed:", err);
    }
  },
  6 * 60 * 60 * 1000,
);
dbCleanupInterval.unref();

const server = http.createServer(app);
// Use noServer mode so upgrade handler can verify path, Origin, and per-IP concurrency limits
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const wsAliveMap = new WeakMap<WebSocket, boolean>();
const activeWsPerIp = new Map<string, number>();
const MAX_WS_PER_IP = 20;

server.on("upgrade", (req, socket, head) => {
  let pathname = "/";
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  if (!pathname.startsWith("/ws/online/")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const forwardedHost = Array.isArray(req.headers["x-forwarded-host"])
    ? req.headers["x-forwarded-host"][0]
    : req.headers["x-forwarded-host"];
  const requestHost = forwardedHost || req.headers.host;
  const origin = req.headers.origin;

  if (!isCorsOriginAllowed(origin, requestHost, allowedOrigins)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const clientIp = extractClientIp(req.headers, req.socket.remoteAddress, true);
  const currentCount = activeWsPerIp.get(clientIp) ?? 0;
  if (currentCount >= MAX_WS_PER_IP) {
    socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    activeWsPerIp.set(clientIp, (activeWsPerIp.get(clientIp) ?? 0) + 1);
    ws.once("close", () => {
      const next = (activeWsPerIp.get(clientIp) ?? 1) - 1;
      if (next <= 0) activeWsPerIp.delete(clientIp);
      else activeWsPerIp.set(clientIp, next);
    });
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  wsAliveMap.set(ws, true);
  ws.on("pong", () => {
    wsAliveMap.set(ws, true);
  });
  handleOnlineConnection(ws);
});

// 30s server ping/pong heartbeat keeps proxy connections alive and reaps dead sockets
const wsHeartbeatInterval = setInterval(() => {
  for (const client of wss.clients) {
    if (wsAliveMap.get(client) === false) {
      client.terminate();
      continue;
    }
    wsAliveMap.set(client, false);
    client.ping();
  }
}, 30_000);
wsHeartbeatInterval.unref();

server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

// Re-entrancy guarded graceful shutdown for KataGo, WS clients, HTTP keep-alive sockets, and SQLite
let isShuttingDownServer = false;
function shutdown(signal: string) {
  if (isShuttingDownServer) return;
  isShuttingDownServer = true;
  console.log(`Received ${signal}, shutting down zGo server...`);

  clearInterval(wsHeartbeatInterval);
  clearInterval(dbCleanupInterval);
  disposeOnlineRateLimiters();
  stopKataGo();

  for (const client of wss.clients) {
    try {
      client.close(1001, "Server shutting down");
    } catch {
      /* ignore */
    }
  }
  wss.close();

  // Force exit after 10s if active connections stall shutdown
  const forceExitTimer = setTimeout(() => {
    console.warn("Graceful shutdown timed out; forcing exit.");
    try {
      db.close();
    } catch {
      /* ignore close errors */
    }
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  server.close(() => {
    clearTimeout(forceExitTimer);
    try {
      db.close();
    } catch {
      /* ignore close errors */
    }
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

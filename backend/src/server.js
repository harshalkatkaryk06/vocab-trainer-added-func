import "dotenv/config";

import mongoose from "mongoose";
import app from "./app.js";
import connectDB from "./config/db.js";
import logger from "./config/logger.js";
import { provisionSuperAdmin } from "./utils/provisionSuperAdmin.js";
import { reconcilePendingPaymentFulfillments } from "./services/paymentFulfillmentService.js";

const PORT = process.env.PORT || 4000;

let server;
let reconciliationTimer;
let shutdownStarted = false;

const reconcile = () =>
  reconcilePendingPaymentFulfillments().catch((error) => {
    logger.error("Payment fulfillment reconciliation failed", { message: error.message });
  });

const shutdown = (signal, exitCode = 0) => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  logger.info(`Received ${signal}; shutting down`);
  if (reconciliationTimer) clearInterval(reconciliationTimer);

  const forceShutdown = setTimeout(() => {
    logger.error("Graceful shutdown timed out");
    process.exit(1);
  }, 10_000);
  forceShutdown.unref();

  const closeHttpServer = server
    ? new Promise((resolve, reject) => server.close((error) => {
        if (!error || error.code === "ERR_SERVER_NOT_RUNNING") resolve();
        else reject(error);
      }))
    : Promise.resolve();

  closeHttpServer
    .then(() => mongoose.disconnect())
    .then(() => {
      clearTimeout(forceShutdown);
      process.exitCode = exitCode;
    })
    .catch((error) => {
      logger.error("Graceful shutdown failed", { message: error.message });
      clearTimeout(forceShutdown);
      process.exitCode = 1;
    });
};

const startServer = async () => {
  try {
    await connectDB();
    await provisionSuperAdmin();
    server = app.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
      void reconcile();
      reconciliationTimer = setInterval(reconcile, 60_000);
      reconciliationTimer.unref();
    });
    server.on("error", (error) => {
      logger.error("HTTP server failed", { message: error.message });
      shutdown("HTTP server error", 1);
    });
  } catch (error) {
    logger.error("Server startup failed");
    await mongoose.disconnect();
    process.exitCode = 1;
  }
};//start

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
startServer();

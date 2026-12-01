const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

let ENV_FILE_NAME = "";
switch (process.env.NODE_ENV) {
  case "production":
    ENV_FILE_NAME = ".env.production";
    break;
  case "staging":
    ENV_FILE_NAME = ".env.staging";
    break;
  case "test":
    ENV_FILE_NAME = ".env.test";
    break;
  case "development":
  default:
    ENV_FILE_NAME = ".env";
    break;
}

try {
  const candidateEnvPath = path.join(process.cwd(), ENV_FILE_NAME);
  const fallbackEnvPath = path.join(process.cwd(), ".env");
  dotenv.config({
    path: fs.existsSync(candidateEnvPath) ? candidateEnvPath : fallbackEnvPath,
  });
} catch (e) {}

// CORS when consuming Medusa from admin
const ADMIN_CORS =
  process.env.ADMIN_CORS ||
  "http://localhost:7000,http://localhost:7001,http://localhost:5173,http://localhost:5174,http://localhost:5175,https://afriomarkets.com,https://www.afriomarkets.com,https://vendor.afriomarkets.com,https://admin.afriomarkets.com,https://logistics.afriomarkets.com,https://eke.afriomarkets.com";

// CORS to avoid issues when consuming Medusa from a client
const STORE_CORS =
  process.env.STORE_CORS ||
  "http://localhost:8000,http://localhost:8005,http://localhost:5173,http://localhost:5174,http://localhost:5175,https://afriomarkets.com,https://www.afriomarkets.com,https://store.afriomarkets.com,https://vendor.afriomarkets.com,https://admin.afriomarkets.com,https://logistics.afriomarkets.com,https://afriomarkets-store.vercel.app";

const DATABASE_URL =
  process.env.DATABASE_URL || "postgres://localhost/medusa-store";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

const REDIS_URLL = process.env.REDIS_URLL || "redis://localhost:6379";

const PORT = process.env.PORT || 9001;

const plugins = [
  `medusa-fulfillment-manual`,
  
  `medusa-payment-manual`,
  {
    resolve: `medusa-payment-paystack`,
    /** @type {import("medusa-payment-paystack").PluginOptions} */
    options: {
      secret_key: process.env.PS_KEY || process.env.PAYSTACK_SECRET_KEY,
      debug: true,
    },
  },
  {
    resolve: `medusa-payment-flutterwave-pro`,
    /** @type {import("medusa-payment-flutterwave-pro").PluginOptions} */
    options: {
      secret_key: process.env.FW_KEY,
    },
  },
  {
    resolve: `medusa-storage-supabase`,
    options: {
      referenceID: process.env.STORAGE_BUCKET_REF,
      serviceKey: process.env.STORAGE_SERVICE_KEY,
      bucketName: process.env.BUCKET_NAME,
    },
  },
  {
    resolve: "@medusajs/admin",
    /** @type {import('@medusajs/admin').PluginOptions} */
    options: {
      autoRebuild: true,
      develop: {
        open: process.env.OPEN_BROWSER !== "false",
      },
    },
  },
];

const modules = {
  // Uncomment and configure eventBus and cacheService if needed
  // eventBus: {
  //   resolve: "@medusajs/event-bus-redis",
  //   options: {
  //     redisUrl: REDIS_URL,
  //   },
  // },
  // cacheService: {
  //   resolve: "@medusajs/cache-redis",
  //   options: {
  //     redisUrl: REDIS_URL,
  //   },
  // },
};

const LIVE_REDIS_URL =
  process.env.REDIS_URL && !process.env.REDIS_URL.includes("redislabs.com")
    ? process.env.REDIS_URL
    : undefined;

const projectConfig = {
  jwtSecret: process.env.JWT_SECRET,
  jwt_secret: process.env.JWT_SECRET,
  cookieSecret: process.env.COOKIE_SECRET,
  cookie_secret: process.env.COOKIE_SECRET,
  store_cors: STORE_CORS,
  database_url: DATABASE_URL,
  admin_cors: ADMIN_CORS,
  port: PORT,
  ...(LIVE_REDIS_URL ? { redis_url: LIVE_REDIS_URL } : {}),
  session_options: {
    secret: process.env.COOKIE_SECRET || "afriomarkets-session-secret",
    ttl: 7 * 24 * 60 * 60 * 1000, // 7 days
    rolling: true,
    resave: false,
    saveUninitialized: false,
  },
};

const featureFlags = {
  product_categories: true,
};

function printRegisteredRoutes(app) {
  if (!app) {
    console.warn("printRegisteredRoutes: no app passed");
    return;
  }

  // try common locations for express router
  const router =
    app._router || app.router || (app.app && app.app._router) || (app.server && app.server._router);

  if (!router || !router.stack) {
    console.warn("printRegisteredRoutes: no express router found on the provided app");
    return;
  }

  const routes = [];

  const walk = (stack, prefix = "") => {
    stack.forEach((layer) => {
      // route registered directly on layer
      if (layer.route && layer.route.path) {
        const methods = Object.keys(layer.route.methods || {})
          .map((m) => m.toUpperCase())
          .join(",") || "ALL";
        routes.push(`${methods} ${prefix}${layer.route.path}`);
      }
      // nested router
      else if (layer.name === "router" && layer.handle && layer.handle.stack) {
        // some layers include a regexp path; try to extract prefix if available
        const layerPath = layer.regexp && layer.regexp.source
          ? (layer.regexp.source.replace("\\/?", "").replace("(?=\\/|$)", "").replace("^", "").replace("$", ""))
          : "";
        walk(layer.handle.stack, prefix + (layerPath || ""));
      }
    });
  };

  walk(router.stack);

  if (routes.length === 0) {
    console.log("No registered routes found.");
  } else {
    console.log("Registered routes:");
    routes.forEach((r) => console.log(r));
  }
}

// attach utility to projectConfig so it can be invoked after Medusa's server/app is available
projectConfig.printRegisteredRoutes = printRegisteredRoutes;
module.exports = {
  projectConfig,
  plugins,
  modules,
  featureFlags,
};

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execSync } from "node:child_process";

// Plugins (e.g. 'esbuild-plugin-pino') may use `require` to resolve dependencies
globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });

  await esbuild({
    entryPoints: [
    path.resolve(artifactDir, "src/index.ts"),
    path.resolve(artifactDir, "src/ffmpeg-worker.ts"),
  ],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    // Some packages may not be bundleable, so we externalize them, we can add more here as needed.
    // Some of the packages below may not be imported or installed, but we're adding them in case they are in the future.
    // Examples of unbundleable packages:
    // - uses native modules and loads them dynamically (e.g. sharp)
    // - use path traversal to read files (e.g. @google-cloud/secret-manager loads sibling .proto files)
    external: [
      "*.node",
      "sharp",
      "better-sqlite3",
      "sqlite3",
      "canvas",
      "bcrypt",
      "argon2",
      "fsevents",
      "re2",
      "farmhash",
      "xxhash-addon",
      "bufferutil",
      "utf-8-validate",
      "ssh2",
      "cpu-features",
      "dtrace-provider",
      "isolated-vm",
      "lightningcss",
      "pg-native",
      "oracledb",
      "mongodb-client-encryption",
      "pdfkit",
      "fontkit",
      "nodemailer",
      "handlebars",
      "knex",
      "typeorm",
      "protobufjs",
      "google-ads-api",
      "google-gax",
      "google-auth-library",
      "onnxruntime-node",
      "@tensorflow/*",
      "@prisma/client",
      "@mikro-orm/*",
      "@grpc/*",
      "@swc/*",
      "@azure/*",
      "@google-cloud/*",
      "@google/*",
      "googleapis",
      "firebase-admin",
      "@parcel/watcher",
      "@sentry/profiling-node",
      "@tree-sitter/*",
      "classic-level",
      "dd-trace",
      "ffi-napi",
      "grpc",
      "hiredis",
      "kerberos",
      "leveldown",
      "miniflare",
      "mysql2",
      "newrelic",
      "odbc",
      "piscina",
      "realm",
      "ref-napi",
      "rocksdb",
      "sass-embedded",
      "sequelize",
      "serialport",
      "snappy",
      "tinypool",
      "usb",
      "workerd",
      "wrangler",
      "zeromq",
      "zeromq-prebuilt",
      "playwright",
      "puppeteer",
      "puppeteer-core",
      "electron",
    ],
    sourcemap: "linked",
    plugins: [
      // pino relies on workers to handle logging, instead of externalizing it we use a plugin to handle it
      esbuildPluginPino({ transports: ["pino-pretty"] })
    ],
    // Make sure packages that are cjs only (e.g. express) but are bundled continue to work in our esm output file
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });

  // esbuild-plugin-pino bakes the build-machine absolute path to
  // thread-stream-worker.mjs into the bundle. A Windows build copied to
  // Linux then crash-loops looking for:
  //   /home/ubuntu/.../api-server/C:\Users\...\dist/thread-stream-worker.mjs
  await rewriteBundledPinoWorkerPaths(distDir);

  // stripe-replit-sync runs its own SQL migrations from a sibling ./migrations
  // directory at runtime (runMigrations -> path.resolve(__dirname, "./migrations")).
  // esbuild only bundles JS, so without this copy the .sql files are absent and
  // runMigrations silently skips them - leaving an empty "stripe" schema and a
  // "relation stripe.accounts does not exist" error on the first syncBackfill.
  await copyStripeSyncMigrations(distDir);
  await writeBuildInfo(distDir);
}

async function copyStripeSyncMigrations(distDir) {
  try {
    const entry = globalThis.require.resolve("stripe-replit-sync");
    const migrationsSrc = path.join(path.dirname(entry), "migrations");
    const migrationsDst = path.join(distDir, "migrations");
    await cp(migrationsSrc, migrationsDst, { recursive: true });
  } catch (err) {
    console.error("WARN: could not copy stripe-replit-sync migrations:", err?.message ?? err);
  }
}

async function rewriteBundledPinoWorkerPaths(distDir) {
  const files = await readdir(distDir);
  for (const name of files) {
    if (!name.endsWith(".mjs") && !name.endsWith(".js")) continue;
    const filePath = path.join(distDir, name);
    const source = await readFile(filePath, "utf8");
    // esbuild-plugin-pino emits `const outputDir = "<absolute dist path>"`.
    // Resolve against the bundled file's directory at runtime so a Windows
    // build still boots on Linux (cwd is the api-server folder, not dist/).
    const rewritten = source.replace(
      /const outputDir = (["'])[\s\S]*?\1/,
      "const outputDir = __dirname",
    );
    if (rewritten !== source) {
      await writeFile(filePath, rewritten);
    }
  }
}


async function writeBuildInfo(distDir) {
  const repoRoot = path.resolve(artifactDir, "..", "..");
  let commit = "unknown";
  const envCommit = (process.env.SOURCE_COMMIT || process.env.GIT_COMMIT || "").trim();
  if (envCommit) {
    commit = envCommit;
  } else {
    // Prefer the live git SHA when the build tree is a clone. A stale
    // .source-commit overlay must not win over git (that is how /api/version
    // reported 38569b0 after c29de31 was already on main).
    try {
      commit = execSync("git rev-parse HEAD", { cwd: repoRoot, encoding: "utf8" }).trim();
    } catch {
      try {
        commit = (await readFile(path.join(repoRoot, ".source-commit"), "utf8")).trim();
      } catch {
        // overlay deploy without git and without SOURCE_COMMIT
      }
    }
  }
  const info = { commit, buildTime: new Date().toISOString(), version: "0.0.0" };
  await writeFile(path.join(distDir, "build-info.json"), JSON.stringify(info, null, 2) + "\n");
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});

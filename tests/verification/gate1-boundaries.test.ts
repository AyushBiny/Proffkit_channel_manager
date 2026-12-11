import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const EXPECTED_APPS = [
  "cloud-worker",
  "desktop",
  "founder-portal",
  "mobile",
  "website",
];

const EXPECTED_PACKAGES = [
  "channex-client",
  "core",
  "db",
  "ui",
  "website-templates",
];

const CLIENT_APPS = ["desktop", "founder-portal", "mobile", "website"];

function listDirectories(dirPath: string): string[] {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function collectFilesRecursive(
  dirPath: string,
  extensions: ReadonlySet<string>,
  ignoreDirs: ReadonlySet<string> = new Set([
    "node_modules",
    "dist",
    ".next",
    ".turbo",
    ".git",
  ]),
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!ignoreDirs.has(entry.name)) {
        results.push(
          ...collectFilesRecursive(fullPath, extensions, ignoreDirs),
        );
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name);
      if (extensions.has(ext)) {
        results.push(fullPath);
      }
    }
  }

  return results;
}

function findFilesNamed(
  dirPath: string,
  targetName: string,
  ignoreDirs: ReadonlySet<string> = new Set(["node_modules", ".git"]),
): string[] {
  const matches: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!ignoreDirs.has(entry.name)) {
        matches.push(...findFilesNamed(fullPath, targetName, ignoreDirs));
      }
    } else if (entry.isFile() && entry.name === targetName) {
      matches.push(fullPath);
    }
  }
  return matches;
}

function resolveShBinary(): string {
  if (process.platform !== "win32") {
    return "sh";
  }

  const candidates = [
    "C:\\Program Files\\Git\\bin\\sh.exe",
    "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
    "C:\\Program Files (x86)\\Git\\bin\\sh.exe",
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return "sh";
}

function readPackageJson(dirPath: string): {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  exports?: Record<string, unknown>;
} {
  const raw = fs.readFileSync(path.join(dirPath, "package.json"), "utf8");
  return JSON.parse(raw) as {
    name?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    engines?: Record<string, string>;
    exports?: Record<string, unknown>;
  };
}

describe("Gate 1: Import, Subpath & Naming Boundaries", () => {
  it("enforces strictly 10 workspaces (5 apps + 5 packages) and @proffkit/website-templates path", () => {
    const apps = listDirectories(path.join(REPO_ROOT, "apps"));
    const packages = listDirectories(path.join(REPO_ROOT, "packages"));

    expect(apps).toEqual(EXPECTED_APPS);
    expect(packages).toEqual(EXPECTED_PACKAGES);
    expect(apps.length + packages.length).toBe(10);

    const wtPkg = readPackageJson(
      path.join(REPO_ROOT, "packages", "website-templates"),
    );
    expect(wtPkg.name).toBe("@proffkit/website-templates");
  });

  it("enforces Node 22 LTS, zero package-lock.json, and zero shamefully-hoist=true", () => {
    const nvmrc = fs
      .readFileSync(path.join(REPO_ROOT, ".nvmrc"), "utf8")
      .trim();
    expect(nvmrc).toMatch(/^22(\.|$)/);

    const rootPkg = readPackageJson(REPO_ROOT);
    expect(rootPkg.engines?.node).toContain("22");
    expect(rootPkg.engines?.pnpm).toBeDefined();

    const packageLocks = findFilesNamed(REPO_ROOT, "package-lock.json");
    expect(packageLocks).toEqual([]);

    const npmrcPath = path.join(REPO_ROOT, ".npmrc");
    if (fs.existsSync(npmrcPath)) {
      const npmrc = fs.readFileSync(npmrcPath, "utf8");
      expect(npmrc).not.toMatch(/shamefully-hoist\s*=\s*true/i);
    }
  });

  it("contains zero relative cross-package imports across all 10 workspaces", () => {
    const codeExts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
    const crossPkgPattern =
      /(?:from\s+["']|import\s*\(\s*["']|require\s*\(\s*["'])\.\.\/(?:\.\.\/)*(?:packages|apps)\//;

    const violations: string[] = [];

    for (const root of ["apps", "packages"]) {
      const files = collectFilesRecursive(path.join(REPO_ROOT, root), codeExts);
      for (const file of files) {
        const content = fs.readFileSync(file, "utf8");
        if (crossPkgPattern.test(content)) {
          violations.push(path.relative(REPO_ROOT, file));
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it(".githooks/pre-commit blocks chx_ API keys, private keys, and .env files while allowing clean files", () => {
    const hookPath = path.join(REPO_ROOT, ".githooks", "pre-commit");
    expect(fs.existsSync(hookPath)).toBe(true);

    const shBin = resolveShBinary();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "proffkit-hook-"));

    try {
      const channexLeak = path.join(tmpDir, "leak-channex.txt");
      fs.writeFileSync(
        channexLeak,
        "CHANNEX_API_KEY=chx_TestSecretKey1234567890\n",
        "utf8",
      );

      const privateKeyLeak = path.join(tmpDir, "leak-key.pem");
      fs.writeFileSync(
        privateKeyLeak,
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n",
        "utf8",
      );

      const envFile = path.join(tmpDir, ".env.local");
      fs.writeFileSync(envFile, "JWT_SECRET=placeholder\n", "utf8");

      const cleanFile = path.join(tmpDir, "clean.ts");
      fs.writeFileSync(
        cleanFile,
        'export const safeGreeting = "hello proffkit";\n',
        "utf8",
      );

      const resChx = spawnSync(shBin, [hookPath, channexLeak], {
        encoding: "utf8",
      });
      expect(resChx.status).toBe(1);
      expect(resChx.stderr).toMatch(/Blocked Channex API key/i);

      const resPem = spawnSync(shBin, [hookPath, privateKeyLeak], {
        encoding: "utf8",
      });
      expect(resPem.status).toBe(1);
      expect(resPem.stderr).toMatch(/Blocked private key/i);

      const resEnv = spawnSync(shBin, [hookPath, envFile], {
        encoding: "utf8",
      });
      expect(resEnv.status).toBe(1);
      expect(resEnv.stderr).toMatch(/Blocked staged env file/i);

      const resClean = spawnSync(shBin, [hookPath, cleanFile], {
        encoding: "utf8",
      });
      expect(resClean.status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("@proffkit/core root '.' contains ZERO node:crypto imports (strictly isolated to ./server)", () => {
    const coreDir = path.join(REPO_ROOT, "packages", "core");
    const corePkg = readPackageJson(coreDir);
    expect(corePkg.exports).toHaveProperty(".");
    expect(corePkg.exports).toHaveProperty("./server");

    const srcIndex = fs.readFileSync(
      path.join(coreDir, "src", "index.ts"),
      "utf8",
    );
    expect(srcIndex).not.toContain("node:crypto");
    expect(srcIndex).not.toMatch(/from\s+["']\.\/server(\.js)?["']/);

    const nonServerSrcFiles = collectFilesRecursive(
      path.join(coreDir, "src"),
      new Set([".ts"]),
    ).filter((f) => !f.endsWith("server.ts") && !f.endsWith(".test.ts"));

    for (const file of nonServerSrcFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content, `${file} must not import node:crypto`).not.toMatch(
        /["']node:crypto["']/,
      );
    }

    const distIndexPath = path.join(coreDir, "dist", "index.js");
    expect(fs.existsSync(distIndexPath)).toBe(true);
    const distIndex = fs.readFileSync(distIndexPath, "utf8");
    expect(distIndex).not.toContain("node:crypto");
    expect(distIndex).not.toMatch(/["']\.\/server\.js["']/);

    const distServerPath = path.join(coreDir, "dist", "server.js");
    expect(fs.existsSync(distServerPath)).toBe(true);
    const distServer = fs.readFileSync(distServerPath, "utf8");
    expect(distServer).toContain("node:crypto");
  });

  it("@proffkit/channex-client contains ZERO ioredis imports or dependencies", () => {
    const chxDir = path.join(REPO_ROOT, "packages", "channex-client");
    const pkg = readPackageJson(chxDir);
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    expect(allDeps).not.toHaveProperty("ioredis");

    const srcAndDistFiles = [
      ...collectFilesRecursive(path.join(chxDir, "src"), new Set([".ts"])),
      ...collectFilesRecursive(
        path.join(chxDir, "dist"),
        new Set([".js", ".d.ts"]),
        new Set(["node_modules"]),
      ),
    ];

    for (const file of srcAndDistFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content, `${file} must not reference ioredis`).not.toMatch(
        /\bioredis\b/,
      );
    }
  });

  it("enforces strict client app firewall (no @proffkit/db or @proffkit/channex-client resolution; mobile only uses @proffkit/ui/tokens)", () => {
    for (const appName of CLIENT_APPS) {
      const appDir = path.join(REPO_ROOT, "apps", appName);
      const pkg = readPackageJson(appDir);
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.peerDependencies,
      };

      expect(allDeps).not.toHaveProperty("@proffkit/db");
      expect(allDeps).not.toHaveProperty("@proffkit/channex-client");

      const appRequire = createRequire(path.join(appDir, "package.json"));
      expect(() => appRequire.resolve("@proffkit/db")).toThrow();
      expect(() => appRequire.resolve("@proffkit/channex-client")).toThrow();

      const tsconfigRaw = fs.readFileSync(
        path.join(appDir, "tsconfig.json"),
        "utf8",
      );
      const tsconfig = JSON.parse(tsconfigRaw) as { extends?: string };
      expect(tsconfig.extends).toBe("../../tsconfig.base.json");
    }

    // Prove apps/desktop's own TypeScript compiler rejects @proffkit/db and @proffkit/channex-client
    const desktopDir = path.join(REPO_ROOT, "apps", "desktop");
    const desktopProbeFile = path.join(
      desktopDir,
      "src",
      "__boundary_probe__.ts",
    );
    try {
      fs.writeFileSync(
        desktopProbeFile,
        'import { withTransaction } from "@proffkit/db";\nimport { createChannexConfig } from "@proffkit/channex-client";\nexport const boundaryProbe = [withTransaction, createChannexConfig];\n',
        "utf8",
      );
      const tscResult = spawnSync(
        "pnpm",
        ["exec", "tsc", "-p", "tsconfig.json", "--noEmit"],
        {
          cwd: desktopDir,
          encoding: "utf8",
          shell: process.platform === "win32",
        },
      );
      expect(tscResult.status).not.toBe(0);
      const combinedTsc = `${tscResult.stdout ?? ""}\n${tscResult.stderr ?? ""}`;
      expect(combinedTsc).toContain("@proffkit/db");
      expect(combinedTsc).toContain("@proffkit/channex-client");
    } finally {
      fs.rmSync(desktopProbeFile, { force: true });
    }

    const mobileFiles = collectFilesRecursive(
      path.join(REPO_ROOT, "apps", "mobile", "src"),
      new Set([".ts", ".tsx"]),
    );
    expect(mobileFiles.length).toBeGreaterThan(0);

    let importsTokens = false;
    for (const file of mobileFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toMatch(/from\s+["']@proffkit\/ui["']/);
      if (/from\s+["']@proffkit\/ui\/tokens["']/.test(content)) {
        importsTokens = true;
      }
    }
    expect(importsTokens).toBe(true);

    const tokensDistPath = path.join(
      REPO_ROOT,
      "packages",
      "ui",
      "dist",
      "tokens.js",
    );
    expect(fs.existsSync(tokensDistPath)).toBe(true);
    const tokensDist = fs.readFileSync(tokensDistPath, "utf8");
    expect(tokensDist).not.toMatch(/\bdocument\b|\bwindow\b|react-dom/);
  });

  it("@proffkit/db contains ZERO t01-t18 schema tables or migrations", () => {
    const dbDir = path.join(REPO_ROOT, "packages", "db");
    const migrationsDir = path.join(dbDir, "migrations");
    expect(fs.existsSync(migrationsDir)).toBe(true);

    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((name) => name !== ".gitkeep");
    expect(migrationFiles).toEqual([]);

    const dbSrcFiles = collectFilesRecursive(
      path.join(dbDir, "src"),
      new Set([".ts"]),
    ).filter((f) => !f.endsWith(".test.ts"));

    for (const file of dbSrcFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toMatch(/\bpgTable\s*\(/);
      expect(content).not.toMatch(/\bt(0[1-9]|1[0-8])_/);
    }
  });
});

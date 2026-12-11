import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function resolveBin(name: string): string {
  const ext = process.platform === "win32" ? ".cmd" : "";
  return path.join(REPO_ROOT, "node_modules", ".bin", `${name}${ext}`);
}

function runBin(
  binName: string,
  args: string[],
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const binPath = resolveBin(binName);
  const res = spawnSync(binPath, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("Gate 3: Compiler & Linter Fences (Breakage Proof)", () => {
  it("fails TypeScript check on unguarded indexed access (rooms[0].id) via tsconfig.base.json", () => {
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-tsc-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });

    const fixturePath = path.join(tmpDir, "unguarded-index.ts");
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");

    try {
      fs.writeFileSync(
        fixturePath,
        [
          "interface Room { id: string; }",
          "export function getFirstRoomId(rooms: Room[]): string {",
          "  return rooms[0].id;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            extends: "../../../tsconfig.base.json",
            compilerOptions: {
              noEmit: true,
            },
            include: ["./unguarded-index.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      const res = runBin("tsc", ["--noEmit", "-p", tsconfigPath]);
      expect(res.status).not.toBe(0);
      expect(`${res.stdout}\n${res.stderr}`).toMatch(
        /TS2532|TS18048|possibly 'undefined'/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails Biome check on explicit ': any', '@ts-ignore', and empty 'catch (e) {}'", () => {
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-biome-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });

    const cases: Array<{ name: string; code: string; expectedRule: RegExp }> = [
      {
        name: "explicit-any.ts",
        code: "export function leakAny(val: any): string {\n  return String(val);\n}\n",
        expectedRule: /noExplicitAny/i,
      },
      {
        name: "ts-ignore.ts",
        code: "// @ts-ignore\nexport const ignoredValue: number = 1;\n",
        expectedRule: /noTsIgnore/i,
      },
      {
        name: "empty-catch.ts",
        code: "export function swallow(): void {\n  try {\n    JSON.parse('{');\n  } catch (_e) {}\n}\n",
        expectedRule: /noEmptyBlockStatements/i,
      },
    ];

    try {
      for (const testCase of cases) {
        const filePath = path.join(tmpDir, testCase.name);
        fs.writeFileSync(filePath, testCase.code, "utf8");

        const relPath = path.relative(REPO_ROOT, filePath);
        const res = runBin("biome", ["check", relPath]);
        const combined = `${res.stdout}\n${res.stderr}`;

        expect(
          res.status,
          `Biome must fail on ${testCase.name}. Output: ${combined}`,
        ).not.toBe(0);
        expect(combined).toMatch(testCase.expectedRule);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies turbo.json ^build graph and compiled dist/ + .d.ts artifacts for all 5 packages", () => {
    const turboJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "turbo.json"), "utf8"),
    ) as {
      tasks?: Record<string, { dependsOn?: string[] }>;
    };

    expect(turboJson.tasks?.build?.dependsOn).toContain("^build");
    expect(turboJson.tasks?.typecheck?.dependsOn).toContain("^build");
    expect(turboJson.tasks?.test?.dependsOn).toContain("^build");

    const requiredArtifacts = [
      "packages/core/dist/index.js",
      "packages/core/dist/index.d.ts",
      "packages/core/dist/server.js",
      "packages/core/dist/server.d.ts",
      "packages/db/dist/index.js",
      "packages/db/dist/index.d.ts",
      "packages/channex-client/dist/index.js",
      "packages/channex-client/dist/index.d.ts",
      "packages/ui/dist/index.js",
      "packages/ui/dist/index.d.ts",
      "packages/ui/dist/tokens.js",
      "packages/ui/dist/tokens.d.ts",
      "packages/website-templates/dist/index.js",
      "packages/website-templates/dist/index.d.ts",
    ];

    for (const rel of requiredArtifacts) {
      expect(
        fs.existsSync(path.join(REPO_ROOT, rel)),
        `Missing compiled artifact: ${rel}`,
      ).toBe(true);
    }
  });
});

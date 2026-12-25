import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

// An open tab hears of a change to a thought only if the change says so
// (convex/collectionFeed.ts). Forgetting to fails nowhere else: the tab is
// just wrong until the next day. So every write in the backend is looked at
// here, by its types, whether or not a test runs it.

const CONVEX = fileURLToPath(new URL("../convex/", import.meta.url));

// The fields a collection row is made of.
const ROW = ["text", "createdAt", "heldAt", "status"];

function offences(extra: Record<string, string> = {}): string[] {
  const { config } = ts.readConfigFile(`${CONVEX}tsconfig.json`, ts.sys.readFile);
  const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, CONVEX);
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  const at = (path: string) => extra[path.slice(CONVEX.length)];
  host.fileExists = (path) => at(path) !== undefined || fileExists(path);
  host.readFile = (path) => at(path) ?? readFile(path);
  host.getSourceFile = (path, version) =>
    at(path) !== undefined
      ? ts.createSourceFile(path, at(path), version, true)
      : getSourceFile(path, version);
  const names = [...fileNames, ...Object.keys(extra).map((name) => CONVEX + name)];
  const program = ts.createProgram(names, options, host);
  const checker = program.getTypeChecker();

  const found: string[] = [];
  let writes = 0;
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(CONVEX) || file.fileName.includes("_generated")) continue;
    for (const statement of file.statements) {
      const visit = (node: ts.Node): void => {
        ts.forEachChild(node, visit);
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const { name, expression } = node.expression;
        if (!["patch", "replace", "delete"].includes(name.text)) return;
        if (!checker.getPropertyOfType(checker.getTypeAtLocation(expression), "insert")) return;
        // The id is the last argument but for the value, and names its table.
        const id = name.text === "delete" ? node.arguments.at(-1) : node.arguments.at(-2);
        if (!id || !checker.typeToString(
          checker.getTypeAtLocation(id), undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias,
        ).match(/"thoughts"|TableNames|\bany\b/)) return;
        writes += 1;
        const where = `${file.fileName.slice(CONVEX.length)}: ${node.getText().replace(/\s+/g, " ")}`;
        if (name.text === "delete") {
          if (!/\brestartFeed\(/.test(statement.getText())) found.push(where);
          return;
        }
        const value = checker.getTypeAtLocation(node.arguments.at(-1)!);
        const sets = (field: string) => checker.getPropertyOfType(value, field) !== undefined;
        const stamp = checker.getPropertyOfType(value, "changedAt");
        const stamped = stamp && !(stamp.flags & ts.SymbolFlags.Optional);
        if (!stamped && (name.text === "replace" || ROW.some(sets))) found.push(where);
      };
      visit(statement);
    }
  }
  // Rest, wake, hold and let go at the least: it does see them.
  expect(writes).toBeGreaterThanOrEqual(4);
  return found;
}

it("has every write that a collection row shows say so", () => {
  expect(offences()).toEqual([]);
});

it("sees one that doesn't", () => {
  const forgetful = `
    import { internalMutation } from "./_generated/server";
    import type { Doc } from "./_generated/dataModel";
    import type { MutationCtx } from "./_generated/server";
    export const a = internalMutation(async ({ db }) => {
      const thought = (await db.query("thoughts").first())!;
      await db.patch(thought._id, { heldAt: 1 });
      await db.patch("thoughts", thought._id, { status: "open" });
      await db.patch(thought._id, { heldAt: 1, changedAt: Date.now() });
      await db.patch(thought._id, { lastReturnedAt: 1 });
    });
    export async function b(ctx: MutationCtx, thought: Doc<"thoughts">, change: Partial<Doc<"thoughts">>) {
      await ctx.db.patch(thought._id, change);
      await ctx.db.replace(thought._id, { ...thought, text: "" });
      await ctx.db.delete(thought._id);
    }
  `;
  expect(offences({ "forgetful.ts": forgetful })).toEqual([
    "forgetful.ts: db.patch(thought._id, { heldAt: 1 })",
    'forgetful.ts: db.patch("thoughts", thought._id, { status: "open" })',
    "forgetful.ts: ctx.db.patch(thought._id, change)",
    'forgetful.ts: ctx.db.replace(thought._id, { ...thought, text: "" })',
    "forgetful.ts: ctx.db.delete(thought._id)",
  ]);
});

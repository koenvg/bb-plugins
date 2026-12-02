import path from "node:path";
import parser from "@typescript-eslint/parser";
import { ESLint } from "eslint";
import unicorn from "eslint-plugin-unicorn";
import ts from "typescript";

const { dirname, join } = path;
const root = dirname(import.meta.dirname);
const tasks = "bb-plugin-tasks-plus";
const prThreads = "bb-plugin-pr-thread-list";
const cliFiles = [
  `${tasks}/cli/cli.test.ts`,
  `${tasks}/cli/client-files.ts`,
  `${tasks}/cli/webhooks.test.ts`,
];
const harness = `${tasks}/scripts/navigation-benchmark/local-harness.mjs`;
const threadListTest = `${prThreads}/app.test.tsx`;

const isWireEncoding = (type) => {
  if (!type?.isUnion()) {
    return false;
  }
  const values = type.types.filter((part) => !(part.flags & ts.TypeFlags.Undefined));
  return (
    values.length === 2 &&
    values.every((part) => part.isStringLiteral() && ["base64", "utf8"].includes(part.value))
  );
};

const encodingProperty = "contentEncoding";
const sdkTypes = "/node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts";

const isSdkEncoding = (symbol, at, checker) =>
  symbol?.name === encodingProperty &&
  checker
    .getRootSymbols(symbol)
    .some((original) =>
      original.declarations?.some((declaration) =>
        declaration.getSourceFile().fileName.replaceAll("\\", "/").endsWith(sdkTypes),
      ),
    ) &&
  isWireEncoding(checker.getTypeOfSymbolAtLocation(symbol, at));

const isWireTypeLiteral = (literal, checker) => {
  const union = literal.parent;
  const property = union.parent;
  if (
    !ts.isUnionTypeNode(union) ||
    !ts.isPropertySignature(property) ||
    !ts.isIdentifier(property.name) ||
    property.name.text !== encodingProperty ||
    !isWireEncoding(checker.getTypeFromTypeNode(union))
  ) {
    return false;
  }
  const shape = property.parent;
  const intersection = shape.parent;
  return (
    ts.isIntersectionTypeNode(intersection) &&
    intersection.types.some(
      (member) =>
        member !== shape &&
        isSdkEncoding(
          checker.getTypeFromTypeNode(member).getProperty(encodingProperty),
          member,
          checker,
        ),
    )
  );
};

const isWireValueContainer = (parent, value) =>
  ts.isParenthesizedExpression(parent) ||
  (ts.isAsExpression(parent) && parent.expression === value && parent.type.getText() === "const") ||
  (ts.isConditionalExpression(parent) && (parent.whenTrue === value || parent.whenFalse === value));

const isWireLiteral = (node, checker) => {
  if (ts.isLiteralTypeNode(node.parent)) {
    return isWireTypeLiteral(node.parent, checker);
  }
  let value = node;
  while (isWireValueContainer(value.parent, value)) {
    value = value.parent;
  }
  const { parent } = value;
  if (ts.isBinaryExpression(parent) && ts.isEqualityOperatorKind(parent.operatorToken.kind)) {
    const other = parent.left === value ? parent.right : parent.left;
    return (
      ts.isPropertyAccessExpression(other) &&
      isSdkEncoding(checker.getSymbolAtLocation(other.name), other, checker)
    );
  }
  if (
    ts.isPropertyAssignment(parent) &&
    parent.initializer === value &&
    ts.isIdentifier(parent.name) &&
    parent.name.text === encodingProperty
  ) {
    const objectType = checker.getContextualType(parent.parent);
    const candidates = objectType?.isUnion() ? objectType.types : [objectType];
    const properties = candidates
      .map((type) => type?.getProperty(encodingProperty))
      .filter(Boolean);
    return (
      properties.length > 0 && properties.every((symbol) => isSdkEncoding(symbol, parent, checker))
    );
  }
  if (ts.isVariableDeclaration(parent) && parent.type && ts.isIndexedAccessTypeNode(parent.type)) {
    const { indexType, objectType } = parent.type;
    return (
      ts.isLiteralTypeNode(indexType) &&
      ts.isStringLiteral(indexType.literal) &&
      indexType.literal.text === encodingProperty &&
      isSdkEncoding(
        checker.getTypeFromTypeNode(objectType).getProperty(encodingProperty),
        parent,
        checker,
      )
    );
  }
  return false;
};

const encodingCase = {
  meta: {
    messages: { casing: "Prefer `{{expected}}` over `{{actual}}`." },
    schema: [],
    type: "suggestion",
  },
  create(context) {
    const { esTreeNodeToTSNodeMap, program } = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();
    const check = (node) => {
      const actual = node.value;
      if (typeof actual !== "string") {
        return;
      }
      const lower = actual.toLowerCase();
      const expected = lower === "utf8" ? "utf-8" : lower;
      if (!["ascii", "utf-8"].includes(expected) || expected === actual) {
        return;
      }
      if (
        node.type === "Literal" &&
        actual === "utf8" &&
        isWireLiteral(esTreeNodeToTSNodeMap.get(node), checker)
      ) {
        return;
      }
      context.report({ data: { actual, expected }, messageId: "casing", node });
    };
    return { JSXText: check, Literal: check };
  },
};

const workspaceProgram = (workspace, files) => {
  const configPath = join(root, workspace, "tsconfig.json");
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  }
  const { errors, options } = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath), {
    allowJs: true,
  });
  if (errors.length > 0) {
    throw new Error(
      errors.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"),
    );
  }
  return ts.createProgram(
    files.map((file) => join(root, file)),
    options,
  );
};

const createApiLinter = (
  programs = [
    workspaceProgram(tasks, [...cliFiles, harness]),
    workspaceProgram(prThreads, [threadListTest]),
  ],
) =>
  new ESLint({
    allowInlineConfig: false,
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: [...cliFiles, harness, threadListTest],
        languageOptions: { parser, parserOptions: { programs } },
      },
      {
        files: cliFiles,
        plugins: { "api-contracts": { rules: { "text-encoding-identifier-case": encodingCase } } },
        rules: { "api-contracts/text-encoding-identifier-case": "error" },
      },
      {
        files: [harness],
        plugins: { unicorn },
        rules: { "unicorn/prefer-dom-node-text-content": "error" },
      },
      {
        files: [threadListTest],
        plugins: { unicorn },
        rules: { "unicorn/require-post-message-target-origin": "error" },
      },
    ],
  });

if (import.meta.main) {
  const linter = createApiLinter();
  const results = await linter.lintFiles([...cliFiles, harness, threadListTest]);
  const formatter = await linter.loadFormatter("stylish");
  const output = formatter.format(results);
  if (output) {
    process.stderr.write(output);
    process.exitCode = 1;
  }
}

export { createApiLinter };

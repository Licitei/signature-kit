interface VariableDeclarationNode {
  readonly kind: "var" | "let" | "const" | "using" | "await using";
}

interface NoLetContext {
  readonly report: (descriptor: {
    readonly node: VariableDeclarationNode;
    readonly messageId: "noLet";
  }) => void;
}

export default {
  meta: { name: "signature-kit" },
  rules: {
    "no-let": {
      meta: {
        type: "problem",
        docs: { description: "Disallow `let` declarations." },
        messages: { noLet: "`let` is banned; restructure the logic with `const`." },
        schema: [],
      },
      create: (context: NoLetContext) => ({
        VariableDeclaration: (node: VariableDeclarationNode) => {
          if (node.kind === "let") {
            context.report({ node, messageId: "noLet" });
          }
        },
      }),
    },
  },
};

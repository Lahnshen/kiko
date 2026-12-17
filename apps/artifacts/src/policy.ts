import { kitExports } from "./kit.generated";
import { parse } from "@babel/parser";
import { base, hooks, sdk } from "./registry";
const roles: Record<string, string> = {
  button: "Button",
  switch: "Switch",
  checkbox: "Checkbox",
  radio: "Radio",
  slider: "Slider",
  dialog: "Dialog",
  alertdialog: "Dialog",
  menu: "Menu",
  tab: "Tabs",
  tablist: "Tabs",
  combobox: "Combobox",
  tooltip: "Tooltip",
  listbox: "Select",
};
export function enforce(source: string) {
  const tree = parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] });
  const errors: string[] = [];
  const used = new Set<string>();
  const aliases: Record<string, string> = {};
  const changes: { from: number; to: number; text: string }[] = [];
  function local(name: string) {
    let result = "Studio" + name;
    while (source.includes(result)) result += "_";
    return result;
  }
  const names = { button: local("Button"), input: local("Input") };
  function visit(n: import("@babel/types").Node, depth: number, inForm = false) {
    const warn = (s: string) => errors.push("Line " + n.loc?.start.line + ": " + s);
    if (n.type === "ImportDeclaration") {
      const path = n.source.value;
      if (path === "@kiko/amicro" || path === "@bklitui/ui/charts") {
        const names: readonly string[] = kitExports[path];
        for (const spec of n.specifiers)
          if (
            spec.type === "ImportDefaultSpecifier" ||
            (spec.type === "ImportSpecifier" &&
              spec.imported.type === "Identifier" &&
              !names.includes(spec.imported.name))
          )
            warn(
              "Use supported named exports from " +
                path +
                ": " +
                names
                  .filter((n) => path === "@kiko/amicro" || /Chart$|^(Bar|Line|Area|Grid)$/.test(n))
                  .slice(0, 24)
                  .join(", "),
            );
      }
      if (
        path === "recharts" ||
        (["@tempoxyz/ds", "@kiko/ui"].includes(path) &&
          n.specifiers.some(
            (x) =>
              x.type === "ImportSpecifier" &&
              x.imported.type === "Identifier" &&
              /Chart$|^(Gauge|SplitBar)$/.test(x.imported.name),
          ))
      )
        warn(
          "Use @bklitui/ui/charts for charts. Use BarChart with Bar and xDataKey, or AreaChart with Area.",
        );
      if (["@ui-sdk/react/drawer", "@ui-sdk/react/command", "@ui-sdk/react/toast"].includes(path))
        warn("Use vaul for drawers, cmdk for commands and sonner for toasts.");

      if (path.startsWith("@ui-sdk/react/")) {
        const id = path.slice("@ui-sdk/react/".length);
        if (!Object.hasOwn(sdk, id)) warn("Unknown UI SDK module " + path);
        else
          for (const part of n.specifiers) {
            if (
              part.type === "ImportDefaultSpecifier" ||
              (part.type === "ImportSpecifier" &&
                part.importKind !== "type" &&
                part.imported.type === "Identifier" &&
                !sdk[id]!.split(" ").includes(part.imported.name))
            )
              warn("Use named exports from " + path + ": " + sdk[id]);
          }
      }
      for (const spec of n.specifiers) {
        if (path !== "@kiko/ui/headless" && path !== "@kiko/behaviors") continue;
        if (
          path === "@kiko/ui/headless" &&
          spec.type === "ImportSpecifier" &&
          spec.imported.type === "Identifier" &&
          spec.imported.name === "Drawer"
        )
          warn("Import Drawer from vaul.");
        if (spec.type !== "ImportSpecifier" || spec.imported.type !== "Identifier") {
          warn("Use named imports from " + path);
          continue;
        }
        const name = spec.imported.name;
        if (!Object.hasOwn(path === "@kiko/behaviors" ? hooks : base, name))
          warn("Unknown " + path + " export " + name);
        else aliases[spec.local.name] = name;
      }
    }
    if (
      n.type === "FunctionDeclaration" ||
      n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression"
    ) {
      if (depth && n.type === "FunctionDeclaration" && /^[A-Z]/.test(n.id?.name || ""))
        warn("Move " + n.id?.name + " to module scope to preserve focus and state.");
      depth++;
    }
    if (
      depth &&
      n.type === "VariableDeclarator" &&
      n.id.type === "Identifier" &&
      /^[A-Z]/.test(n.id.name) &&
      ["ArrowFunctionExpression", "FunctionExpression"].includes(n.init?.type || "")
    )
      warn("Define " + n.id.name + " at module scope to avoid remounts.");
    if (n.type === "JSXElement" && n.openingElement.name.type === "JSXIdentifier") {
      const opening = n.openingElement,
        tag = n.openingElement.name.name;
      if (tag === "form") inForm = true;
      const attrs = new Map(
        opening.attributes.flatMap((a) =>
          a.type === "JSXAttribute" && a.name.type === "JSXIdentifier"
            ? [[a.name.name, a.value] as const]
            : [],
        ),
      );
      const literal = (key: string) => {
        const v = attrs.get(key);
        return v?.type === "StringLiteral"
          ? v.value
          : v?.type === "JSXExpressionContainer" && v.expression.type === "StringLiteral"
            ? v.expression.value
            : "";
      };
      const key = attrs.get("key");
      if (
        key &&
        /Math\.random\s*\(|Date\.now\s*\(|randomUUID\s*\(/.test(source.slice(key.start!, key.end!))
      )
        warn("Use a stable item key.");
      const role = literal("role");
      if (
        /^[a-z]/.test(tag) &&
        !["button", "input", "select", "textarea", "summary", "a"].includes(tag)
      ) {
        if (tag === "dialog" || Object.hasOwn(roles, role))
          warn(
            "Use " +
              (roles[role] || "Dialog") +
              " from @kiko/ui/headless instead of a custom " +
              (role || tag) +
              ".",
          );
        else if (["div", "span", "li", "i"].includes(tag) && attrs.has("onClick"))
          warn("Replace clickable " + tag + " with Button or an appropriate registered control.");
      }
      if (tag === "a" && !attrs.has("href") && attrs.has("onClick"))
        warn("Use Button for an action without href.");
      const name = aliases[tag];
      if (
        name &&
        Object.hasOwn(base, name) &&
        !["Button", "Input", "RadioGroup", "Toggle"].includes(name)
      )
        warn("Use " + name + ".Root and its compound parts.");
      if (
        tag === "button" ||
        (tag === "input" &&
          (!attrs.has("type") ||
            ["text", "search", "email", "password", "tel", "url"].includes(literal("type"))))
      ) {
        used.add(tag);
        for (const node of [opening.name, n.closingElement?.name])
          if (node)
            changes.push({
              from: node.start!,
              to: node.end!,
              text:
                names[tag] +
                (node === opening.name &&
                tag === "button" &&
                !attrs.has("type") &&
                (inForm || attrs.has("form"))
                  ? ' type="submit"'
                  : ""),
            });
      }
    }
    for (const child of Object.values(n)) {
      const children = Array.isArray(child) ? child : [child];
      for (const c of children)
        if (c && typeof c === "object" && typeof c.type === "string") visit(c, depth, inForm);
    }
  }
  visit(tree.program, 0);
  if (errors.length) throw Error(errors.slice(0, 8).join("\n"));
  if (!used.size) return source;
  for (const change of changes.sort((a, b) => b.from - a.from))
    source = source.slice(0, change.from) + change.text + source.slice(change.to);
  const imports = [...used].map((t) =>
    t === "button" ? "Button as " + names.button : "Input as " + names.input,
  );
  return "import { " + imports.join(", ") + ' } from "@kiko/ui/headless";\n' + source;
}

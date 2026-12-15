import { definePlugin, defineRule } from "@oxlint/plugins"

const RULE = "kiko-web/no-unreasoned-state-sync"
const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"])
const EFFECT_HOOK_TEXT = /use(?:Layout|Insertion)?Effect/

type Node = { readonly type: string; readonly [key: string]: unknown }

const hookName = (callee: Node): string | null => {
  if (callee.type === "Identifier") return callee.name as string
  if (callee.type !== "MemberExpression" || callee.computed) return null
  const property = callee.property as Node
  return property.type === "Identifier" ? (property.name as string) : null
}

const MESSAGE =
  "Stop and reconsider before keeping this effect. " +
  "Is it computable from props or state? Compute it during render; the compiler memoizes it. " +
  "Does it respond to a user action? Do it in that handler. " +
  "Does it reset state when a prop changes? Key the component on that prop. " +
  "Does it tell a parent or store that a value changed? Do it where the change happens. " +
  "Does it load app data? Read it from an atom (state/query-atoms.ts). " +
  "Does it read a value from outside React? Use an atom or useSyncExternalStore. " +
  "An effect that sets state another effect reads is one handler or one derivation. " +
  "An effect is right only when it keeps something outside React in step with this component while mounted: " +
  "a DOM node, listener, timer, observer, connection, router, imperative toast, " +
  "or a resource held until unmount. Moving the same logic into a ref or store to dodge this rule is not a fix. " +
  "If the effect does that, name what it keeps in step: " +
  `// oxlint-disable-next-line ${RULE} -- <what it syncs with and why>`

const noUnreasonedStateSync = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Report every React effect hook; one that stays says what outside system it syncs with." },
  },
  create(context) {
    if (!EFFECT_HOOK_TEXT.test(context.sourceCode.text)) return {}
    return {
      Program() {
        for (const directive of context.sourceCode.getDisableDirectives().directives) {
          if (!directive.value.includes(RULE) || directive.justification.trim()) continue
          context.report({
            loc: directive.node.loc,
            message: `Say what this effect keeps in step: end the directive with \`-- <reason>\`.`,
          })
        }
      },
      CallExpression(node) {
        const name = hookName(node.callee as Node)
        if (name && EFFECT_HOOKS.has(name)) context.report({ node, message: MESSAGE })
      },
    }
  },
})

export default definePlugin({
  meta: { name: "kiko-web" },
  rules: { "no-unreasoned-state-sync": noUnreasonedStateSync },
})

import { preferred } from "./libraries";
export const base = {
  Button: '<Button type="button" onClick={save}>Save</Button>',
  Input: '<Input aria-label="Name" value={name} onChange={e=>setName(e.target.value)}/>',
  Dialog: "Root > Trigger + Portal > Backdrop + Popup > Title, Description, Close",
  Drawer: "Root > Trigger + Portal > Backdrop + Viewport > Popup > Title, Close",
  Menu: "Root > Trigger + Portal > Positioner > Popup > Item",
  Popover: "Root > Trigger + Portal > Positioner > Popup",
  Tooltip: "Provider > Root > Trigger + Portal > Positioner > Popup",
  Select:
    "Root(items,value,onValueChange) > Trigger > Value; Portal > Positioner > Popup > List > Item(value) > ItemText",
  Combobox: "Root(items) > Input + Portal > Positioner > Popup > List",
  Switch: "Root(checked,onCheckedChange) > Thumb",
  Checkbox: "Root(checked,onCheckedChange) > Indicator",
  Slider: "Root(value,onValueChange) > Control > Track > Indicator; Thumb inside Control",
  NumberField: "Root > Group > Decrement, Input, Increment",
  Tabs: "Root(defaultValue) > List > Tab(value); Panel(value)",
  Accordion: "Root > Item > Header > Trigger; Panel",
  Progress: "Root(value) > Track > Indicator",
  Toggle: "<Toggle pressed={on} onPressedChange={setOn}>Bold</Toggle>",
  RadioGroup: "<RadioGroup value={v} onValueChange={setV}>…</RadioGroup>",
  Radio: "Root(value) > Indicator",
};
import { sdk, sdkComponents } from "./sdk.generated";
export { sdk };
export const hooks = {
  useCountdown: "const {seconds,running,toggle,reset}=useCountdown(1500)",
  useDebounce: "const delayed=useDebounce(value,250)",
  useUndoRedo: "const {value,set,undo,redo,canUndo,canRedo}=useUndoRedo(initial)",
};
const reserved = new Set([
  ...Object.keys(base).map((n) => n.toLowerCase()),
  "drawer",
  "command",
  "toast",
  "number-input",
]);
export const specialty = Object.fromEntries(
  Object.entries(sdk).filter(([key]) => sdkComponents.has(key) && !reserved.has(key)),
);
export const controls = Object.fromEntries(
  Object.entries(base).filter(([name]) => name !== "Drawer"),
);
export const instructions = `Use these canonical libraries for each behavior. Do not reimplement with divs or roles. All imports are named. Style controls freely via className. Use only Bklit for statistical charts, never Recharts or TDS charts. Include a text summary. Do not duplicate providers.
${Object.entries(preferred)
  .map(([pkg, desc]) => pkg + " : " + desc)
  .join("\n")}
For standard controls use named imports from @kiko/ui/headless. Keep native forms, labels, links, select, textarea and special native input types. Keep component definitions at module scope and keys stable. Use type="submit" in forms. Compound parts use dot notation e.g. Dialog.Root.
${Object.entries(controls)
  .map(([k, v]) => k + " " + v)
  .join("\n")}
UI SDK uses flat named imports, not dot notation. Import from @ui-sdk/react/<module>, e.g. import { Rating, RatingItem } from "@ui-sdk/react/rating". Use one provider per control. Modules and parts:
${Object.entries(specialty)
  .map(
    ([k, v]) =>
      k +
      ": " +
      (sdkComponents.has(k)
        ? v
            .split(" ")
            .filter((n) => /^[A-Z]/.test(n))
            .join(" ")
        : v.split(" ").slice(0, 2).join(" ")),
  )
  .join("\n")}
Use these named hooks from @kiko/behaviors instead of custom timers or history:
${Object.values(hooks).join("\n")}`;

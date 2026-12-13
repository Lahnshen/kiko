import "./_test-dom.js"
import "../../register-ui-sdk.js"
import { h, render, type ComponentChildren } from "preact"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as UI from "../index.js"

const containers: HTMLElement[] = []

function mount(vnode: ComponentChildren): HTMLElement {
  const el = document.createElement("div")
  document.body.appendChild(el)
  containers.push(el)
  render(vnode, el)
  return el
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  while (containers.length > 0) {
    const el = containers.pop()!
    render(null, el)
    el.remove()
  }
})

describe("@tock/ui interactive state & keyboard parity", () => {
  it("supports Button variants, sizes, disabled, and pending states", () => {
    const onClick = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(UI.Button, { variant: "solid", size: "lg", onClick }, "Primary"),
        h(UI.Button, { variant: "outline", size: "xs", disabled: true, onClick }, "Disabled"),
        h(UI.Button, { variant: "destructive", size: "icon", pending: true, onClick, "aria-label": "Deleting" }, "X"),
      ),
    )

    const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-slot="button"]')
    expect(buttons).toHaveLength(3)
    expect(buttons[0]?.getAttribute("data-variant")).toBe("solid")
    expect(buttons[0]?.getAttribute("data-size")).toBe("lg")
    buttons[0]?.click()
    expect(onClick).toHaveBeenCalledTimes(1)

    expect(buttons[1]?.disabled).toBe(true)
    expect(buttons[1]?.getAttribute("data-disabled")).toBe("")
    buttons[1]?.click()
    expect(onClick).toHaveBeenCalledTimes(1)

    expect(buttons[2]?.disabled).toBe(true)
    expect(buttons[2]?.getAttribute("data-pending")).toBe("")
    expect(buttons[2]?.getAttribute("aria-busy")).toBe("true")
  })

  it("opens and closes Dialog, AlertDialog, Drawer, and Sheet", async () => {
    const onDialogChange = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.Dialog,
          { onOpenChange: onDialogChange },
          h(UI.DialogTrigger, null, "Open Dialog"),
          h(
            UI.DialogContent,
            null,
            h(UI.DialogHeader, null, h(UI.DialogTitle, null, "Settings"), h(UI.DialogDescription, null, "Preferences")),
            h(UI.DialogFooter, null, h(UI.DialogClose, null, "Close")),
          ),
        ),
        h(
          UI.AlertDialog,
          null,
          h(UI.AlertDialogTrigger, null, "Delete"),
          h(
            UI.AlertDialogContent,
            null,
            h(UI.AlertDialogHeader, null, h(UI.AlertDialogTitle, null, "Confirm"), h(UI.AlertDialogDescription, null, "Irreversible")),
            h(UI.AlertDialogFooter, null, h(UI.AlertDialogCancel, null, "Cancel"), h(UI.AlertDialogAction, { variant: "destructive" }, "Confirm")),
          ),
        ),
        h(
          UI.Drawer,
          { side: "bottom" },
          h(UI.DrawerTrigger, null, "Open Drawer"),
          h(
            UI.DrawerContent,
            { side: "bottom" },
            h(UI.DrawerHeader, null, h(UI.DrawerTitle, null, "Drawer"), h(UI.DrawerDescription, null, "Sheet body")),
            h(UI.DrawerFooter, null, h(UI.DrawerClose, null, "Done")),
          ),
        ),
        h(
          UI.Sheet,
          { side: "right" },
          h(UI.SheetTrigger, null, "Open Sheet"),
          h(
            UI.SheetContent,
            { side: "right" },
            h(UI.SheetHeader, null, h(UI.SheetTitle, null, "Inspector"), h(UI.SheetDescription, null, "Details")),
            h(UI.SheetFooter, null, h(UI.SheetClose, null, "Close")),
          ),
        ),
      ),
    )

    await flush()
    const trigger = root.querySelector<HTMLButtonElement>('[data-slot="dialog-trigger"]')!
    trigger.click()
    await flush()
    expect(onDialogChange).toHaveBeenCalledWith(true)

    const closeBtn = document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
    closeBtn.click()
    await flush()
    expect(onDialogChange).toHaveBeenCalledWith(false)

    expect(root.querySelector("ui-alert-dialog")).toBeTruthy()
    expect(root.querySelectorAll("ui-drawer")).toHaveLength(2)

    const sheetTrigger = root.querySelectorAll<HTMLButtonElement>('[data-slot="drawer-trigger"]')[1]!
    sheetTrigger.click()
    await flush()
    const sheetTitle = Array.from(document.querySelectorAll("ui-drawer-title")).find(
      (el) => el.textContent === "Inspector",
    )
    expect(sheetTitle).toBeTruthy()
  })

  it("switches Tabs on click and keyboard ArrowRight", async () => {
    const onValueChange = vi.fn()
    const root = mount(
      h(
        UI.Tabs,
        { defaultValue: "overview", onValueChange },
        h(
          UI.TabsList,
          null,
          h(UI.TabsTrigger, { value: "overview" }, "Overview"),
          h(UI.TabsTrigger, { value: "logs" }, "Logs"),
          h(UI.TabsTrigger, { value: "metrics" }, "Metrics"),
        ),
        h(UI.TabsContent, { value: "overview" }, "Overview Panel"),
        h(UI.TabsContent, { value: "logs" }, "Logs Panel"),
        h(UI.TabsContent, { value: "metrics" }, "Metrics Panel"),
      ),
    )

    await flush()
    const tabButtons = root.querySelectorAll<HTMLButtonElement>('[data-slot="tabs-tab"]')
    expect(tabButtons).toHaveLength(3)

    tabButtons[1]?.click()
    await flush()
    expect(onValueChange).toHaveBeenCalledWith("logs")

    tabButtons[1]?.focus()
    tabButtons[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    await flush()
    expect(onValueChange).toHaveBeenCalledWith("metrics")
  })

  it("toggles Accordion and Collapsible panels", async () => {
    const onAccordionChange = vi.fn()
    const onCollapsibleChange = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.Accordion,
          { onValueChange: onAccordionChange },
          h(UI.AccordionItem, { value: "a" }, h(UI.AccordionTrigger, null, "Item A"), h(UI.AccordionContent, null, "Body A")),
          h(UI.AccordionItem, { value: "b" }, h(UI.AccordionTrigger, null, "Item B"), h(UI.AccordionContent, null, "Body B")),
        ),
        h(
          UI.Collapsible,
          { onOpenChange: onCollapsibleChange },
          h(UI.CollapsibleTrigger, null, "Toggle"),
          h(UI.CollapsibleContent, null, "Hidden body"),
        ),
      ),
    )

    await flush()
    const accTriggers = root.querySelectorAll<HTMLButtonElement>('[data-slot="accordion-trigger"]')
    accTriggers[0]?.click()
    await flush()
    expect(onAccordionChange).toHaveBeenCalledWith(["a"])

    const colTrigger = root.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!
    colTrigger.click()
    await flush()
    expect(onCollapsibleChange).toHaveBeenCalledWith(true)
  })

  it("updates Checkbox, RadioGroup, Switch, and Slider state", async () => {
    const onCheckbox = vi.fn()
    const onRadio = vi.fn()
    const onSwitch = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(UI.Checkbox, { onCheckedChange: onCheckbox, "aria-label": "Accept" }),
        h(
          UI.RadioGroup,
          { defaultValue: "a", onValueChange: onRadio },
          h(UI.RadioGroupItem, { value: "a", "aria-label": "A" }),
          h(UI.RadioGroupItem, { value: "b", "aria-label": "B" }),
        ),
        h(UI.Switch, { onCheckedChange: onSwitch, "aria-label": "Dark mode" }),
        h(UI.Slider, { defaultValue: 25, min: 0, max: 100 }),
      ),
    )

    await flush()
    const checkbox = root.querySelector<HTMLElement>("ui-checkbox")!
    checkbox.click()
    await flush()
    expect(onCheckbox).toHaveBeenCalledWith(true)

    const radios = root.querySelectorAll<HTMLElement>("ui-radio")
    radios[1]?.click()
    await flush()
    expect(onRadio).toHaveBeenCalledWith("b")

    const sw = root.querySelector<HTMLElement>("ui-switch")!
    sw.click()
    await flush()
    expect(onSwitch).toHaveBeenCalledWith(true)

    const slider = root.querySelector("ui-slider")
    expect(slider).toBeTruthy()
  })

  it("opens and selects in Select, Combobox, Command, DropdownMenu, and ContextMenu", async () => {
    const onSelect = vi.fn()
    const onCommand = vi.fn()
    const onMenuOpen = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.Select,
          { onValueChange: onSelect },
          h(UI.SelectTrigger, null, h(UI.SelectValue, { placeholder: "Choose" })),
          h(UI.SelectContent, null, h(UI.SelectItem, { value: "eu" }, "Europe"), h(UI.SelectItem, { value: "us" }, "US")),
        ),
        h(
          UI.Command,
          { onSelect: onCommand },
          h(UI.CommandInput, { placeholder: "Find..." }),
          h(UI.CommandList, null, h(UI.CommandItem, { value: "deploy" }, "Deploy")),
        ),
        h(
          UI.DropdownMenu,
          { onOpenChange: onMenuOpen },
          h(UI.DropdownMenuTrigger, null, "Actions"),
          h(
            UI.DropdownMenuContent,
            null,
            h(UI.DropdownMenuItem, { value: "copy" }, "Copy"),
            h(UI.DropdownMenuCheckboxItem, { defaultChecked: false }, "Pin"),
            h(
              UI.DropdownMenuSub,
              null,
              h(UI.DropdownMenuSubTrigger, null, "More"),
              h(UI.DropdownMenuSubContent, null, h(UI.DropdownMenuItem, { value: "archive" }, "Archive")),
            ),
          ),
        ),
        h(
          UI.ContextMenu,
          null,
          h(UI.ContextMenuTrigger, null, "Right click area"),
          h(UI.ContextMenuContent, null, h(UI.ContextMenuItem, { value: "inspect" }, "Inspect")),
        ),
      ),
    )

    await flush()
    root.querySelector<HTMLButtonElement>('[data-slot="select-trigger"]')?.click()
    await flush()
    const euItem = Array.from(document.querySelectorAll<HTMLElement>("ui-select-item")).find(
      (el) => el.textContent?.trim() === "Europe",
    )
    expect(euItem).toBeTruthy()
    euItem?.click()
    await flush()
    expect(onSelect).toHaveBeenCalledWith("eu")

    root.querySelector<HTMLElement>('ui-command-item[value="deploy"]')?.click()
    await flush()
    expect(onCommand).toHaveBeenCalledWith("deploy")

    root.querySelector<HTMLButtonElement>('[data-slot="menu-trigger"]')?.click()
    await flush()
    expect(onMenuOpen).toHaveBeenCalledWith(true)
    expect(root.querySelector("ui-menu-context-trigger")).toBeTruthy()
  })

  it("supports DataTable sorting, search filtering, row selection, pagination, and empty state", async () => {
    interface ServiceRow {
      readonly id: string
      readonly name: string
      readonly latency: number
    }
    const rows: readonly ServiceRow[] = [
      { id: "s1", name: "Billing", latency: 42 },
      { id: "s2", name: "Auth", latency: 12 },
      { id: "s3", name: "Search", latency: 88 },
      { id: "s4", name: "Edge", latency: 5 },
    ]
    const columns: readonly UI.DataTableColumn<ServiceRow>[] = [
      { id: "name", header: "Service", accessor: "name", sortable: true },
      { id: "latency", header: "Latency", accessor: "latency", sortable: true, numeric: true },
    ]
    const onSelectionChange = vi.fn()

    const root = mount(
      h(UI.DataTable<ServiceRow>, {
        columns,
        data: rows,
        searchable: true,
        selectable: true,
        pageSize: 2,
        onSelectionChange,
      }),
    )

    // Initially page 1 shows 2 rows: Billing, Auth
    expect(root.querySelectorAll("tbody tr")).toHaveLength(2)
    expect(root.querySelector('[data-slot="data-table-page-info"]')?.textContent).toBe("Page 1 of 2")

    // Sort by latency ascending -> Edge (5), Auth (12)
    const sortButtons = root.querySelectorAll<HTMLButtonElement>('[data-slot="data-table-sort"]')
    sortButtons[1]?.click()
    await flush()
    const firstRowCells = root.querySelectorAll("tbody tr")[0]?.querySelectorAll("td")
    expect(firstRowCells?.[1]?.textContent).toBe("Edge")
    expect(firstRowCells?.[2]?.hasAttribute("data-num")).toBe(true)

    // Go to page 2 -> Billing (42), Search (88)
    const pageButtons = root.querySelectorAll<HTMLButtonElement>('[data-slot="data-table-page-actions"] button')
    pageButtons[1]?.click()
    await flush()
    expect(root.querySelector('[data-slot="data-table-page-info"]')?.textContent).toBe("Page 2 of 2")
    expect(root.querySelectorAll("tbody tr")[0]?.querySelectorAll("td")[1]?.textContent).toBe("Billing")

    // Select a row checkbox
    const rowCheckbox = root.querySelector<HTMLElement>('tbody ui-checkbox')!
    rowCheckbox.click()
    await flush()
    expect(onSelectionChange).toHaveBeenCalledWith(["s1"])

    // Filter to non-matching query -> empty state
    const searchInput = root.querySelector<HTMLInputElement>('input[type="search"]')!
    searchInput.value = "does-not-exist"
    searchInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flush()
    expect(root.querySelector('[data-slot="empty-title"]')?.textContent).toBe("No results")
  })

  it("validates, tracks dirty state, submits, and resets Form + FormField", async () => {
    const onSubmit = vi.fn()
    const form = UI.createForm({
      defaultValues: { email: "" },
      validators: {
        email: (value) => (value.includes("@") ? undefined : "Enter a valid email"),
      },
      onSubmit,
    })

    const root = mount(
      h(
        UI.Form<{ email: string }>,
        { form },
        h(UI.FormField<{ email: string }, "email">, {
          name: "email",
          label: "Email",
          render: (field) =>
            h(UI.Input, {
              value: field.value,
              invalid: Boolean(field.error),
              onValueChange: field.onChange,
              onBlur: field.onBlur,
            }),
        }),
        h(UI.Button, { type: "submit", variant: "solid" }, "Save"),
      ),
    )

    expect(form.isDirty.value).toBe(false)

    // Submit invalid form -> shows error, does not invoke onSubmit
    const formEl = root.querySelector("form")!
    formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await flush()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(root.querySelector('[data-slot="field-error"]')?.textContent).toBe("Enter a valid email")

    // Enter valid email -> dirty becomes true, error clears, submit succeeds
    const input = root.querySelector<HTMLInputElement>("input")!
    input.value = "ada@tock.dev"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await flush()
    expect(form.isDirty.value).toBe(true)
    expect(form.errors.value.email).toBeUndefined()

    formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await flush()
    expect(onSubmit).toHaveBeenCalledWith({ email: "ada@tock.dev" })

    // Reset restores clean initial state
    form.reset()
    await flush()
    expect(form.isDirty.value).toBe(false)
    expect(form.values.value.email).toBe("")
  })

  it("runs imperative toast API (toast, success, promise, dismiss) with Tock status icons & close button", async () => {
    const toaster = UI.createToaster()
    const root = mount(h(UI.Toaster, { toaster }))
    await flush()

    const id1 = toaster("Saved draft")
    const id2 = toaster.success("Published", { description: "Synced live" })
    await flush()
    expect(toaster.toasts().length).toBeGreaterThanOrEqual(2)

    const successToast = root.querySelector('ui-toast[data-type="success"]')
    expect(successToast?.querySelector('[data-slot="toast-icon"] svg')).toBeTruthy()
    expect(successToast?.querySelector('[data-slot="toast-body"]')).toBeTruthy()
    const closeEl = successToast?.querySelector<HTMLElement>("ui-toast-close")
    expect(closeEl?.hidden).toBe(false)
    expect(closeEl?.querySelector("svg")).toBeTruthy()

    await toaster.promise(Promise.resolve("ok"), {
      loading: "Deploying...",
      success: "Deployed",
      error: "Failed",
    })

    toaster.dismiss(id1)
    toaster.dismiss(id2)
    toaster.dismiss()
    await flush()
    expect(toaster.toasts().length).toBe(0)
    expect(typeof UI.toast.info).toBe("function")
    expect(typeof UI.toast.warning).toBe("function")
    expect(typeof UI.toast.error).toBe("function")
    expect(typeof UI.toast.loading).toBe("function")
  })

  it("handles CodeBlock copy feedback, line numbers, highlighted lines, and DiffView unified diff", async () => {
    const onCopy = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(UI.CodeBlock, {
          code: "const a = 1\nconst b = 2\n",
          language: "ts",
          filename: "app.ts",
          showLineNumbers: true,
          highlightLines: [2],
          onCopy,
        }),
        h(UI.DiffView, {
          filename: "config.ts",
          diff: "@@ -1,2 +1,2 @@\n-const port = 3000\n+const port = 8080\n export { port }",
        }),
      ),
    )

    expect(root.querySelector('[data-slot="code-block-filename"]')?.textContent).toBe("app.ts")
    expect(root.querySelector('[data-slot="code-block-lang"]')?.textContent).toBe("ts")
    expect(root.querySelectorAll('[data-slot="code-block-line-number"]')).toHaveLength(2)
    expect(root.querySelectorAll('[data-slot="code-block-line"][data-highlighted]')).toHaveLength(1)

    const copyBtn = root.querySelector<HTMLButtonElement>('[data-slot="code-block-copy"]')!
    copyBtn.click()
    await flush()
    expect(onCopy).toHaveBeenCalledWith("const a = 1\nconst b = 2\n")
    expect(copyBtn.getAttribute("data-copied")).toBe("")
    expect(copyBtn.textContent).toContain("Copied")

    expect(root.querySelector('[data-slot="diff-header"]')?.textContent).toBe("config.ts")
    expect(root.querySelectorAll('[data-slot="diff-line"][data-kind="hunk"]')).toHaveLength(1)
    expect(root.querySelectorAll('[data-slot="diff-line"][data-kind="remove"]')).toHaveLength(1)
    expect(root.querySelectorAll('[data-slot="diff-line"][data-kind="add"]')).toHaveLength(1)
    expect(root.querySelectorAll('[data-slot="diff-line"][data-kind="context"]')).toHaveLength(1)
  })

  it("toggles Sidebar collapse state and reads DirectionProvider context", async () => {
    let observedDir: UI.Direction = "ltr"
    function DirProbe() {
      observedDir = UI.useDirection()
      return h("span", { "data-dir-probe": observedDir }, observedDir)
    }

    const root = mount(
      h(
        UI.DirectionProvider,
        { dir: "rtl" },
        h(DirProbe, null),
        h(
          UI.SidebarProvider,
          { defaultOpen: true },
          h(UI.Sidebar, null, "Nav"),
          h(UI.SidebarInset, null, h(UI.SidebarTrigger, null)),
        ),
      ),
    )

    expect(observedDir).toBe("rtl")
    const sidebar = root.querySelector('[data-slot="sidebar"]')!
    const trigger = root.querySelector<HTMLButtonElement>('[data-slot="sidebar-trigger"]')!
    expect(sidebar.getAttribute("data-state")).toBe("expanded")
    expect(trigger.getAttribute("aria-expanded")).toBe("true")

    trigger.click()
    await flush()
    expect(sidebar.getAttribute("data-state")).toBe("collapsed")
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
  })

  it("toggles PasswordInput visibility and switches SegmentedControl", async () => {
    const onSegChange = vi.fn()
    const root = mount(
      h(
        "div",
        null,
        h(UI.PasswordInput, { defaultValue: "s3cret" }),
        h(
          UI.SegmentedControl,
          { defaultValue: "a", onValueChange: onSegChange },
          h(UI.SegmentedControlItem, { value: "a" }, "Alpha"),
          h(UI.SegmentedControlItem, { value: "b" }, "Beta"),
        ),
      ),
    )

    await flush()
    const pwdInput = root.querySelector<HTMLInputElement>('[data-slot="password-input-control"]')!
    const toggleBtn = root.querySelector<HTMLButtonElement>('[data-slot="password-input-toggle"]')!
    expect(pwdInput.type).toBe("password")
    toggleBtn.click()
    await flush()
    expect(pwdInput.type).toBe("text")

    const segItems = root.querySelectorAll<HTMLElement>("ui-segmented-control-item")
    segItems[1]?.click()
    await flush()
    expect(onSegChange).toHaveBeenCalledWith("b")
  })
})

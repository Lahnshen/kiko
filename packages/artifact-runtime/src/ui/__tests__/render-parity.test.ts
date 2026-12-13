import "./_test-dom.js"
import "../../register-ui-sdk.js"
import { Copy01Icon, Search01Icon } from "@hugeicons/core-free-icons"
import { h, render, type ComponentChildren } from "preact"
import { afterEach, describe, expect, it } from "vitest"
import * as UI from "../index.js"

const containers: HTMLElement[] = []

function mount(vnode: ComponentChildren): HTMLElement {
  const el = document.createElement("div")
  document.body.appendChild(el)
  containers.push(el)
  render(vnode, el)
  return el
}

afterEach(() => {
  while (containers.length > 0) {
    const el = containers.pop()!
    render(null, el)
    el.remove()
  }
})

describe("@tock/ui render, custom-element, data-slot, and ARIA parity", () => {
  it("renders typography, icon, kbd, and separator primitives with proper slots and roles", () => {
    const root = mount(
      h(
        "div",
        null,
        h(UI.Heading, { level: 1 }, "Title"),
        h(UI.Heading, { level: 3 }, "Subheading"),
        h(UI.Text, { size: "sm", tone: "secondary", tabular: true }, "123.45"),
        h(UI.Lead, null, "Lead copy"),
        h(UI.Muted, null, "Muted hint"),
        h(UI.InlineCode, null, "const x = 1"),
        h(UI.Blockquote, null, "Quoted text"),
        h(UI.List, { ordered: true }, h("li", null, "One")),
        h(UI.KbdGroup, null, h(UI.Kbd, null, "⌘"), h(UI.Kbd, null, "K")),
        h(UI.Separator, { orientation: "horizontal" }),
        h(UI.Icon, { icon: Copy01Icon, size: 18 }),
        h(UI.Icon, { icon: Search01Icon, "aria-label": "Search" }),
      ),
    )

    expect(root.querySelector('h1[data-slot="heading"]')?.textContent).toBe("Title")
    expect(root.querySelector('h3[data-slot="heading"]')?.getAttribute("data-level")).toBe("3")
    expect(root.querySelector('[data-slot="text"]')?.classList.contains("yk-num")).toBe(true)
    expect(root.querySelector('[data-slot="lead"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="muted"]')).toBeTruthy()
    expect(root.querySelector('code[data-slot="inline-code"]')).toBeTruthy()
    expect(root.querySelector('blockquote[data-slot="blockquote"]')).toBeTruthy()
    expect(root.querySelector('ol[data-slot="list"]')).toBeTruthy()
    expect(root.querySelectorAll('kbd[data-slot="kbd"]')).toHaveLength(2)
    expect(root.querySelector('[data-slot="kbd-group"]')).toBeTruthy()
    expect(root.querySelector('ui-separator[role="separator"]')).toBeTruthy()

    const icons = root.querySelectorAll('svg[data-slot="icon"]')
    expect(icons).toHaveLength(2)
    expect(icons[0]?.getAttribute("aria-hidden")).toBe("true")
    expect(icons[0]?.querySelectorAll("path").length).toBeGreaterThan(0)
    expect(icons[1]?.getAttribute("role")).toBe("img")
    expect(icons[1]?.getAttribute("aria-label")).toBe("Search")
  })

  it("renders actions, button groups, toggles, and feedback components", () => {
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.ButtonGroup,
          null,
          h(UI.Button, { variant: "solid", size: "sm" }, "Save"),
          h(UI.ButtonGroupSeparator, null),
          h(UI.ButtonGroupText, null, "Draft"),
          h(UI.Button, { variant: "destructive", size: "xs" }, "Delete"),
        ),
        h(
          UI.ToggleGroup,
          { defaultValue: "bold" },
          h(UI.ToggleGroupItem, { value: "bold" }, "B"),
          h(UI.ToggleGroupItem, { value: "italic" }, "I"),
        ),
        h(UI.Toggle, { defaultPressed: true }, "Pin"),
        h(
          UI.Alert,
          { variant: "warning" },
          h(UI.AlertTitle, null, "Rate limit"),
          h(UI.AlertDescription, null, "Approaching quota"),
          h(UI.AlertAction, null, h(UI.Button, { size: "xs" }, "Upgrade")),
        ),
        h(UI.Badge, { variant: "success" }, "Live"),
        h(UI.Marker, { tone: "info", label: "Syncing" }),
        h(
          UI.Empty,
          null,
          h(UI.EmptyHeader, null, h(UI.EmptyMedia, null, "!"), h(UI.EmptyTitle, null, "Nothing yet")),
          h(UI.EmptyDescription, null, "Create an item to begin."),
          h(UI.EmptyContent, null, h(UI.Button, null, "Create")),
        ),
        h(UI.Progress, { value: 64, label: "Upload", showValue: true }),
        h(UI.Skeleton, { width: 120, height: 16 }),
        h(UI.Spinner, { variant: "bar", label: "Syncing data" }),
        h(UI.Toaster, { position: "bottom-end" }),
      ),
    )

    expect(root.querySelector("ui-button")).toBeTruthy()
    expect(root.querySelector('[data-slot="button-group"][role="group"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="button-group-text"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="button-group-separator"][role="separator"]')).toBeTruthy()
    expect(root.querySelector("ui-toggle-group")).toBeTruthy()
    expect(root.querySelectorAll("ui-toggle").length).toBe(3)
    expect(root.querySelector('[data-slot="alert"][role="alert"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="alert-title"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="alert-description"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="alert-action"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="badge"][data-variant="success"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="marker"][data-tone="info"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="empty-title"]')?.textContent).toBe("Nothing yet")
    expect(root.querySelector("ui-progress")).toBeTruthy()
    expect(root.querySelector('[data-slot="skeleton"][aria-hidden="true"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="spinner"][role="status"]')).toBeTruthy()
    expect(root.querySelector("ui-toast-region")).toBeTruthy()
  })

  it("renders layout primitives: aspect ratio, avatar, card, item, resizable, scroll area, sidebar, direction", () => {
    const root = mount(
      h(
        UI.DirectionProvider,
        { dir: "rtl" },
        h(
          UI.SidebarProvider,
          null,
          h(
            UI.Sidebar,
            null,
            h(UI.SidebarHeader, null, "Header"),
            h(
              UI.SidebarContent,
              null,
              h(
                UI.SidebarGroup,
                null,
                h(UI.SidebarGroupLabel, null, "Main"),
                h(
                  UI.SidebarMenu,
                  null,
                  h(UI.SidebarMenuItem, null, h(UI.SidebarMenuButton, { isActive: true }, "Home")),
                ),
              ),
            ),
            h(UI.SidebarFooter, null, "Footer"),
          ),
          h(
            UI.SidebarInset,
            null,
            h(UI.SidebarTrigger, null),
            h(UI.AspectRatio, { ratio: 4 / 3 }, h("div", null, "Media")),
            h(
              UI.AvatarGroup,
              null,
              h(
                UI.Avatar,
                null,
                h(UI.AvatarImage, { src: "https://example.invalid/a.png", alt: "Ada" }),
                h(UI.AvatarFallback, null, "AL"),
                h(UI.AvatarBadge, { tone: "success" }),
              ),
            ),
            h(
              UI.Card,
              null,
              h(
                UI.CardHeader,
                null,
                h(UI.CardTitle, null, "Card Title"),
                h(UI.CardDescription, null, "Card Description"),
                h(UI.CardAction, null, "Action"),
              ),
              h(UI.CardContent, null, "Body"),
              h(UI.CardFooter, null, "Footer"),
            ),
            h(
              UI.ItemGroup,
              null,
              h(
                UI.Item,
                { interactive: true, selected: true },
                h(UI.ItemMedia, null, "*"),
                h(UI.ItemContent, null, h(UI.ItemTitle, null, "Item"), h(UI.ItemDescription, null, "Desc")),
                h(UI.ItemActions, null, "Edit"),
                h(UI.ItemFooter, null, "Meta"),
              ),
              h(UI.ItemSeparator, null),
            ),
            h(
              UI.ResizablePanelGroup,
              { direction: "horizontal" },
              h(UI.ResizablePanel, { defaultSize: 50 }, "Left"),
              h(UI.ResizableHandle, { withHandle: true }),
              h(UI.ResizablePanel, { defaultSize: 50 }, "Right"),
            ),
            h(UI.ScrollArea, { orientation: "both" }, h("div", null, "Scrollable")),
          ),
        ),
      ),
    )

    expect(root.querySelector('[data-slot="direction-provider"][dir="rtl"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="sidebar"][data-state="expanded"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="sidebar-menu-button"][aria-current="page"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="aspect-ratio"]')).toBeTruthy()
    expect(root.querySelector("ui-avatar")).toBeTruthy()
    expect(root.querySelector("ui-avatar-fallback")).toBeTruthy()
    expect(root.querySelector('[data-slot="avatar-badge"][data-tone="success"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="card-title"]')?.textContent).toBe("Card Title")
    expect(root.querySelector('[data-slot="item-group"][role="list"]')).toBeTruthy()
    expect(root.querySelector("ui-resizable")).toBeTruthy()
    expect(root.querySelector("ui-resizable-handle")).toBeTruthy()
    expect(root.querySelector("ui-scroll-area")).toBeTruthy()
  })

  it("renders disclosure, forms, pickers, overlays, navigation, and data display components", () => {
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.Accordion,
          { defaultValue: "a" },
          h(UI.AccordionItem, { value: "a" }, h(UI.AccordionTrigger, null, "Q1"), h(UI.AccordionContent, null, "A1")),
        ),
        h(
          UI.Collapsible,
          null,
          h(UI.CollapsibleTrigger, null, "More"),
          h(UI.CollapsibleContent, null, "Details"),
        ),
        h(
          UI.Tabs,
          { defaultValue: "one" },
          h(UI.TabsList, null, h(UI.TabsTrigger, { value: "one" }, "One"), h(UI.TabsTrigger, { value: "two" }, "Two")),
          h(UI.TabsContent, { value: "one" }, "Panel 1"),
          h(UI.TabsContent, { value: "two" }, "Panel 2"),
        ),
        h(
          UI.Carousel,
          null,
          h(UI.CarouselContent, null, h(UI.CarouselItem, null, "Slide 1"), h(UI.CarouselItem, null, "Slide 2")),
          h(UI.CarouselPrevious, null),
          h(UI.CarouselNext, null),
          h(UI.CarouselIndicators, { count: 2 }),
        ),
        h(
          UI.FieldSet,
          null,
          h(UI.FieldLegend, null, "Profile"),
          h(
            UI.FieldGroup,
            null,
            h(
              UI.Field,
              null,
              h(UI.FieldLabel, { htmlFor: "name" }, "Name"),
              h(UI.Input, { id: "name", placeholder: "Ada" }),
              h(UI.FieldDescription, null, "Public handle"),
              h(UI.FieldError, null, "Required"),
            ),
            h(UI.FieldSeparator, null),
            h(UI.Label, { htmlFor: "bio" }, "Bio"),
            h(UI.Textarea, { id: "bio", rows: 3 }),
            h(
              UI.InputGroup,
              null,
              h(UI.InputGroupAddon, null, h(UI.InputGroupText, null, "https://")),
              h(UI.InputGroupInput, { placeholder: "tock.dev" }),
              h(UI.InputGroupButton, null, "Go"),
            ),
            h(UI.InputGroup, null, h(UI.InputGroupTextarea, { placeholder: "Notes" })),
            h(
              UI.InputOTP,
              { maxLength: 4 },
              h(UI.InputOTPGroup, null, h(UI.InputOTPSlot, { index: 0 }), h(UI.InputOTPSlot, { index: 1 })),
              h(UI.InputOTPSeparator, null),
              h(UI.InputOTPGroup, null, h(UI.InputOTPSlot, { index: 2 }), h(UI.InputOTPSlot, { index: 3 })),
            ),
            h(UI.CheckboxGroup, null, h(UI.Checkbox, { value: "a" })),
            h(UI.RadioGroup, { defaultValue: "r1" }, h(UI.RadioGroupItem, { value: "r1" })),
            h(UI.Switch, { defaultChecked: true }),
            h(UI.Slider, { defaultValue: 40, showValue: true }),
            h(
              UI.NativeSelect,
              { defaultValue: "us" },
              h(UI.NativeSelectOptGroup, { label: "North America" }, h(UI.NativeSelectOption, { value: "us" }, "US")),
            ),
            h(UI.Attachment, null, h(UI.AttachmentDropzone, null, "Drop"), h(UI.AttachmentList, null)),
          ),
        ),
        h(
          UI.Select,
          { defaultValue: "s1" },
          h(UI.SelectTrigger, null, h(UI.SelectValue, { placeholder: "Pick" })),
          h(
            UI.SelectContent,
            null,
            h(UI.SelectGroup, null, h(UI.SelectLabel, null, "Group"), h(UI.SelectItem, { value: "s1" }, "Item 1")),
            h(UI.SelectSeparator, null),
          ),
        ),
        h(
          UI.Combobox,
          null,
          h(UI.ComboboxChips, null, h(UI.ComboboxChip, { value: "a" }, "Alpha")),
          h(UI.ComboboxInput, { placeholder: "Search" }),
          h(UI.ComboboxTrigger, null),
          h(
            UI.ComboboxContent,
            null,
            h(
              UI.ComboboxList,
              null,
              h(UI.ComboboxGroup, null, h(UI.ComboboxLabel, null, "Items"), h(UI.ComboboxItem, { value: "a" }, "Alpha")),
              h(UI.ComboboxSeparator, null),
              h(UI.ComboboxEmpty, null, "None"),
            ),
          ),
        ),
        h(
          UI.Command,
          null,
          h(UI.CommandInput, null),
          h(
            UI.CommandList,
            null,
            h(UI.CommandEmpty, null, "No matches"),
            h(
              UI.CommandGroup,
              { heading: "Actions" },
              h(UI.CommandItem, { value: "run" }, "Run", h(UI.CommandShortcut, null, "⌘R")),
            ),
            h(UI.CommandSeparator, null),
          ),
        ),
        h(UI.CommandDialog, { title: "Quick Jump" }, h(UI.CommandInput, null)),
        h(UI.Calendar, null),
        h(
          UI.DatePicker,
          null,
          h(UI.DatePickerTrigger, null, "Date"),
          h(UI.DatePickerContent, null, h(UI.DatePickerPreset, { value: "today" }, "Today")),
        ),
        h(
          UI.Breadcrumb,
          null,
          h(
            UI.BreadcrumbList,
            null,
            h(UI.BreadcrumbItem, null, h(UI.BreadcrumbLink, { href: "#home" }, "Home")),
            h(UI.BreadcrumbSeparator, null),
            h(UI.BreadcrumbItem, null, h(UI.BreadcrumbEllipsis, null)),
            h(UI.BreadcrumbSeparator, null),
            h(UI.BreadcrumbItem, null, h(UI.BreadcrumbPage, null, "Artifacts")),
          ),
        ),
        h(
          UI.Menubar,
          null,
          h(
            UI.MenubarMenu,
            null,
            h(UI.MenubarTrigger, null, "File"),
            h(
              UI.MenubarContent,
              null,
              h(UI.MenubarItem, null, "New", h(UI.MenubarShortcut, null, "⌘N")),
              h(UI.MenubarCheckboxItem, { defaultChecked: true }, "Autosave"),
              h(UI.MenubarSeparator, null),
              h(UI.MenubarRadioGroup, { defaultValue: "a" }, h(UI.MenubarRadioItem, { value: "a" }, "A")),
            ),
          ),
        ),
        h(
          UI.NavigationMenu,
          null,
          h(
            UI.NavigationMenuList,
            null,
            h(
              UI.NavigationMenuItem,
              { value: "docs" },
              h(UI.NavigationMenuTrigger, null, "Docs"),
              h(UI.NavigationMenuContent, null, h(UI.NavigationMenuLink, { href: "#intro", active: true }, "Intro")),
            ),
          ),
          h(UI.NavigationMenuViewport, null),
        ),
        h(
          UI.Pagination,
          { count: 5, defaultPage: 1 },
          h(
            UI.PaginationContent,
            null,
            h(UI.PaginationItem, null, h(UI.PaginationPrevious, null)),
            h(UI.PaginationItem, null, h(UI.PaginationLink, { page: 1, isActive: true }, "1")),
            h(UI.PaginationItem, null, h(UI.PaginationEllipsis, null)),
            h(UI.PaginationItem, null, h(UI.PaginationNext, null)),
          ),
        ),
        h(
          UI.Table,
          null,
          h(UI.TableCaption, null, "Metrics"),
          h(UI.TableHeader, null, h(UI.TableRow, null, h(UI.TableHead, { numeric: true }, "Latency"))),
          h(UI.TableBody, null, h(UI.TableRow, { selected: true }, h(UI.TableCell, { numeric: true }, "12ms"))),
          h(UI.TableFooter, null, h(UI.TableRow, null, h(UI.TableCell, null, "Total"))),
        ),
        h(UI.MetricGrid, null, h(UI.Metric, { label: "Uptime", value: "99.98%", delta: "+0.02%", tone: "success", changed: true, hint: "30d" })),
      ),
    )

    expect(root.querySelector("ui-accordion")).toBeTruthy()
    expect(root.querySelector("ui-collapsible")).toBeTruthy()
    expect(root.querySelector("ui-tabs")).toBeTruthy()
    expect(root.querySelector("ui-tabs-indicator")).toBeTruthy()
    expect(root.querySelector("ui-carousel")).toBeTruthy()
    expect(root.querySelector("ui-field")).toBeTruthy()
    expect(root.querySelector("ui-input")).toBeTruthy()
    expect(root.querySelector("ui-textarea")).toBeTruthy()
    expect(root.querySelector("ui-otp-input")).toBeTruthy()
    expect(root.querySelector("ui-checkbox")).toBeTruthy()
    expect(root.querySelector("ui-radio-group")).toBeTruthy()
    expect(root.querySelector("ui-switch")).toBeTruthy()
    expect(root.querySelector("ui-slider")).toBeTruthy()
    expect(root.querySelector('select[data-slot="native-select"]')).toBeTruthy()
    expect(root.querySelector("ui-file-input")).toBeTruthy()
    expect(root.querySelector("ui-select")).toBeTruthy()
    expect(root.querySelector("ui-combobox")).toBeTruthy()
    expect(root.querySelector("ui-command")).toBeTruthy()
    expect(root.querySelector("ui-calendar")).toBeTruthy()
    expect(root.querySelector("ui-date-picker")).toBeTruthy()
    expect(root.querySelector('nav[data-slot="breadcrumb"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="breadcrumb-page"][aria-current="page"]')).toBeTruthy()
    expect(root.querySelector("ui-menubar")).toBeTruthy()
    expect(root.querySelector("ui-navigation-menu")).toBeTruthy()
    expect(root.querySelector("ui-pagination")).toBeTruthy()
    expect(root.querySelector('table[data-slot="table"]')).toBeTruthy()
    expect(root.querySelector('[data-slot="metric"].yk-changed')).toBeTruthy()
  })

  it("renders all 18 extra @ui-sdk/web components with underlying custom elements", () => {
    const root = mount(
      h(
        "div",
        null,
        h(
          UI.SegmentedControl,
          { defaultValue: "day" },
          h(UI.SegmentedControlItem, { value: "day" }, "Day"),
          h(UI.SegmentedControlItem, { value: "week" }, "Week"),
        ),
        h(UI.NumberInput, { defaultValue: 5, min: 0, max: 10 }),
        h(UI.PasswordInput, { placeholder: "Secret" }),
        h(UI.DateInput, { defaultValue: "2026-12-13" }),
        h(UI.TimeInput, { defaultValue: "09:30" }),
        h(
          UI.Autocomplete,
          null,
          h(UI.AutocompleteInput, { placeholder: "City" }),
          h(UI.AutocompleteContent, null, h(UI.AutocompleteList, null, h(UI.AutocompleteItem, { value: "nyc" }, "NYC"), h(UI.AutocompleteEmpty, null, "None"))),
        ),
        h(UI.TokenInput, { defaultValue: ["alpha"] }, h(UI.TokenInputToken, { value: "alpha" }, "alpha")),
        h(UI.FileInput, null, h(UI.FileInputTrigger, null), h(UI.FileInputDropzone, null), h(UI.FileInputList, null, h(UI.FileInputItem, null, "a.txt"))),
        h(UI.Meter, { value: 72, label: "CPU", showValue: true, tone: "warning" }),
        h(UI.Rating, { defaultValue: 4, max: 5 }),
        h(UI.ColorPicker, { defaultValue: "#8A7CC0", swatches: ["#8A7CC0", "#4CC38A"] }),
        h(UI.ImageCropper, { src: "https://example.invalid/pic.png", alt: "Sample" }),
        h(
          UI.Listbox,
          { defaultValue: "a" },
          h(UI.ListboxGroup, null, h(UI.ListboxGroupLabel, null, "Group"), h(UI.ListboxItem, { value: "a" }, "Alpha")),
          h(UI.ListboxSeparator, null),
        ),
        h(UI.Tree, null, h(UI.TreeItem, { value: "src", label: "src" }, h(UI.TreeGroup, null, h(UI.TreeItem, { value: "index", label: "index.ts" })))),
        h(
          UI.Timeline,
          null,
          h(
            UI.TimelineItem,
            { status: "complete" },
            h(UI.TimelineMarker, { status: "complete" }),
            h(UI.TimelineConnector, { complete: true }),
            h(UI.TimelineTime, null, "08:00"),
            h(UI.TimelineTitle, null, "Built"),
            h(UI.TimelineDescription, null, "Bundle compiled"),
          ),
        ),
        h(
          UI.Waterfall,
          { min: 0, max: 100 },
          h(UI.WaterfallAxis, null, h(UI.WaterfallTick, { value: 0 }, "0ms"), h(UI.WaterfallTick, { value: 100 }, "100ms")),
          h(UI.WaterfallRow, { value: "dns" }, h(UI.WaterfallRowHeader, null, "DNS"), h(UI.WaterfallBar, { start: 0, end: 25 })),
        ),
        h(
          UI.Toolbar,
          null,
          h(UI.ToolbarGroup, null, h(UI.ToolbarButton, null, "Bold")),
          h(UI.ToolbarSeparator, null),
          h(UI.ToolbarLink, { href: "#help" }, "Help"),
        ),
        h(
          UI.TriggerMenu,
          { trigger: "@" },
          h(UI.TriggerMenuInput, { placeholder: "Mention..." }),
          h(UI.TriggerMenuContent, null, h(UI.TriggerMenuList, null, h(UI.TriggerMenuItem, { value: "ada" }, "Ada"), h(UI.TriggerMenuEmpty, null, "None"))),
        ),
      ),
    )

    for (const tag of [
      "ui-segmented-control",
      "ui-number-input",
      "ui-password-input",
      "ui-date-input",
      "ui-time-input",
      "ui-autocomplete",
      "ui-token-input",
      "ui-file-input",
      "ui-meter",
      "ui-rating",
      "ui-color-picker",
      "ui-image-cropper",
      "ui-listbox",
      "ui-tree",
      "ui-timeline",
      "ui-waterfall",
      "ui-toolbar",
      "ui-trigger-menu",
    ]) {
      expect(root.querySelector(tag), `expected ${tag}`).toBeTruthy()
    }
  })
})

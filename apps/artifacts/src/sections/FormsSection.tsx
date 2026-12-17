import { useState } from "react";
import {
  Autocomplete,
  Button,
  ButtonGroup,
  Calendar,
  Checkbox,
  CheckboxGroup,
  ChoiceGroup,
  Choicebox,
  Combobox,
  CopyButton,
  DatePicker,
  Field,
  Fieldset,
  Grid,
  Inline,
  Menu,
  NativeSelect,
  NumberField,
  OtpField,
  RadioGroup,
  Select,
  Slider,
  SplitButton,
  Stack,
  Switch,
  TextInput,
  Textarea,
  VerificationCode,
} from "@tempoxyz/ds";
import { Plus, Search } from "@tempoxyz/ds/icons";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

const FRAMEWORKS = ["Product Mode", "Document Mode", "Server Router", "MCP Server", "Cron Job"];
const REGIONS = ["us-east", "eu-west", "ap-south", "global-edge"];

export function FormsSection() {
  const [text, setText] = useState("Weekly launch tracker");
  const [notes, setNotes] = useState("Built with @tempoxyz/ds form primitives.");
  const [selectedDate, setSelectedDate] = useState<Date | null>(new Date());
  const [pickerDate, setPickerDate] = useState<Date | null>(new Date());
  const [sliderVal, setSliderVal] = useState(40);
  const [switchOn, setSwitchOn] = useState(true);
  const [otp, setOtp] = useState("");
  const [splitMsg, setSplitMsg] = useState("Ready");

  return (
    <Stack gap="24">
      <SectionIntro
        title="Forms & Inputs"
        badge="23 TDS Controls"
        description="Every interactive button, text input, picker, toggle, date control, and field group in @tempoxyz/ds — rendered live using exact compound component parts."
      />

      <Grid fit="large" gap="16">
        <DemoCard
          title="Button, ButtonGroup, SplitButton & CopyButton"
          tag="<Button> / <ButtonGroup> / <SplitButton> / <CopyButton>"
          snippet={`<Button variant="primary">Publish</Button>`}
        >
          <Stack gap="12">
            <Inline gap="8" wrap align="center">
              <Button>Primary</Button>
              <Button variant="secondary">Secondary</Button>
              <Button variant="tertiary">Tertiary</Button>
              <Button variant="danger">Danger</Button>
              <Button size="small">Small</Button>
              <Button loading>Saving</Button>
              <Button shape="icon" aria-label="Add item">
                <Plus />
              </Button>
              <CopyButton aria-label="Copy URL" value="https://artifacts.kiko.works" />
            </Inline>
            <Inline gap="12" wrap align="center">
              <ButtonGroup>
                <Button variant="secondary" size="small">
                  Cancel
                </Button>
                <Button size="small">Confirm</Button>
              </ButtonGroup>
              <SplitButton.Root aria-label="Deploy options" variant="secondary" size="small">
                <SplitButton.Action onClick={() => setSplitMsg("Deployed!")}>
                  Deploy ({splitMsg})
                </SplitButton.Action>
                <Menu.Root>
                  <SplitButton.Trigger aria-label="More deploy actions" />
                  <Menu.Popup align="end">
                    <Menu.Item onClick={() => setSplitMsg("Preview created")}>
                      Deploy preview
                    </Menu.Item>
                    <Menu.Item onClick={() => setSplitMsg("Rolled back")}>Rollback</Menu.Item>
                  </Menu.Popup>
                </Menu.Root>
              </SplitButton.Root>
            </Inline>
          </Stack>
        </DemoCard>

        <DemoCard
          title="TextInput, Textarea & Field"
          tag="<TextInput.Group / Control / Prefix / Clear>"
          description="Always wrap TextInput.Control inside TextInput.Group (never render bare <TextInput />)."
          snippet={`<TextInput.Group><TextInput.Prefix><Search /></TextInput.Prefix><TextInput.Control value={v} onChange={...} /></TextInput.Group>`}
        >
          <Stack gap="12">
            <Field.Root>
              <Field.Label>App title</Field.Label>
              <TextInput.Group>
                <TextInput.Prefix>
                  <Search />
                </TextInput.Prefix>
                <TextInput.Control
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Enter title..."
                />
                {text ? <TextInput.Clear onClick={() => setText("")} /> : null}
              </TextInput.Group>
              <Field.Description>Slug is generated automatically as a-&lt;slug&gt;.kiko.works.</Field.Description>
            </Field.Root>
            <Field.Root>
              <Field.Label>Notes</Field.Label>
              <Textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="Write notes..."
              />
            </Field.Root>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Select, NativeSelect, Combobox & Autocomplete"
          tag="<Select> / <NativeSelect> / <Combobox> / <Autocomplete>"
          snippet={`<Select.Root><Select.Trigger><Select.Value /><Select.Icon /></Select.Trigger><Select.Popup>...</Select.Popup></Select.Root>`}
        >
          <Stack gap="12">
            <Select.Root
              defaultValue="product"
              items={{
                product: "Product Mode (React + TDS)",
                document: "Document Mode (Semantic HTML)",
              }}
            >
              <Select.Trigger aria-label="Surface">
                <Select.Value placeholder="Choose surface" />
                <Select.Icon />
              </Select.Trigger>
              <Select.Popup>
                <Select.Item value="product">
                  <Select.ItemText>Product Mode (React + TDS)</Select.ItemText>
                </Select.Item>
                <Select.Item value="document">
                  <Select.ItemText>Document Mode (Semantic HTML)</Select.ItemText>
                </Select.Item>
              </Select.Popup>
            </Select.Root>

            <NativeSelect aria-label="Visibility" defaultValue="private">
              <option value="private">Private (owner only)</option>
              <option value="public">Public (edge cached)</option>
            </NativeSelect>

            <Combobox.Root items={REGIONS}>
              <Combobox.InputGroup>
                <Combobox.Input aria-label="Region" placeholder="Filter edge regions..." />
                <Combobox.Trigger />
              </Combobox.InputGroup>
              <Combobox.Popup>
                <Combobox.Empty>No region found</Combobox.Empty>
                <Combobox.List>
                  {(region: string) => (
                    <Combobox.Item key={region} value={region}>
                      <Combobox.ItemText>{region}</Combobox.ItemText>
                    </Combobox.Item>
                  )}
                </Combobox.List>
              </Combobox.Popup>
            </Combobox.Root>

            <Autocomplete.Root items={FRAMEWORKS}>
              <Autocomplete.InputGroup>
                <Autocomplete.Input
                  aria-label="Search capabilities"
                  placeholder="Autocomplete capabilities..."
                />
                <Autocomplete.Clear />
              </Autocomplete.InputGroup>
              <Autocomplete.Popup>
                <Autocomplete.Empty>No matches</Autocomplete.Empty>
                <Autocomplete.List>
                  {(item: string) => (
                    <Autocomplete.Item key={item} value={item}>
                      {item}
                    </Autocomplete.Item>
                  )}
                </Autocomplete.List>
              </Autocomplete.Popup>
            </Autocomplete.Root>
          </Stack>
        </DemoCard>

        <DemoCard
          title="Checkbox, RadioGroup, Switch, ChoiceGroup & Choicebox"
          tag="<Checkbox> / <RadioGroup> / <Switch> / <Choicebox>"
          snippet={`<Choicebox.RadioGroup defaultValue="product"><Choicebox.Radio value="product">...</Choicebox.Radio></Choicebox.RadioGroup>`}
        >
          <Stack gap="16">
            <Inline gap="24" wrap align="start">
              <CheckboxGroup aria-label="Features" defaultValue={["sqlite", "mcp"]}>
                <Stack gap="8">
                  <label>
                    <Inline gap="8" align="center">
                      <Checkbox value="sqlite" /> SQLite DO
                    </Inline>
                  </label>
                  <label>
                    <Inline gap="8" align="center">
                      <Checkbox value="mcp" /> Per-app MCP
                    </Inline>
                  </label>
                  <label>
                    <Inline gap="8" align="center">
                      <Checkbox value="ws" /> WebSockets
                    </Inline>
                  </label>
                </Stack>
              </CheckboxGroup>

              <RadioGroup.Root aria-label="Cache mode" defaultValue="edge">
                <Stack gap="8">
                  <Field.Root>
                    <Field.Item>
                      <RadioGroup.Item value="edge" />
                      <Field.Label>Edge Cache</Field.Label>
                    </Field.Item>
                  </Field.Root>
                  <Field.Root>
                    <Field.Item>
                      <RadioGroup.Item value="live" />
                      <Field.Label>Live DO</Field.Label>
                    </Field.Item>
                  </Field.Root>
                </Stack>
              </RadioGroup.Root>
            </Inline>

            <Field.Root>
              <Field.Item>
                <Switch checked={switchOn} onCheckedChange={setSwitchOn} />
                <Field.Label>Auto-run migrations ({switchOn ? "On" : "Off"})</Field.Label>
              </Field.Item>
            </Field.Root>

            <ChoiceGroup.Root aria-label="Preset limit" defaultValue="25">
              <ChoiceGroup.Item value="10">10 rows</ChoiceGroup.Item>
              <ChoiceGroup.Item value="25">25 rows</ChoiceGroup.Item>
              <ChoiceGroup.Item value="100">100 rows</ChoiceGroup.Item>
            </ChoiceGroup.Root>

            <Choicebox.RadioGroup aria-label="Tier" defaultValue="fast">
              <Choicebox.Radio value="fast">
                <Choicebox.Title>Instant edge static</Choicebox.Title>
                <Choicebox.Description>Zero DO wake on public pages.</Choicebox.Description>
              </Choicebox.Radio>
              <Choicebox.Radio value="full">
                <Choicebox.Title>Full-stack DO actor</Choicebox.Title>
                <Choicebox.Description>Dedicated SQLite + WebSocket hub.</Choicebox.Description>
              </Choicebox.Radio>
            </Choicebox.RadioGroup>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="NumberField, Slider, OtpField & VerificationCode"
          tag="<NumberField> / <Slider> / <OtpField> / <VerificationCode>"
          snippet={`<NumberField.Root defaultValue={5}><NumberField.Group><NumberField.Decrement /><NumberField.Input /><NumberField.Increment /></NumberField.Group></NumberField.Root>`}
        >
          <Stack gap="16">
            <Fieldset.Root>
              <Fieldset.Legend>Numeric &amp; verification inputs</Fieldset.Legend>
              <Stack gap="12">
                <NumberField.Root defaultValue={12} min={1} max={100}>
                  <NumberField.Group>
                    <NumberField.Decrement />
                    <NumberField.Input aria-label="Concurrency" />
                    <NumberField.Increment />
                  </NumberField.Group>
                </NumberField.Root>

                <Stack gap="4">
                  <span id="slider-demo-label">Throttle budget: {sliderVal}%</span>
                  <Slider.Root
                    aria-labelledby="slider-demo-label"
                    value={sliderVal}
                    onValueChange={(v) => setSliderVal(Array.isArray(v) ? (v[0] ?? 40) : v)}
                  >
                    <Slider.Control>
                      <Slider.Track>
                        <Slider.Indicator />
                        <Slider.Thumb />
                      </Slider.Track>
                    </Slider.Control>
                  </Slider.Root>
                </Stack>

                <OtpField.Root
                  aria-label="One-time code"
                  length={6}
                  value={otp}
                  onValueChange={setOtp}
                />

                <VerificationCode.Root>
                  <VerificationCode.Label>Session pairing code</VerificationCode.Label>
                  <VerificationCode.Value>KIKO-2026</VerificationCode.Value>
                </VerificationCode.Root>
              </Stack>
            </Fieldset.Root>
          </Stack>
        </DemoCard>

        <DemoCard
          title="DatePicker & Calendar"
          tag="<DatePicker.Root> / <Calendar>"
          description="Built-in date picker popover and inline calendar with range/min/max support."
          snippet={`<DatePicker.Root value={date} onValueChange={setDate}><DatePicker.Trigger /><DatePicker.Popup><DatePicker.Calendar /></DatePicker.Popup></DatePicker.Root>`}
        >
          <Stack gap="16">
            <Stack gap="4">
              <span id="dp-label">Target launch date</span>
              <DatePicker.Root value={pickerDate} onValueChange={setPickerDate}>
                <DatePicker.Trigger aria-labelledby="dp-label dp-trigger" id="dp-trigger" />
                <DatePicker.Popup>
                  <DatePicker.Calendar />
                </DatePicker.Popup>
              </DatePicker.Root>
            </Stack>
            <Calendar value={selectedDate} onValueChange={setSelectedDate} />
          </Stack>
        </DemoCard>
      </Grid>
    </Stack>
  );
}

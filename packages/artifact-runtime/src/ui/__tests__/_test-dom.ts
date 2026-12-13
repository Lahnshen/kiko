// Minimal ElementInternals polyfill for happy-dom so form-associated @ui-sdk/web custom elements
// (ui-checkbox, ui-switch, ui-radio, ui-slider, ui-select, ui-segmented-control, ui-rating, etc.)
// upgrade and execute their real DOM lifecycle in Vitest.

interface PolyfillElementInternals {
  readonly form: HTMLFormElement | null
  readonly labels: NodeList
  readonly shadowRoot: ShadowRoot | null
  readonly states: Set<string>
  readonly validationMessage: string
  readonly validity: ValidityState
  readonly willValidate: boolean
  setFormValue: (value: File | string | FormData | null) => void
  setValidity: (flags?: ValidityStateFlags, message?: string) => void
  checkValidity: () => boolean
  reportValidity: () => boolean
}

function createElementInternals(host: HTMLElement): PolyfillElementInternals {
  let message = ""
  const states = new Set<string>()
  const validity: ValidityState = {
    badInput: false,
    customError: false,
    patternMismatch: false,
    rangeOverflow: false,
    rangeUnderflow: false,
    stepMismatch: false,
    tooLong: false,
    tooShort: false,
    typeMismatch: false,
    valid: true,
    valueMissing: false,
  }
  return {
    get form() {
      return host.closest("form")
    },
    get labels() {
      return document.querySelectorAll("label[for='__none__']")
    },
    shadowRoot: null,
    states,
    get validationMessage() {
      return message
    },
    validity,
    willValidate: true,
    setFormValue: () => {},
    setValidity: (flags, msg) => {
      message = msg ?? ""
      const hasFlag = Boolean(flags && Object.values(flags).some(Boolean))
      ;(validity as unknown as { valid: boolean }).valid = !hasFlag
    },
    checkValidity: () => validity.valid,
    reportValidity: () => validity.valid,
  }
}

if (typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.attachInternals !== "function") {
  const proto = HTMLElement.prototype as unknown as { attachInternals: () => PolyfillElementInternals }
  proto.attachInternals = function attachInternals(this: HTMLElement): PolyfillElementInternals {
    return createElementInternals(this)
  }
}

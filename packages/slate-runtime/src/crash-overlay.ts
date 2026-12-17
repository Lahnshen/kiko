const REACT_130_HINT =
  "A component or compound TDS namespace (for example <TextInput /> instead of <TextInput.Group><TextInput.Control /></TextInput.Group>) was rendered as an invalid React element.";

let pendingCrash: string | null = null;
let scheduled = false;

/** Shows a readable crash card inside #root if an uncaught error leaves the app blank. */
export function scheduleCrashOverlay(message: string): void {
  if (typeof document === "undefined") return;
  if (!pendingCrash) pendingCrash = message;
  if (scheduled) return;
  scheduled = true;
  window.setTimeout(() => {
    scheduled = false;
    const msg = pendingCrash;
    if (!msg) return;
    const root = document.getElementById("root");
    if (!root || root.childElementCount > 0 || root.querySelector("[data-slate-crash]")) return;

    const wrap = document.createElement("div");
    wrap.dataset.slateCrash = "1";
    wrap.setAttribute("role", "alert");
    Object.assign(wrap.style, {
      maxWidth: "560px",
      margin: "48px auto",
      padding: "20px 24px",
      borderRadius: "12px",
      border: "1px solid rgba(248, 113, 113, 0.35)",
      background: "rgba(248, 113, 113, 0.08)",
      color: "inherit",
      fontFamily: "system-ui, -apple-system, sans-serif",
      lineHeight: "1.5",
    });

    const title = document.createElement("h2");
    title.textContent = "This app failed to render";
    Object.assign(title.style, { margin: "0 0 8px", fontSize: "16px", fontWeight: "600" });

    const detail = document.createElement("pre");
    detail.textContent = msg;
    Object.assign(detail.style, {
      margin: "0 0 10px",
      padding: "10px 12px",
      borderRadius: "8px",
      background: "rgba(0, 0, 0, 0.25)",
      fontSize: "12px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      whiteSpace: "pre-wrap",
      wordBreak: "break-word",
    });

    wrap.append(title, detail);

    if (/React error #130|Element type is invalid/i.test(msg)) {
      const hint = document.createElement("p");
      hint.textContent = REACT_130_HINT;
      Object.assign(hint.style, { margin: "0 0 8px", fontSize: "13px", opacity: "0.9" });
      wrap.append(hint);
    }

    const footer = document.createElement("p");
    footer.textContent = "This error was logged automatically. Ask Yuki to fix and republish this app.";
    Object.assign(footer.style, { margin: "0", fontSize: "12px", opacity: "0.75" });
    wrap.append(footer);

    root.append(wrap);
  }, 120);
}

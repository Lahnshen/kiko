import { bundle, docType } from "./project";
import { buildPlaygroundImportMap } from "./sections/PlaygroundSection";
export async function compile(source: string, probe = false, capture = false) {
  if (!source.trim() || source.length > 1200000)
    throw Error("Enter a TSX module under 1,200,000 characters.");
  const { transform } = await import("sucrase");
  const documentMode = docType(source);
  let article = "";
  if (documentMode) {
    const { default: purify } = await import("dompurify");
    article = purify.sanitize(source, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: [
        "style",
        "form",
        "iframe",
        "input",
        "button",
        "img",
        "video",
        "audio",
        "source",
        "link",
        "meta",
        "base",
        "object",
        "embed",
      ],
      FORBID_ATTR: ["style", "id", "name"],
    });
    const { lint } = await import("@kiko/slate-runtime/document-lint");
    const issues = lint(article, { page: false });
    if (issues.length)
      throw Error(
        issues
          .slice(0, 4)
          .map((d) => d.message)
          .join("\n"),
      );
    if (!article.includes("<h1")) throw Error("Document needs an h1 title.");
  }
  const js = documentMode
    ? ""
    : source.startsWith("// @file ")
      ? await bundle(source, buildPlaygroundImportMap(location.origin))
      : transform(source, {
          transforms: ["typescript", "jsx"],
          jsxRuntime: "automatic",
          production: true,
        }).code;
  const origin = location.origin;
  const runtime = origin + "/slate-runtime/v2/";
  const nonce = crypto.randomUUID();
  return `<!doctype html><html><head><meta charset="utf-8">
 <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' blob: ${runtime}; style-src 'unsafe-inline' ${runtime}; font-src data: ${runtime}; img-src data: blob:; base-uri 'none'; form-action 'none'">
 ${source.includes("@ui-sdk/react/") ? `<link rel="stylesheet" href="${runtime}studio-layer.css">` : ""}
 <link rel="stylesheet" href="${runtime}${documentMode ? "document/document" : "tds"}.css">
 ${source.includes("@bklitui/ui/charts") ? `<link rel="stylesheet" href="${runtime}charts-theme.css"><link rel="stylesheet" href="${runtime}bklit.css">` : ""}
 ${source.includes("@kiko/amicro") ? `<link rel="stylesheet" href="${runtime}amicro.css">` : ""}
 <style>body{margin:0;font-family:Inter,system-ui,sans-serif}*{box-sizing:border-box}</style>
 <script type="importmap" nonce="${nonce}">${JSON.stringify({ imports: buildPlaygroundImportMap(origin) })}</script></head>
 <body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables"><div id="root">${article}</div>
 ${documentMode ? `<script defer src="${runtime}document/script.js"></script>` : ""}
 <script type="module" nonce="${nonce}">
 const report=(issue="",image="")=>parent.postMessage({channel:"preview",image,issue:String(issue).slice(0,500)},"*");
 addEventListener("error",e=>report(e.message||"Script error"));
 addEventListener("unhandledrejection",e=>report(e.reason));
 try{
 const root=document.querySelector("#root");
 if(!${!!documentMode}){
 const {createRoot}=await import("react-dom/client");
 const React=await import("react");
 const mod=await import(URL.createObjectURL(new Blob([${JSON.stringify(js).replaceAll("<", "\\u003c")}],{type:"text/javascript"})));
 createRoot(root,{onUncaughtError:report}).render(React.createElement(mod.default));}
 await new Promise(r=>setTimeout(r,550));await document.fonts.ready;
 for(const control of root.querySelectorAll("button,input,select,textarea,a[href]")){
 const box=control.getBoundingClientRect();
 if(!box.width||!box.height||box.left>=innerWidth||box.right<=0||control.closest("[inert],[aria-hidden=true]"))continue;
 for(let el=control.parentElement;el&&el!==root;el=el.parentElement){
 const style=getComputedStyle(el),bounds=el.getBoundingClientRect();
 if(["auto","scroll"].includes(style.overflowX))break;
 if(["clip","hidden"].includes(style.overflowX)&&(box.right>bounds.right+3||box.left<bounds.left-3))throw Error("Clipped control at "+innerWidth+"px: "+(control.textContent||control.tagName).slice(0,50)+". Allow rows to wrap and size grid cells for their controls.");
 }
 }
 if(${probe}){
 const field=[...root.querySelectorAll("input,textarea")].find(el=>["text","search","textarea"].includes(el.type)&&!el.disabled&&!el.readOnly&&!el.value&&el.getBoundingClientRect().width);
 if(field){
 const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),"value").set;
 setter.call(field,"a");field.dispatchEvent(new Event("input",{bubbles:true}));
 await new Promise(r=>setTimeout(r,1200));
 if(!field.isConnected)throw Error("Typing replaced the input. Keep component identities and keys stable across renders.");
 }
 }
 const visuals=[...root.querySelectorAll("svg")].filter(s=>s.getBoundingClientRect().width>=130&&s.querySelector("rect")&&s.children.length<=3);
 if(visuals.length>=4&&new Set(visuals.map(s=>s.outerHTML)).size===1)throw Error("Repeated identical placeholder art. Draw varied detailed SVG scenes specific to each tile.");
 if(!root.children.length&&!root.textContent.trim())report("Empty render. Export a visible default component.");
 else if(document.documentElement.scrollWidth>innerWidth+2)report("Horizontal overflow at "+innerWidth+"px. Fix responsive sizing.");
 else if([...root.querySelectorAll("button")].some(b=>!b.textContent.trim()&&!b.getAttribute("aria-label")&&!b.title&&!b.querySelector("img[alt]")&&!b.hasAttribute("aria-labelledby")))report("Button needs an accessible name.");
 else if(${capture}){
 const {domToJpeg,createContext}=await import("${runtime}modern-screenshot.js");
 await Promise.all([...root.querySelectorAll("img")].map(img=>img.decode().catch(()=>{})));
 const context=await createContext(document.body,{type:"image/jpeg",width:innerWidth,height:900,scale:Math.min(1,960/innerWidth),quality:0.8,backgroundColor:getComputedStyle(document.body).backgroundColor==="rgba(0, 0, 0, 0)"?"#fff":getComputedStyle(document.body).backgroundColor,font:false});
 context.sandbox=document.createElement("iframe");
 const image=await domToJpeg(context);
 report("",image);
 }else report();
 }catch(e){report(e.message)}
 </script></body></html>`;
}
function check(html: string, width: number) {
  return new Promise<string>((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.sandbox.add("allow-scripts", "allow-forms");
    frame.style.cssText =
      "position:fixed;top:0;left:-5000px;border:0;height:900px;width:" + width + "px";
    frame.setAttribute("inert", "");
    function end(message: string, image = "") {
      clearTimeout(timer);
      removeEventListener("message", listen);
      frame.remove();
      if (message) reject(Error(message));
      else resolve(image);
    }
    function listen(e: MessageEvent) {
      if (
        e.source === frame.contentWindow &&
        e.data?.channel === "preview" &&
        typeof e.data.issue === "string"
      )
        end(e.data.issue, e.data.image);
    }
    const timer = setTimeout(() => end("Preview timed out at " + width + "px"), 10000);
    addEventListener("message", listen);
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}
export async function verify(source: string) {
  const html = await compile(source, true);
  await Promise.all([check(html, 390), check(html, 1440)]);
  return compile(source);
}
export async function encodeSource(source: string) {
  const bytes = await new Response(
    new Blob([source]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return btoa(Array.from(new Uint8Array(bytes), (v) => String.fromCharCode(v)).join(""));
}
export async function decodeSource(code: string) {
  if (code.length > 1700000) throw Error("Link too large");
  const reader = new Blob([Uint8Array.from(atob(code), (c) => c.charCodeAt(0))])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  let size = 0;
  const parts: BlobPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 1400000) {
      await reader.cancel();
      throw Error("Link too large");
    }
    parts.push(new Uint8Array(value));
  }
  return new Blob(parts).text();
}

export async function screenshots(source: string) {
  const html = await compile(source, false, true);
  return Promise.all(
    [390, 1440].map(async (width) => {
      const image = await check(html, width);
      if (
        typeof image !== "string" ||
        !image.startsWith("data:image/jpeg;base64,") ||
        image.length > 1400000
      )
        throw Error("Preview capture failed.");
      return { width, image };
    }),
  );
}

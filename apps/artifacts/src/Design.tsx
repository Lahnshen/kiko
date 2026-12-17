import { useState } from "react";
import { draw, colors, designs } from "./art";
import { pack, unpack, valid } from "./project";
import { zipSync, strToU8 } from "fflate";
export const profiles: Record<string, string> = {
  Auto: "Choose a distinctive composition around the primary action. Match visual density and language to the audience.",
  Product:
    "Use a compact navigation rhythm, aligned controls, realistic sample records, keyboard shortcuts and well-designed empty states.",
  Editorial:
    "Use an asymmetric cover, expressive display typography, readable measure, restrained rules and captioned figures. Stack in narrative order on mobile.",
  Playful:
    "Create an original illustrated motif with expressive shapes, tactile press states and a coherent limited palette. Keep all labels legible.",
  Experimental:
    "Make an interactive visual the focal point. Use procedural graphics, precise controls, reduced motion support and an intentional initial frame.",
};
export async function media(path: string, access: string, prompt: string, image?: string) {
  const res = await fetch("/api/" + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: prompt.slice(0, 2400), image }),
  });
  const json = (await res.json()) as { error?: string; image: string; review: string };
  if (!res.ok) throw Error(json.error || "Request failed");
  return json;
}
export function FilesPanel({
  source,
  edit,
  busy,
}: {
  source: string;
  edit: (v: string) => void;
  busy: boolean;
}) {
  const [selected, set] = useState("App.tsx"),
    [name, rename] = useState("");
  let files: Record<string, string>;
  try {
    files = unpack(source);
  } catch {
    return (
      <textarea
        className="code"
        aria-label="TSX source"
        value={source}
        disabled={busy}
        onChange={(e) => edit(e.target.value)}
      />
    );
  }
  const file = Object.hasOwn(files, selected) ? selected : "App.tsx";
  function download() {
    const entries = Object.entries(files).map(([path, value]) => [
      path,
      path.endsWith(".webp")
        ? Uint8Array.from(atob(value.split(",")[1]!), (x) => x.charCodeAt(0))
        : strToU8(value),
    ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([new Uint8Array(zipSync(Object.fromEntries(entries)))]));
    a.download = "studio-source.zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  return (
    <>
      <fieldset className="fileline" disabled={busy}>
        <select aria-label="Project file" value={file} onChange={(e) => set(e.target.value)}>
          {Object.keys(files).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <input
          aria-label="New filename"
          placeholder="Card.tsx"
          value={name}
          onChange={(e) => rename(e.target.value)}
        />
        <button
          disabled={!valid.test(name) || name.endsWith(".webp") || Object.hasOwn(files, name)}
          onClick={() => {
            edit(pack({ ...files, [name]: "" }));
            set(name);
            rename("");
          }}
        >
          Add file
        </button>
        <button
          disabled={file === "App.tsx"}
          onClick={() => {
            delete files[file];
            edit(pack(files));
            set("App.tsx");
          }}
        >
          Remove
        </button>
        <button onClick={download}>ZIP ↓</button>
      </fieldset>
      {file.endsWith(".webp") ? (
        <img style={{ maxHeight: "60vh", objectFit: "contain" }} src={files[file]} alt={file} />
      ) : (
        <textarea
          aria-label="TSX source"
          className="code"
          spellCheck={false}
          disabled={busy}
          placeholder="Paste a React TSX module with a default export."
          value={files[file]}
          onChange={(e) => edit(pack({ ...files, [file]: e.target.value }))}
        />
      )}
    </>
  );
}
export function Assets({
  source,
  edit,
  access,
}: {
  source: string;
  edit: (s: string) => void;
  access: string;
}) {
  const [title, set] = useState(""),
    [kind, shape] = useState(0),
    [palette, color] = useState(0),
    [status, note] = useState(""),
    [busy, wait] = useState(false);
  async function make(ai: boolean) {
    wait(true);
    note("Creating…");
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 1500;
      if (ai) {
        const data = await media("image", access, title);
        const img = new Image();
        img.src = data.image;
        await img.decode();
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext("2d")!.drawImage(img, 0, 0);
      } else draw(canvas, kind, palette, title || designs[kind]!, [], 0);
      const files = unpack(source);
      const name =
        "art" + (1 + Object.keys(files).filter((k) => k.endsWith(".webp")).length) + ".webp";
      if (files[name]) throw Error("Remove or rename the existing " + name);
      files[name] = canvas.toDataURL("image/webp", 0.82);
      if (!files["App.tsx"]?.trim())
        files["App.tsx"] =
          'import art from "./' +
          name +
          '";\nexport default function App(){return <main style={{display:"grid",placeItems:"center",minHeight:"100vh"}}><img alt="Generated print" src={art} style={{maxWidth:"100%",maxHeight:"90vh"}}/></main>}';
      const next = pack(files);
      if (next.length > 1200000) throw Error("Project too large. Remove an unused asset.");
      edit(next);
      note("Added " + name + ". Run checks to save this revision.");
    } catch (e) {
      note(String(e));
    } finally {
      wait(false);
    }
  }
  let assets: [string, string][] = [];
  try {
    assets = Object.entries(unpack(source)).filter(([key]) => key.endsWith(".webp"));
  } catch {}
  return (
    <article className="catalog">
      <h2>Image assets</h2>
      <p>Create a local print or describe an image for Workers AI.</p>
      <input
        aria-label="Image description"
        placeholder="Print title or AI image description"
        value={title}
        onChange={(e) => set(e.target.value)}
      />
      <div className="fileline">
        <select aria-label="Artwork" onChange={(e) => shape(+e.target.value)}>
          {designs.map((d, i) => (
            <option value={i} key={d}>
              {d}
            </option>
          ))}
        </select>
        {colors.map((c, i) => (
          <button
            aria-label={c}
            key={c}
            style={{
              background: c,
              width: 28,
              height: 28,
              outline: palette === i ? "2px solid" : "none",
            }}
            onClick={() => color(i)}
          />
        ))}
      </div>
      <button disabled={busy} onClick={() => make(false)}>
        Create local print
      </button>
      <button disabled={busy || !access || !title.trim()} onClick={() => make(true)}>
        Generate AI image
      </button>
      <p role="status">{status}</p>
      {assets.map(([path, value]) => (
        <div key={path}>
          <img width="160" src={value} alt={path} />
          <pre>{'import art from "./' + path + '"'}</pre>
          <a download={path} href={value}>
            Download {path}
          </a>
        </div>
      ))}
    </article>
  );
}

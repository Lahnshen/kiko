import { Studio, Shared } from "./Studio";
import { gallery } from "./gallery";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@tempoxyz/ds";
import { colors, designs, draw } from "./art";
const types = ["GitHub activity", "Generative motion", "Radial geometry"];
function Print({
  id,
  color,
  title,
  values = [],
  phase = 0,
}: {
  id: number;
  color: number;
  title: string;
  values?: number[];
  phase?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let live = true;
    function paint() {
      if (live && ref.current) draw(ref.current, id, color, title, values, phase);
    }
    paint();
    void document.fonts.ready.then(paint);
    return () => {
      live = false;
    };
  }, [id, color, title, values, phase]);
  return <canvas ref={ref} width={1200} height={1500} aria-label={title + " poster"} />;
}
function Editor({ id, params }: { id: number; params: URLSearchParams }) {
  const [color, setColor] = useState(
      (Math.abs(Number(params.get("c") ?? id) || 0) % colors.length) | 0,
    ),
    [title, setTitle] = useState(params.get("t")?.slice(0, 32) || designs[id]!),
    [phase, seek] = useState(Math.min(628, Math.max(0, Number(params.get("p")) || 0))),
    [playing, play] = useState(false),
    [repo, setRepo] = useState("facebook/react"),
    [status, note] = useState(""),
    [busy, setBusy] = useState(false),
    [copied, copy] = useState(false);
  const [values, setValues] = useState(() =>
    (params.get("v") || "")
      .split(",")
      .filter((x) => /^\d{1,7}$/.test(x))
      .slice(0, 52)
      .map(Number),
  );
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => seek((t) => (t + 3) % 629), 40);
    return () => clearInterval(timer);
  }, [playing]);
  async function load() {
    const slug = repo
      .trim()
      .replace(/^https:\/\/github.com\//, "")
      .replace(/\/$/, "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) {
      note("Enter owner/repository.");
      return;
    }
    setBusy(true);
    note("Reading weekly commits…");
    try {
      const res = await fetch("https://api.github.com/repos/" + slug + "/stats/commit_activity", {
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 202) throw Error("GitHub is calculating activity. Retry shortly.");
      if (!res.ok)
        throw Error(
          "GitHub returned " + res.status + ". Check the public repository or retry later.",
        );
      const rows = (await res.json()) as { total: number }[];
      if (!Array.isArray(rows) || !rows.length) throw Error("No weekly activity available.");
      setValues(rows.map((r) => r.total));
      setTitle(slug.split("/")[1]!.slice(0, 32));
      note(slug + " · " + rows.length + " weeks from GitHub");
    } catch (e) {
      note(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="editor">
      <div className="proof" ref={field}>
        <Print id={id} color={color} title={title} phase={phase / 100} values={values} />
      </div>
      <div className="settings">
        <a href="#lab">← All studies</a>
        <h1>{designs[id]}</h1>
        {id === 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void load();
            }}
          >
            <label>
              Public GitHub repository
              <input value={repo} onChange={(e) => setRepo(e.target.value)} />
            </label>
            <Button type="submit" disabled={busy}>
              Load activity
            </Button>
            <p role="status">
              {status ||
                (values.length
                  ? "Shared activity snapshot"
                  : "Load weekly commits to shape the ridgeline.")}
            </p>
          </form>
        )}
        <label>
          Poster title
          <input maxLength={32} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="row">
          {colors.map((c, i) => (
            <button
              key={c}
              aria-label={["Orange", "Lilac", "Lime", "Pink", "Blue"][i]}
              className="dot"
              aria-pressed={color === i}
              style={{ background: c }}
              onClick={() => setColor(i)}
            />
          ))}
        </div>
        <div className="row">
          <button onClick={() => play(!playing)}>{playing ? "Pause" : "▶ Play"}</button>
          <input
            aria-label="Animation position"
            type="range"
            min="0"
            max="628"
            value={phase}
            onChange={(e) => {
              play(false);
              seek(+e.target.value);
            }}
          />
        </div>
        <div className="row">
          <Button
            onClick={() => {
              const a = document.createElement("a");
              a.download = "kiko-study.png";
              a.href = field.current!.querySelector("canvas")!.toDataURL();
              a.click();
            }}
          >
            Download PNG ↓
          </Button>
          <button
            onClick={async () => {
              play(false);
              const link =
                location.origin +
                location.pathname +
                "#study" +
                id +
                "?" +
                new URLSearchParams({
                  c: String(color),
                  t: title,
                  p: String(phase),
                  v: values.join(","),
                });
              await navigator.clipboard.writeText(link);
              copy(true);
              setTimeout(() => copy(false), 2000);
            }}
          >
            {copied ? "Copied" : "Copy link ↗"}
          </button>
        </div>
        <small>1200 × 1500 PX / PNG</small>
      </div>
    </section>
  );
}
function Brief() {
  const [idea, set] = useState("Turn a year of GitHub commits into a personal poster."),
    [profile, select] = useState(0),
    [done, copied] = useState(false);
  const plan = [
    [
      "Creative",
      "Make the dataset shape a procedural Canvas or SVG illustration. Include palette, playback, reduced motion, deterministic seed, PNG export and a shareable snapshot.",
    ],
    [
      "Product",
      "Lead with the most frequent user action. Use TDS forms, accessible dialogs and responsive tables. Include validation, undo and explicit save status.",
    ],
    [
      "Editorial",
      "Lead with one finding. Build a readable narrative with source notes, annotated figures, print layout and accessible data alternatives.",
    ],
  ];
  const brief =
    idea +
    "\n\n" +
    plan[profile]![1] +
    "\n\nUse React and Tempo DS for standard controls. Design one dominant composition. Verify at 390 and 1440 px. Test keyboard use, loading, empty and error states, overflow and the primary action.";
  return (
    <section className="brief">
      <h1>Design brief</h1>
      <p>Prepare instructions for your coding agent.</p>
      <textarea aria-label="Idea" value={idea} onChange={(e) => set(e.target.value)} />
      <div className="row">
        {plan.map(([name], i) => (
          <button key={name} aria-pressed={profile === i} onClick={() => select(i)}>
            {name}
          </button>
        ))}
      </div>
      <pre>{brief}</pre>
      <Button
        onClick={async () => {
          await navigator.clipboard.writeText(brief);
          copied(true);
          setTimeout(() => copied(false), 1600);
        }}
      >
        {done ? "Copied" : "Copy brief"}
      </Button>
    </section>
  );
}
export function Lab({ workbench }: { workbench: ReactNode }) {
  const [hash, go] = useState(location.hash);
  useEffect(() => {
    const change = () => {
      go(location.hash);
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const [page = "", query] = hash.slice(1).split("?");
  if (!page || page === "studio") return <Studio />;
  if (/^example\/[a-z0-9-]+$/.test(page)) return <Shared key={hash} code="" example={page.slice(8)} />;
  if (page.startsWith("view/")) return <Shared key={hash} code={page.slice(5)} />;
  if (!/^(lab|brief|study[012])?$/.test(page)) return workbench;
  return (
    <main className="lab">
      <header>
        <a href="#lab" className="brand">
          <b>✳</b> Kiko Artifacts
        </a>
        <nav>
          <a href="#studio">Studio</a>
          <a href="#lab" aria-current={page !== "brief"}>
            Studies
          </a>
          <a href="#brief" aria-current={page === "brief"}>
            Brief builder
          </a>
          <a href="#overview">Design system ↗</a>
          <a href="#playground">Playground ↗</a>
        </nav>
      </header>
      {page === "brief" ? (
        <Brief />
      ) : page.startsWith("study") ? (
        <Editor key={hash} id={Number(page.at(-1))} params={new URLSearchParams(query)} />
      ) : (
        <>
          <div className="intro">
            <h1>Design lab</h1>
            <p>
              Interactive studies in data, motion and form.
              <br />
              Open a study to remix it and export a print.
            </p>
          </div>
          <section {...gallery.grid()} data-gallery="">
            {designs.map((name, id) => (
              <a key={name} href={"#study" + id}>
                <Print id={id} title={name} color={id} />
                <h2>
                  {name}
                  <span>↗</span>
                </h2>
                <small>{types[id]}</small>
              </a>
            ))}
          </section>
        </>
      )}
    </main>
  );
}

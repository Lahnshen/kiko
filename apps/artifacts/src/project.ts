import * as esbuild from "esbuild-wasm";
import { unpack } from "./source";
export { docType, normalize, pack, unpack, valid, type Files } from "./source";
let ready: Promise<void> | undefined;
export async function bundle(source: string, imports: Record<string, string>) {
  const files = unpack(source);
  ready ??= esbuild.initialize({ wasmURL: "/assets/esbuild.wasm" });
  await ready;
  const out = await esbuild.build({
    entryPoints: ["./App.tsx"],
    bundle: true,
    write: false,
    format: "esm",
    outdir: "out",
    jsx: "automatic",
    logLevel: "silent",
    plugins: [
      {
        name: "studio",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (Object.hasOwn(imports, args.path)) return { path: args.path, external: true };
            if (!args.path.startsWith(".")) throw Error("Unsupported import " + args.path);
            const path = new URL(
              args.path,
              "https://project.invalid/" + args.importer,
            ).pathname.slice(1);
            for (const suffix of ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts"])
              if (Object.hasOwn(files, path + suffix))
                return { path: path + suffix, namespace: "studio" };
            throw Error("Missing file " + args.path + " in " + args.importer);
          });
          build.onLoad({ filter: /.*/, namespace: "studio" }, ({ path }) => ({
            contents: files[path]!,
            loader: path.endsWith(".webp") ? "text" : (path.split(".").pop() as esbuild.Loader),
          }));
        },
      },
    ],
  });
  const css = out.outputFiles.find((f) => f.path.endsWith(".css"))?.text;
  return (
    (css
      ? 'const sheet=document.createElement("style");sheet.textContent=' +
        JSON.stringify(css) +
        ";document.head.appendChild(sheet);\n"
      : "") + out.outputFiles.find((f) => f.path.endsWith(".js"))!.text
  );
}

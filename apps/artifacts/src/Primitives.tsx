import { kitExports } from "./kit.generated";
import { preferred } from "./libraries";
import { controls, specialty as sdk, hooks } from "./registry";
import { useState } from "react";
export function Primitives({ source }: { source: string }) {
  const [query, filter] = useState("");
  const groups = [
    { name: "Base UI", path: "@kiko/ui/headless", items: controls },
    {
      name: "UI SDK · specialized controls",
      path: "@ui-sdk/react",
      items: sdk,
    },
    { name: "Behaviors", path: "@kiko/behaviors", items: hooks },
  ];
  return (
    <article className="catalog">
      <h2>Primitives</h2>
      <p>
        Choose a headless control for custom styling or use the{" "}
        <a href="#forms">Tempo components ↗</a>. Native buttons and text inputs are converted during
        checks.
      </p>
      <input
        type="search"
        aria-label="Find a primitive"
        placeholder="Filter controls and hooks"
        value={query}
        onChange={(e) => filter(e.target.value)}
      />
      <h3>Charts, navigation and feedback</h3>
      {Object.entries(preferred)
        .filter(([k, v]) =>
          (
            k +
            v +
            Object.entries(kitExports)
              .find(([pkg]) => pkg === k)?.[1]
              .join(" ")
          )
            .toLowerCase()
            .includes(query.toLowerCase()),
        )
        .map(([pkg, v]) => (
          <details key={pkg}>
            <summary>{pkg}</summary>
            <pre>
              {"import { " + v.split(" | ")[0] + ' } from "' + pkg + '"\n\n' + v.split(" | ")[1]}
            </pre>
            {Object.entries(kitExports)
              .filter(([name]) => name === pkg)
              .map(([name, names]) => (
                <pre key={name}>
                  {names
                    .filter(
                      (n) =>
                        n.toLowerCase().includes(query.toLowerCase()) ||
                        v.toLowerCase().includes(query.toLowerCase()) ||
                        pkg.includes(query),
                    )
                    .join(", ")}
                </pre>
              ))}
          </details>
        ))}
      {groups.map(({ name, path, items }) => (
        <div key={path}>
          <h3>{name}</h3>
          {Object.entries(items)
            .filter(([key, text]) => (key + " " + text).toLowerCase().includes(query.toLowerCase()))
            .map(([key, text]) => {
              const spec = items === sdk ? path + "/" + key : path;
              const symbol = items === sdk ? text.split(" ")[0]! : key;
              const current = source.includes(spec) && source.includes(symbol);
              return (
                <details key={key}>
                  <summary>
                    {symbol} {items === sdk && <small>{spec}</small>}{" "}
                    {current && <small>Referenced in source</small>}
                  </summary>
                  <pre>
                    {"import { " + symbol + ' } from "' + spec + '"'}
                    {"\n\n"}
                    {items === sdk ? "Exports · " + text.split(" ").join(", ") : text}
                  </pre>
                  {items === sdk && (
                    <a
                      href={"https://ui-sdk.dev/docs/react/components/" + key}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Component guide ↗
                    </a>
                  )}
                </details>
              );
            })}
        </div>
      ))}
    </article>
  );
}

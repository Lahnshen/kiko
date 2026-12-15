import { render, type RenderOptions } from "./render";
import { resolve, type TraitOptions } from "./traits";

export type YukiusagiOptions = TraitOptions & RenderOptions;

/** The same name always renders the same yukiusagi within a major version. */
export function yukiusagi(name: string, options: YukiusagiOptions = {}): string {
  return render(resolve(name, options), options);
}

;
export type { RenderOptions } from "./render";
export type { Facing, Pin, TraitOptions, Yuki } from "./traits";
export * from "./catalog";
;

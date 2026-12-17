import { style } from "zyzz";
export namespace gallery {
  export const grid = style({
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
    gap: "clamp(20px, 2vw, 40px)",
  });
}

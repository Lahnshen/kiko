export const colors = ["#ff532b", "#c8b6ff", "#d5fa54", "#ffafcf", "#65c8fc"];
export const designs = ["Commit peaks", "Signal loop", "Solar studies"];
export function draw(
  canvas: HTMLCanvasElement,
  kind: number,
  palette: number,
  title: string,
  values: number[],
  phase: number,
) {
  const c = canvas.getContext("2d")!;
  const ink = "#151514",
    paper = colors[palette]!;
  c.setTransform(2, 0, 0, 2, 0, 0);
  c.fillStyle = paper;
  c.fillRect(0, 0, 600, 750);
  c.fillStyle = c.strokeStyle = ink;
  const label = (s: string, x: number, y: number, size: number, weight = 500, font = "Inter") => {
    c.font = weight + " " + size + "px " + font + ",sans-serif";
    c.letterSpacing = -size * 0.05 + "px";
    c.fillText(s, x, y, 536);
  };
  label("K / 0" + (kind + 1), 30, 49, 21);
  label(["REPOSITORY", "FREQUENCY", "GEOMETRY"][kind]!, 410, 49, 17, 600);
  c.fillRect(30, 70, 540, 2);
  label(title, 26, 167, 92, 670);
  c.save();
  c.beginPath();
  c.rect(0, 190, 600, 476);
  c.clip();
  const tau = Math.PI * 2;
  if (kind === 0) {
    const peak = Math.max(1, ...values);
    for (let j = 0; j < 85; j++) {
      c.beginPath();
      for (let x = -2; x <= 602; x += 2) {
        const t = x / 600,
          p = t * (values.length - 1),
          i = Math.floor(p),
          f = p - i;
        const h = ((values[i] ?? 0) * (1 - f) + (values[i + 1] ?? 0) * f) / peak;
        const u = t - 0.53 + 0.16 * Math.sin(j * 0.043 + phase);
        const y =
          439 +
          j * 2.55 -
          216 * Math.exp(-u * u * 17) * (1 - j / 118) +
          23 * Math.sin(t * 11 + j * 0.054 + phase) +
          9 * Math.sin(t * 20 - j * 0.04) -
          h * 28;
        c.lineTo(x, y);
      }
      c.lineWidth = 1.9;
      c.stroke();
    }
  } else if (kind === 1) {
    c.translate(300, 421);
    c.rotate(-0.5);
    for (let i = 0; i < 100; i++) {
      let a = (i * tau) / 100;
      c.beginPath();
      c.ellipse(
        134 * Math.cos(a),
        96 * Math.sin(a),
        132,
        64 + 28 * Math.sin(a * 3 + phase),
        a + phase * 0.24,
        0,
        tau,
      );
      c.lineWidth = 1.4;
      c.stroke();
    }
  } else {
    c.translate(300, 420);
    for (let i = 0; i < 56; i++) {
      c.rotate(tau / 56);
      c.fillRect(
        49 + 26 * Math.sin((i * tau) / 14 + phase),
        -4,
        157 + 27 * Math.sin((i * tau) / 28 + phase),
        8,
      );
    }
    c.beginPath();
    c.arc(0, 0, 23, 0, tau);
    c.fill();
  }
  c.restore();
  c.fillRect(30, 681, 540, 2);
  label(
    values.length
      ? values.reduce((a, b) => a + b, 0).toLocaleString() + " commits"
      : "Kiko Editions",
    30,
    723,
    22,
    600,
  );
  label(values.length ? values.length + " weeks" : "Series 01", 472, 723, 18);
}
